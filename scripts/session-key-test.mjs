// Session-key fee-payer test on the MagicBlock devnet Ephemeral Rollup.
// Question: can a fresh browser key with 0 lamports pay for ER txs (start_round / settle_round)?
// Usage: KEYPAIR=/path/to/devnet-keypair.json node session-key-test.mjs   (wallet = player authority)
// Optional: FUND_LAMPORTS=n -> also try a variant where the session key is funded on the base layer first.
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import fs from "fs";
const { AnchorProvider, Program, Wallet } = anchor;

const idl = JSON.parse(fs.readFileSync(new URL("../app/src/idl.json", import.meta.url)));
const PROGRAM_ID = new PublicKey(idl.address);
const BASE = process.env.BASE_RPC ?? "https://api.devnet.solana.com";
const ER = process.env.ER_RPC ?? "https://devnet-as.magicblock.app";
const VALIDATOR = new PublicKey(process.env.ER_VALIDATOR ?? "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");
const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
const FEEDS = ["71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr", "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG", "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu"].map((k) => new PublicKey(k));
const ASSETS = ["BTC", "ETH", "SOL"];

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.KEYPAIR))));
const baseConn = new Connection(BASE, "confirmed"), erConn = new Connection(ER, "confirmed");
const er = new Program(idl, new AnchorProvider(erConn, new Wallet(kp), { commitment: "confirmed", skipPreflight: true }));
const base = new Program(idl, new AnchorProvider(baseConn, new Wallet(kp), { commitment: "confirmed" }));
const [player] = PublicKey.findProgramAddressSync([Buffer.from("tr_player"), kp.publicKey.toBuffer()], PROGRAM_ID);
const [board] = PublicKey.findProgramAddressSync([Buffer.from("tr_board")], PROGRAM_ID);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const results = [];

// Send a tx on the ER with an explicit fee payer + signers; return { ok, sig, err, logs }.
async function sendEr(ix, feePayer, signers) {
  const tx = new Transaction().add(ix);
  tx.feePayer = feePayer;
  tx.recentBlockhash = (await erConn.getLatestBlockhash("confirmed")).blockhash;
  tx.sign(...signers);
  let sig;
  try {
    sig = await erConn.sendRawTransaction(tx.serialize(), { skipPreflight: true });
  } catch (e) {
    return { ok: false, err: "send rejected: " + (e.message ?? e), logs: e.logs };
  }
  try {
    const conf = await erConn.confirmTransaction(sig, "confirmed");
    if (conf.value.err) {
      const t = await erConn.getTransaction(sig, { commitment: "confirmed", maxSupportedTransactionVersion: 0 });
      return { ok: false, sig, err: "tx failed: " + JSON.stringify(conf.value.err), logs: t?.meta?.logMessages };
    }
    return { ok: true, sig };
  } catch (e) {
    return { ok: false, sig, err: "confirm error: " + (e.message ?? e) };
  }
}

async function ensureCards() {
  let p = await er.account.player.fetch(player);
  if (p.round.active) return p;
  if (p.cards.every((c) => c.used || c.multiplier === 0) && !p.packPending) {
    log("open_pack (wallet pays)", await er.methods.openPack(Math.floor(Math.random() * 255)).accounts({ payer: kp.publicKey, player, oracleQueue: EPHEMERAL_QUEUE }).rpc({ skipPreflight: true }));
    for (let i = 0; i < 60; i++) { p = await er.account.player.fetch(player); if (!p.packPending) break; await sleep(250); }
  }
  return p;
}

async function trial(label, sess) {
  log(`--- ${label}: session ${sess.publicKey.toBase58()}`);
  log("  base lamports", await baseConn.getBalance(sess.publicKey), "| ER lamports", await erConn.getBalance(sess.publicKey));
  // 1) rotate session key (wallet signs + pays; player is delegated so this runs on the ER)
  log("  set_session (wallet pays)", await er.methods.setSession(sess.publicKey).accounts({ authority: kp.publicKey, player }).rpc({ skipPreflight: true }));
  let p = await ensureCards();
  if (p.round.active) { log("  a round is already active; settling it with the wallet first"); await sleep(Math.max(0, p.round.expiryTs.toNumber() * 1000 - Date.now() + 1500)); await er.methods.settleRound().accounts({ payer: kp.publicKey, player, board, priceFeed: FEEDS[p.round.asset] }).rpc({ skipPreflight: true }); p = await ensureCards(); }
  const idx = p.cards.map((c, i) => [c, i]).filter(([c]) => !c.used && c.multiplier > 0).sort((a, b) => a[0].duration - b[0].duration)[0][1];
  const card = p.cards[idx];
  // 2) start_round: session key is signer AND fee payer
  const ixStart = await er.methods.startRound(idx, 0).accounts({ signer: sess.publicKey, player, priceFeed: FEEDS[card.asset] }).instruction();
  const rs = await sendEr(ixStart, sess.publicKey, [sess]);
  log("  start_round (session = fee payer):", rs.ok ? "OK " + rs.sig : "FAIL " + rs.err);
  if (rs.logs) log("  logs:\n    " + rs.logs.join("\n    "));
  results.push({ trial: label, step: "start_round", ...rs, logs: undefined });
  p = await er.account.player.fetch(player);
  if (!p.round.active) {
    // fallback: session signs, wallet pays (what the frontend would need without a funded session)
    const rw = await sendEr(ixStart, kp.publicKey, [kp, sess]);
    log("  start_round (session signs, wallet pays):", rw.ok ? "OK " + rw.sig : "FAIL " + rw.err);
    results.push({ trial: label, step: "start_round (wallet fee payer)", ...rw, logs: undefined });
    p = await er.account.player.fetch(player);
    if (!p.round.active) return;
  }
  log(`  round ${ASSETS[p.round.asset]} UP, expires in ${p.round.expiryTs.toNumber() - Math.floor(Date.now() / 1000)} s`);
  await sleep(Math.max(0, p.round.expiryTs.toNumber() * 1000 - Date.now() + 1500));
  // 3) settle_round: session key is the "payer" account (also the commit payer) and tx fee payer
  const ixSettle = await er.methods.settleRound().accounts({ payer: sess.publicKey, player, board, priceFeed: FEEDS[p.round.asset] }).instruction();
  const ss = await sendEr(ixSettle, sess.publicKey, [sess]);
  log("  settle_round (session = fee payer + commit payer):", ss.ok ? "OK " + ss.sig : "FAIL " + ss.err);
  if (ss.logs) log("  logs:\n    " + ss.logs.join("\n    "));
  results.push({ trial: label, step: "settle_round", ...ss, logs: undefined });
  p = await er.account.player.fetch(player);
  if (p.round.active) {
    const sw = await er.methods.settleRound().accounts({ payer: kp.publicKey, player, board, priceFeed: FEEDS[p.round.asset] }).rpc({ skipPreflight: true }).then((s) => ({ ok: true, sig: s }), (e) => ({ ok: false, err: e.message }));
    log("  settle_round (wallet pays, cleanup):", sw.ok ? "OK " + sw.sig : "FAIL " + sw.err);
    results.push({ trial: label, step: "settle_round (wallet fee payer)", ...sw });
  } else {
    log("  outcome", ["", "WIN", "LOSS", "PUSH", "LATE"][p.lastOutcome], "points", p.points.toString());
  }
  // 4) open_pack (VRF request) with the session key as payer, if the hand is empty
  p = await er.account.player.fetch(player);
  if (p.cards.every((c) => c.used || c.multiplier === 0) && !p.packPending && !p.round.active) {
    const ixPack = await er.methods.openPack(Math.floor(Math.random() * 255)).accounts({ payer: sess.publicKey, player, oracleQueue: EPHEMERAL_QUEUE }).instruction();
    const t0 = Date.now();
    const op = await sendEr(ixPack, sess.publicKey, [sess]);
    log("  open_pack (session = fee payer + VRF payer):", op.ok ? "OK " + op.sig : "FAIL " + op.err);
    if (op.logs) log("  logs:\n    " + op.logs.join("\n    "));
    results.push({ trial: label, step: "open_pack", ...op, logs: undefined });
    if (op.ok) {
      for (let i = 0; i < 60; i++) { p = await er.account.player.fetch(player); if (!p.packPending) break; await sleep(250); }
      log("  pack", p.packPending ? "still pending after 15 s" : "revealed in " + (Date.now() - t0) + " ms");
      results.push({ trial: label, step: "vrf_callback", ok: !p.packPending });
    }
  }
}

async function main() {
  log("wallet", kp.publicKey.toBase58(), "player", player.toBase58());
  const info = await baseConn.getAccountInfo(player);
  if (!info) throw new Error("player not initialised; run e2e.mjs first");
  log("player owner on base:", info.owner.toBase58(), "(DELeGG... = delegated)");
  await trial("A zero-lamport session key", Keypair.generate());
  if (process.env.FUND_LAMPORTS) {
    const s = Keypair.generate();
    const lam = Number(process.env.FUND_LAMPORTS);
    log("funding session on base with", lam, "lamports:", await base.provider.sendAndConfirm(new Transaction().add(SystemProgram.transfer({ fromPubkey: kp.publicKey, toPubkey: s.publicKey, lamports: lam }))));
    await trial(`B session funded with ${lam} lamports on base`, s);
  }
  // restore session = wallet so e2e.mjs keeps working as before
  log("restore set_session(wallet)", await er.methods.setSession(kp.publicKey).accounts({ authority: kp.publicKey, player }).rpc({ skipPreflight: true }));
  console.log("\nRESULTS\n" + JSON.stringify(results, null, 2));
}
main().catch((e) => { console.error("ERR", e.message ?? e); if (e.logs) console.error(e.logs.join("\n")); process.exit(1); });
