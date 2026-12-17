// Pure UI helpers (no wallet / RPC), mirrored from the on-chain rules where relevant.

export type Tick = { t: number; p: number }; // t = ms epoch, p = price in USD

export const SETTLE_GRACE_SECONDS = 15;
export const MULTIPLIERS = [1, 2, 3, 5] as const;

/** Same as the program: 100 x multiplier + 20 x streak (bonus capped at streak 10). */
export const winPoints = (multiplier: number, streak: number) => 100 * multiplier + 20 * Math.min(streak, 10);
/** Same as the program: 25 x multiplier on a loss or a late settle. */
export const missPoints = (multiplier: number) => 25 * multiplier;

/** Live state of an active round: 1 win, 2 loss, 3 flat (push). direction 0 = UP, 1 = DOWN. */
export function liveOutcome(entry: number, live: number, direction: number): 1 | 2 | 3 {
  if (live === entry) return 3;
  return (live > entry) === (direction === 0) ? 1 : 2;
}

/** Keep the last `max` ticks after appending one (ignores exact duplicates of the last tick). */
export function pushTick(series: Tick[], tick: Tick, max = 240): Tick[] {
  const last = series.at(-1);
  if (last && last.t === tick.t && last.p === tick.p) return series;
  const out = series.length >= max ? series.slice(series.length - max + 1) : series.slice();
  out.push(tick);
  return out;
}

/** Ticks that belong to a round window [startMs, endMs]. */
export const roundWindow = (series: Tick[], startMs: number, endMs = Infinity) => series.filter((x) => x.t >= startMs && x.t <= endMs);

/**
 * SVG polyline points for a series in a w x h box (with padding), optional fixed reference
 * (e.g. the entry price) so it is always inside the y-range. Returns "" for no data.
 */
export function sparkPoints(values: number[], w: number, h: number, pad = 2, ref?: number): string {
  if (!values.length) return "";
  const all = ref === undefined ? values : [...values, ref];
  const min = Math.min(...all), max = Math.max(...all);
  const span = max - min || 1;
  const n = values.length;
  return values.map((v, i) => {
    const x = n === 1 ? w / 2 : (i / (n - 1)) * (w - 2 * pad) + pad;
    const y = h - pad - ((v - min) / span) * (h - 2 * pad);
    return x.toFixed(1) + "," + y.toFixed(1);
  }).join(" ");
}

/** y coordinate of a reference price in the same box as sparkPoints. */
export function refY(values: number[], ref: number, h: number, pad = 2): number {
  const all = [...values, ref];
  const min = Math.min(...all), max = Math.max(...all);
  const span = max - min || 1;
  return h - pad - ((ref - min) / span) * (h - 2 * pad);
}

/** Percent change, signed, 3 decimals. */
export const pctChange = (from: number, to: number) => (from ? ((to - from) / from) * 100 : 0);

export const shortKey = (k: string) => (k.length > 10 ? k.slice(0, 4) + "…" + k.slice(-4) : k);

export function formatClock(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  return s >= 10 ? Math.ceil(s) + "s" : s.toFixed(1) + "s";
}

/** Program error codes (Anchor custom errors start at 6000) -> player-facing text. */
export const PROGRAM_ERRORS: Record<number, string> = {
  6000: "This browser's session key is not linked to your player. Re-authorize the browser.",
  6001: "A pack is already being drawn. Wait for the VRF reveal.",
  6002: "A round is already in progress.",
  6003: "Play the cards you have before opening a new pack.",
  6004: "Invalid direction.",
  6005: "That card is used or invalid.",
  6006: "Wrong price feed for this card.",
  6007: "The oracle returned a bad price. Try again in a moment.",
  6008: "There is no active round to settle.",
  6009: "The round has not expired yet.",
};

/** Turn wallet / RPC / program errors into one short sentence. */
export function humanError(e: unknown): string {
  const msg = String((e as any)?.message ?? e ?? "unknown error");
  const code = (e as any)?.error?.errorCode?.number ?? (e as any)?.code;
  if (typeof code === "number" && PROGRAM_ERRORS[code]) return PROGRAM_ERRORS[code];
  const hex = msg.match(/custom program error: 0x([0-9a-f]+)/i);
  if (hex) {
    const n = parseInt(hex[1], 16);
    if (PROGRAM_ERRORS[n]) return PROGRAM_ERRORS[n];
    return "Program error " + n + ".";
  }
  const named = msg.match(/"Custom":\s*(\d+)/);
  if (named && PROGRAM_ERRORS[Number(named[1])]) return PROGRAM_ERRORS[Number(named[1])];
  if (/user rejected|rejected the request|4001/i.test(msg)) return "You rejected the request in your wallet.";
  if (/blockhash not found|block height exceeded|expired/i.test(msg)) return "The transaction expired. Please try again.";
  if (/insufficient (funds|lamports)|0x1\b/i.test(msg)) return "Not enough devnet SOL in your wallet (only needed for setup on Solana).";
  if (/failed to fetch|network|ECONN|timeout/i.test(msg)) return "Network problem talking to the RPC. Check your connection and retry.";
  if (/too old|PriceTooOld|stale/i.test(msg)) return "The oracle price is stale right now. Try again in a few seconds.";
  return msg.length > 160 ? msg.slice(0, 157) + "…" : msg;
}

export type Stage =
  | "no-wallet" | "connect" | "setup" | "delegate" | "authorize"
  | "pack" | "drawing" | "choose" | "live" | "settle";

/** Which screen/state the game is in. */
export function stage(s: {
  hasPhantom: boolean; connected: boolean; playerExists: boolean; delegated: boolean;
  sessionOk: boolean; packPending: boolean; roundActive: boolean; remainingMs: number; cardsLeft: boolean;
}): Stage {
  if (!s.connected) return s.hasPhantom ? "connect" : "no-wallet";
  if (!s.playerExists) return "setup";
  if (!s.delegated) return "delegate";
  if (s.roundActive) return s.remainingMs > 0 ? "live" : "settle";
  if (s.packPending) return "drawing";
  if (!s.sessionOk) return "authorize";
  return s.cardsLeft ? "choose" : "pack";
}

export const STAGE_HINT: Record<Stage, string> = {
  "no-wallet": "Install Phantom (Devnet) or use the devnet test wallet to play.",
  connect: "Connect Phantom (devnet) or use the devnet test wallet. Points only, no real money.",
  setup: "Create your player on Solana devnet (wallet pays a tiny devnet fee once).",
  delegate: "Move your player into the MagicBlock Ephemeral Rollup to play gasless rounds.",
  authorize: "Link this browser's session key so moves don't need a wallet popup (one signature, free on the ER).",
  pack: "Open a market pack. Cards are drawn with MagicBlock VRF.",
  drawing: "Drawing your pack with verifiable randomness…",
  choose: "Pick a card and call UP or DOWN.",
  live: "Round live. Price streams from the on-ER oracle.",
  settle: "Time! Settling against the oracle and committing to Solana…",
};
