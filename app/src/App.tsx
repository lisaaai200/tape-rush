import { Buffer } from "buffer";
import { useCallback, useEffect, useRef, useState } from "react";
import { PublicKey } from "@solana/web3.js";
import { ASSETS, RARITY, FEEDS, VALIDATOR, EPHEMERAL_QUEUE, DELEGATION_PROGRAM, PROGRAM_ID, baseConn, erConn, playerPda, boardPda, programs, getPhantom, burnerWallet, decodePrice, fmt, PRICE_EXPONENT } from "./chain";
import { Tick, pushTick, roundWindow, sparkPoints, refY, liveOutcome, winPoints, missPoints, pctChange, shortKey, formatClock, humanError, stage, STAGE_HINT } from "./logic";

type Progs = ReturnType<typeof programs>;
const OUTCOME = ["", "WIN", "LOSS", "PUSH", "LATE (counts as a miss)"];
type Result = { outcome: number; delta: number; asset: number; entry: number; exit: number; key: number };

export default function App() {
  const [wallet, setWallet] = useState<any>(null);
  const [progs, setProgs] = useState<Progs | null>(null);
  const [prices, setPrices] = useState<Tick[][]>([[], [], []]);
  const [player, setPlayer] = useState<any>(null);
  const [delegated, setDelegated] = useState<boolean | null>(null);
  const [board, setBoard] = useState<any>(null);
  const [status, setStatus] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState("");
  const [now, setNow] = useState(Date.now());
  const [result, setResult] = useState<Result | null>(null);
  const settling = useRef(false);
  const prevPlayer = useRef<any>(null);
  const tickCount = useRef(0);

  // live oracle prices streamed from the Ephemeral Rollup (Pyth Lazer, 50-200 ms updates)
  useEffect(() => {
    const add = (i: number, data: Buffer) => {
      const { price } = decodePrice(data);
      setPrices((old) => { const n = old.slice(); n[i] = pushTick(old[i], { t: Date.now(), p: price }); return n; });
    };
    const ids = FEEDS.map((f, i) => erConn.onAccountChange(f, (a) => add(i, a.data as Buffer), "confirmed"));
    FEEDS.forEach((f, i) => erConn.getAccountInfo(f).then((a) => a && add(i, a.data as Buffer)).catch(() => setError("Could not reach the Ephemeral Rollup RPC for prices.")));
    const t = setInterval(() => setNow(Date.now()), 100);
    return () => { ids.forEach((id) => erConn.removeAccountChangeListener(id)); clearInterval(t); };
  }, []);

  const checkDelegation = useCallback(async () => {
    if (!wallet) return;
    try {
      const info = await baseConn.getAccountInfo(playerPda(wallet.publicKey));
      setDelegated(info ? info.owner.toBase58() === DELEGATION_PROGRAM : false);
    } catch { /* keep last known */ }
  }, [wallet]);

  const refresh = useCallback(async () => {
    if (!progs || !wallet) return;
    if (tickCount.current++ % 8 === 0) checkDelegation();
    try { setPlayer(await (progs.er.account as any).player.fetch(playerPda(wallet.publicKey))); } catch { setPlayer(null); }
    try { setBoard(await (progs.er.account as any).board.fetch(boardPda())); } catch { /* board not delegated yet */ }
  }, [progs, wallet, checkDelegation]);
  useEffect(() => { refresh(); const t = setInterval(refresh, 1500); return () => clearInterval(t); }, [refresh]);

  // detect a freshly settled round -> result banner with the points delta
  useEffect(() => {
    const prev = prevPlayer.current;
    if (prev && player && player.rounds > prev.rounds && player.lastOutcome > 0) {
      setResult({
        outcome: player.lastOutcome, delta: player.points.toNumber() - prev.points.toNumber(), asset: player.round.asset,
        entry: player.round.entryPrice.toNumber() * 10 ** PRICE_EXPONENT, exit: player.round.exitPrice.toNumber() * 10 ** PRICE_EXPONENT, key: Date.now(),
      });
    }
    prevPlayer.current = player;
  }, [player]);

  async function connect() {
    const ph = getPhantom();
    if (!ph) { setError("Phantom not found. Install it and switch to Devnet."); return; }
    try { await ph.connect(); } catch (e) { setError(humanError(e)); return; }
    try { setProgs(programs(ph)); } catch (e) { setError("Could not start the game client: " + humanError(e)); return; }
    setWallet(ph); setError("");
    setStatus("Connected " + shortKey(ph.publicKey.toBase58()));
  }

  // Devnet test wallet: lets anyone try the game without installing Phantom.
  function connectBurner() {
    const w = burnerWallet();
    try { setProgs(programs(w)); } catch (e) { setError("Could not start the game client: " + humanError(e)); return; }
    setWallet(w); setError("");
    setStatus("Using devnet test wallet " + shortKey(w.publicKey.toBase58()));
  }
  const [balance, setBalance] = useState<number | null>(null);
  useEffect(() => {
    if (!wallet) return;
    const f = () => baseConn.getBalance(wallet.publicKey).then((b) => setBalance(b / 1e9)).catch(() => {});
    f(); const t = setInterval(f, 5000); return () => clearInterval(t);
  }, [wallet]);
  const airdrop = () => run("Requesting 0.1 devnet SOL", async () => {
    try {
      const sig = await baseConn.requestAirdrop(wallet.publicKey, 100_000_000);
      await baseConn.confirmTransaction(sig, "confirmed");
      return "airdrop confirmed";
    } catch { throw new Error("The public devnet airdrop is closed or rate-limited. Send ~0.02 devnet SOL to " + wallet.publicKey.toBase58() + " (e.g. from faucet.solana.com) and try again."); }
  });

  async function run(label: string, fn: () => Promise<unknown>) {
    setBusy(label); setError(""); setStatus(label + "…");
    const t0 = performance.now();
    try {
      const r = await fn();
      setStatus(label + " — done in " + Math.round(performance.now() - t0) + " ms" + (typeof r === "string" && r.length > 20 ? " (" + r.slice(0, 8) + "…)" : typeof r === "string" ? " · " + r : ""));
    } catch (e: any) { setStatus(""); setError(label + " failed: " + humanError(e)); console.error(e); }
    finally { setBusy(""); await checkDelegation(); refresh(); }
  }

  async function setup() {
    if (!progs) throw new Error("game client not ready, reconnect the wallet");
    const me = wallet.publicKey as PublicKey;
    const pda = playerPda(me);
    if (!(await baseConn.getAccountInfo(pda))) await progs.base.methods.initPlayer(progs.sess.publicKey).accounts({ authority: me } as any).rpc();
    const again = await baseConn.getAccountInfo(pda);
    if (again && again.owner.equals(PROGRAM_ID)) {
      await progs.base.methods.delegatePlayer().accounts({ authority: me } as any)
        .remainingAccounts([{ pubkey: VALIDATOR, isSigner: false, isWritable: false }]).rpc();
    }
    return "player is on the Ephemeral Rollup";
  }

  const sessionOk = !!(player && progs && player.session.equals(progs.sess.publicKey));

  // Link this browser's session key (wallet signs once; free on the ER).
  const authorize = () => run("Linking browser session key", () => progs!.er.methods.setSession(progs!.sess.publicKey)
    .accounts({ authority: wallet.publicKey, player: playerPda(wallet.publicKey) } as any).rpc({ skipPreflight: true }));

  // ER move signed AND fee-paid by the session key (tested on devnet with 0 lamports: ER fees are 0).
  // Falls back to the wallet if the session key is not linked or the session tx fails.
  async function erMove(build: (p: any, signer: PublicKey) => any) {
    if (!progs) return;
    if (!sessionOk) return await build(progs.er, wallet.publicKey).rpc({ skipPreflight: true });
    try { return await build(progs.erSession, progs.sess.publicKey).rpc({ skipPreflight: true }); }
    catch (e) { console.warn("session tx failed, using wallet", e); return await build(progs.er, wallet.publicKey).rpc({ skipPreflight: true }); }
  }

  const openPack = () => run("Opening pack (MagicBlock VRF)", () => erMove((p, payer) => p.methods.openPack(Math.floor(Math.random() * 256))
    .accounts({ payer, player: playerPda(wallet.publicKey), oracleQueue: EPHEMERAL_QUEUE } as any)));

  const play = (idx: number, dir: number, asset: number) => { setResult(null); return run("Calling " + (dir ? "DOWN" : "UP") + " on " + ASSETS[asset], () =>
    erMove((p, signer) => p.methods.startRound(idx, dir).accounts({ signer, player: playerPda(wallet.publicKey), priceFeed: FEEDS[asset] } as any))); };

  const settle = useCallback(() => {
    if (!player || settling.current) return;
    settling.current = true;
    run("Settling round + committing to Solana", () => erMove((p, payer) => p.methods.settleRound()
      .accounts({ payer, player: playerPda(wallet.publicKey), board: boardPda(), priceFeed: FEEDS[player.round.asset] } as any)))
      .finally(() => { settling.current = false; });
  }, [player, wallet, progs, sessionOk]);

  const round = player?.round;
  const remaining = round?.active ? Math.max(0, round.expiryTs.toNumber() * 1000 - now) : 0;
  // auto-settle when the round's clock hits zero
  useEffect(() => { if (round?.active && remaining === 0 && !busy && !error) settle(); }, [round?.active, remaining, busy, error, settle]);

  const endSession = () => run("Ending session (commit + undelegate)", () => erMove((p, payer) => p.methods.endSession().accounts({ payer, player: playerPda(wallet.publicKey) } as any)));

  const cardsLeft = !!player?.cards?.some((c: any) => !c.used && c.multiplier > 0);
  const st = stage({
    hasPhantom: !!getPhantom(), connected: !!wallet, playerExists: !!player, delegated: delegated !== false,
    sessionOk, packPending: !!player?.packPending, roundActive: !!round?.active, remainingMs: remaining, cardsLeft,
  });

  return (
    <div className="wrap">
      <header><h1>TAPE RUSH</h1><span className="tag">devnet · points only · MagicBlock ER + VRF</span>
        {wallet ? <span className="addr" title={wallet.publicKey.toBase58()}>{shortKey(wallet.publicKey.toBase58())}{player && <i className={"dot " + (sessionOk ? "ok" : "warn")} title={sessionOk ? "session key linked: no popups" : "session key not linked"} />}</span>
          : <span className="connect"><button onClick={connect}>Connect Phantom</button><button className="ghost" onClick={connectBurner}>Use devnet test wallet</button></span>}
      </header>
      <section className="tickers">{ASSETS.map((a, i) => <Ticker key={a} name={a} series={prices[i]} active={round?.active && round.asset === i} />)}</section>

      <div className={"stage s-" + st}><b>{st === "live" || st === "settle" ? "●" : "›"}</b> {STAGE_HINT[st]}</div>
      {error && <div className="error" role="alert"><span>{error}</span><button className="x" onClick={() => setError("")}>×</button></div>}
      {(busy || status) && <p className="status">{busy ? <span className="spin" /> : null}{status}</p>}

      {st === "setup" && wallet?.isBurner && balance !== null && balance < 0.02 && <div className="authorize">
        <button disabled={!!busy} onClick={airdrop}>Get devnet SOL (test wallet: {balance.toFixed(3)} SOL)</button>
        <small>Setup needs ~0.01 devnet SOL once. After that every move is free on the ER.</small></div>}
      {st === "setup" && <button disabled={!!busy} onClick={() => run("Setting up player", setup)}>Set up player (2 devnet txs)</button>}
      {st === "delegate" && <button disabled={!!busy} onClick={() => run("Entering the Ephemeral Rollup", setup)}>Enter the Ephemeral Rollup</button>}

      {player && delegated !== false && (
        <section className="game">
          <div className="stats">Points <b>{player.points.toString()}</b> · Rounds {player.rounds} · Wins {player.wins} · Streak {player.streak} (best {player.bestStreak}) · Packs {player.packs}</div>
          {result && !round?.active && <ResultBanner r={result} onClose={() => setResult(null)} />}
          {round?.active ? (
            <>
              <RoundPanel round={round} series={prices[round.asset]} remaining={remaining} streak={player.streak} settling={st === "settle"} />
              {st === "settle" && error && !busy && <button onClick={() => setError("")}>Retry settle</button>}
            </>
          ) : (
            <>
              {st === "authorize" && <div className="authorize">
                <button disabled={!!busy} onClick={authorize}>Link this browser (1 signature)</button>
                <small>Without it every move asks your wallet. Moves are still free on the ER.</small></div>}
              <div className="cards">
                {player.packPending
                  ? [0, 1, 2].map((i) => <div key={"back" + i} className="card3d"><div className="inner drawing"><div className="face back">?</div></div></div>)
                  : player.cards.map((c: any, i: number) => c.multiplier > 0 && (
                    <div key={player.packs + "-" + i} className="card3d" style={{ animationDelay: i * 140 + "ms" }}>
                      <div className="inner reveal" style={{ animationDelay: i * 140 + "ms" }}>
                        <div className="face back">?</div>
                        <div className={"face front card r" + c.rarity + (c.used ? " used" : "")}>
                          <div className="rar">{RARITY[c.rarity]}</div><div className="asset">{ASSETS[c.asset]}</div>
                          <div>x{c.multiplier} · {c.duration}s</div>
                          <div className="odds">win +{winPoints(c.multiplier, player.streak)} · miss −{missPoints(c.multiplier)}</div>
                          {c.used ? <div className="usedlbl">played</div> : <div className="btns">
                            <button className="up" disabled={!!busy} onClick={() => play(i, 0, c.asset)}>UP ▲</button>
                            <button className="down" disabled={!!busy} onClick={() => play(i, 1, c.asset)}>DOWN ▼</button></div>}
                        </div>
                      </div>
                    </div>))}
              </div>
              {!cardsLeft && <button className="pack" disabled={!!busy || player.packPending} onClick={openPack}>{player.packPending ? "Drawing with VRF…" : "Open market pack"}</button>}
              <button className="ghost" disabled={!!busy} onClick={endSession}>End session (commit + undelegate)</button>
            </>
          )}
        </section>
      )}
      <section className="board"><h2>Leaderboard <small>(live on the ER, committed each round)</small></h2>
        {board ? <ol>{board.entries.filter((e: any) => !e.player.equals(PublicKey.default)).map((e: any) => (
          <li key={e.player.toBase58()} className={wallet && e.player.equals(wallet.publicKey) ? "me" : ""}>{shortKey(e.player.toBase58())} — <b>{e.points.toString()}</b> pts · best streak {e.bestStreak}</li>))}</ol>
          : <p className="muted">Leaderboard loads after you connect.</p>}
        <small>Rounds played: {board?.totalRounds?.toString() ?? "-"} · Program <a href={"https://explorer.solana.com/address/" + PROGRAM_ID.toBase58() + "?cluster=devnet"} target="_blank" rel="noreferrer">{PROGRAM_ID.toBase58().slice(0, 8)}…</a> · Delegation program {DELEGATION_PROGRAM.slice(0, 6)}…</small>
      </section>
      <footer>Win = 100 × multiplier + 20 × streak (bonus capped at 10). Miss = −25 × multiplier. Settle within 15 s of expiry or it counts as a miss. No deposits, no tokens, no real money.</footer>
    </div>
  );
}

function RoundPanel({ round, series, remaining, streak, settling }: { round: any; series: Tick[]; remaining: number; streak: number; settling: boolean }) {
  const entry = round.entryPrice.toNumber() * 10 ** PRICE_EXPONENT;
  const startMs = round.startTs.toNumber() * 1000;
  const win = roundWindow(series, startMs - 1000, round.expiryTs.toNumber() * 1000 + 2000).map((x) => x.p);
  const values = win.length ? win : [entry];
  const live = values.at(-1) ?? entry;
  const o = liveOutcome(entry, live, round.direction);
  const W = 520, H = 120;
  const pct = Math.min(100, (remaining / (round.duration * 1000)) * 100);
  return (
    <div className={"round " + (o === 1 ? "up" : o === 2 ? "down" : "flat")}>
      <div className="rhead">{ASSETS[round.asset]} · {round.direction === 0 ? "UP ▲" : "DOWN ▼"} · x{round.multiplier}
        <span className={"pill o" + o}>{o === 1 ? "winning" : o === 2 ? "losing" : "flat"}</span></div>
      <div className="clock">{settling ? "settling…" : formatClock(remaining)}</div>
      <div className="bar"><div style={{ width: pct + "%" }} /></div>
      <svg className="rspark" viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="none">
        <line x1="0" x2={W} y1={refY(values, entry, H, 6)} y2={refY(values, entry, H, 6)} className="entry" />
        <polyline points={sparkPoints(values, W, H, 6, entry)} fill="none" stroke="currentColor" strokeWidth="2" />
      </svg>
      <div>entry {fmt(entry)} → live {fmt(live)} <span className={live >= entry ? "upc" : "dnc"}>({pctChange(entry, live) >= 0 ? "+" : ""}{pctChange(entry, live).toFixed(3)}%)</span></div>
      <small>if it ends now: {o === 1 ? "+" + winPoints(round.multiplier, streak) : o === 2 ? "−" + missPoints(round.multiplier) : "±0"} pts</small>
    </div>
  );
}

function ResultBanner({ r, onClose }: { r: Result; onClose: () => void }) {
  return (
    <div key={r.key} className={"result o" + r.outcome} onClick={onClose}>
      <b>{OUTCOME[r.outcome]}</b> {r.delta > 0 ? "+" : r.delta < 0 ? "−" : "±"}{Math.abs(r.delta)} pts · {ASSETS[r.asset]} {fmt(r.entry)} → {fmt(r.exit)}
      {r.delta === 0 && (r.outcome === 2 || r.outcome === 4) && <small> (points never go below 0)</small>}
    </div>
  );
}

function Ticker({ name, series, active }: { name: string; series: Tick[]; active?: boolean }) {
  const vals = series.map((x) => x.p);
  const last = vals.at(-1) ?? 0, first = vals[0] ?? last;
  return <div className={"ticker" + (active ? " active" : "")}><div className="nm">{name}/USD</div><div className={"px " + (last >= first ? "upc" : "dnc")}>{last ? fmt(last) : "…"}</div>
    <svg width="160" height="40" className={last >= first ? "upc" : "dnc"}><polyline points={sparkPoints(vals, 160, 40)} fill="none" stroke="currentColor" strokeWidth="1.5" /></svg></div>;
}
