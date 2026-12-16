// End-to-end devnet test: board + player setup on Solana, pack (VRF) + round on the ER, commit back.
// Usage: KEYPAIR=/path/to/devnet-keypair.json node e2e.mjs
import anchor from "@coral-xyz/anchor";
import { Connection, Keypair, PublicKey, SystemProgram, Transaction } from "@solana/web3.js";
import fs from "fs";
const { AnchorProvider, Program, Wallet, BN } = anchor;

const idl = JSON.parse(fs.readFileSync(new URL("../app/src/idl.json", import.meta.url)));
const PROGRAM_ID = new PublicKey(idl.address);
const BASE = process.env.BASE_RPC ?? "https://api.devnet.solana.com";
const ER = process.env.ER_RPC ?? "https://devnet-as.magicblock.app";
const VALIDATOR = new PublicKey(process.env.ER_VALIDATOR ?? "MAS1Dt9qreoRMQ14YQuhg8UTZMMzDdKhmkZMECCzk57");
const EPHEMERAL_QUEUE = new PublicKey("5hBR571xnXppuCPveTrctfTU7tJLSN94nq7kv7FRK5Tc");
const FEEDS = ["71wtTRDY8Gxgw56bXFt2oc6qeAbTxzStdNiC425Z51sr", "5vaYr1hpv8yrSpu8w3K95x22byYxUJCCNCSYJtqVWPvG", "ENYwebBThHzmzwPLAQvCucUTsjyfBSZdD9ViXksS4jPu"].map((k) => new PublicKey(k));
const ASSETS = ["BTC", "ETH", "SOL"], RARITY = ["Common", "Rare", "Epic", "Legendary"];

const kp = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(fs.readFileSync(process.env.KEYPAIR))));
const wallet = new Wallet(kp);
const base = new AnchorProvider(new Connection(BASE, "confirmed"), wallet, { commitment: "confirmed" });
const er = new AnchorProvider(new Connection(ER, "confirmed"), wallet, { commitment: "confirmed", skipPreflight: true });
const prog = new Program(idl, base), erProg = new Program(idl, er);
const [player] = PublicKey.findProgramAddressSync([Buffer.from("tr_player"), kp.publicKey.toBuffer()], PROGRAM_ID);
const [board] = PublicKey.findProgramAddressSync([Buffer.from("tr_board")], PROGRAM_ID);
const DELEG = new PublicKey("DELeGGvXpWV2fqJUhqcF5ZSYMS4JTLjteaAMARRSaeSh");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a);
const valMeta = [{ pubkey: VALIDATOR, isSigner: false, isWritable: false }];

async function owner(conn, k) { const a = await conn.getAccountInfo(k); return a ? a.owner.toBase58() : null; }

async function main() {
  log("wallet", kp.publicKey.toBase58(), "player", player.toBase58(), "board", board.toBase58());
  if (!(await owner(base.connection, board))) {
    log("init_board", await prog.methods.initBoard().accounts({ payer: kp.publicKey }).rpc());
  }
  if ((await owner(base.connection, board)) === PROGRAM_ID.toBase58()) {
    log("delegate_board", await prog.methods.delegateBoard().accounts({ payer: kp.publicKey }).remainingAccounts(valMeta).rpc());
  }
  if (!(await owner(base.connection, player))) {
    log("init_player", await prog.methods.initPlayer(kp.publicKey).accounts({ authority: kp.publicKey }).rpc());
  }
  if ((await owner(base.connection, player)) === PROGRAM_ID.toBase58()) {
    log("delegate_player", await prog.methods.delegatePlayer().accounts({ authority: kp.publicKey }).remainingAccounts(valMeta).rpc());
  }
  await sleep(3000);
  let p = await erProg.account.player.fetch(player);
  log("player on ER: points", p.points.toString(), "packs", p.packs);
  if (p.cards.every((c) => c.used || c.multiplier === 0) && !p.packPending) {
    const t0 = Date.now();
    log("open_pack (ER, VRF)", await erProg.methods.openPack(Math.floor(Math.random() * 255)).accounts({ payer: kp.publicKey, player, oracleQueue: EPHEMERAL_QUEUE }).rpc({ skipPreflight: true }));
    for (let i = 0; i < 60; i++) { p = await erProg.account.player.fetch(player); if (!p.packPending) break; await sleep(250); }
    log("pack revealed in", Date.now() - t0, "ms:", p.cards.map((c) => ASSETS[c.asset] + "/" + RARITY[c.rarity] + "/x" + c.multiplier + "/" + c.duration + "s").join(" | "));
  }
  // play the shortest unused card
  const idx = p.cards.map((c, i) => [c, i]).filter(([c]) => !c.used && c.multiplier > 0).sort((a, b) => a[0].duration - b[0].duration)[0][1];
  const card = p.cards[idx];
  const dir = Math.random() < 0.5 ? 0 : 1;
  log("start_round", ASSETS[card.asset], dir ? "DOWN" : "UP", await erProg.methods.startRound(idx, dir).accounts({ signer: kp.publicKey, player, priceFeed: FEEDS[card.asset] }).rpc({ skipPreflight: true }));
  p = await erProg.account.player.fetch(player);
  log("entry price", p.round.entryPrice.toString(), "expiry", p.round.expiryTs.toString());
  const wait = p.round.expiryTs.toNumber() * 1000 - Date.now() + 1500;
  await sleep(Math.max(wait, 0));
  log("settle_round (ER + commit)", await erProg.methods.settleRound().accounts({ payer: kp.publicKey, player, board, priceFeed: FEEDS[card.asset] }).rpc({ skipPreflight: true }));
  p = await erProg.account.player.fetch(player);
  log("outcome", ["", "WIN", "LOSS", "PUSH", "LATE"][p.lastOutcome], "exit", p.round.exitPrice.toString(), "points", p.points.toString(), "streak", p.streak);
  const b = await erProg.account.board.fetch(board);
  log("board top:", b.entries.filter((e) => !e.player.equals(PublicKey.default)).map((e) => e.player.toBase58().slice(0, 4) + ":" + e.points.toString()).join(", "), "rounds", b.totalRounds.toString());
  await sleep(8000);
  const baseInfo = await base.connection.getAccountInfo(player);
  log("base-layer player account owner after commit:", baseInfo?.owner.toBase58(), "len", baseInfo?.data.length);
}
main().catch((e) => { console.error("ERR", e.message ?? e); if (e.logs) console.error(e.logs.join("\n")); process.exit(1); });
