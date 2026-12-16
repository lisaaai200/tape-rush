import { describe, expect, it } from "vitest";
import { winPoints, missPoints, liveOutcome, pushTick, roundWindow, sparkPoints, refY, pctChange, shortKey, formatClock, humanError, stage } from "./logic";

describe("scoring mirrors the program", () => {
  it("win points with capped streak bonus", () => {
    expect(winPoints(1, 0)).toBe(100);
    expect(winPoints(2, 3)).toBe(260);
    expect(winPoints(5, 10)).toBe(700);
    expect(winPoints(1, 99)).toBe(300);
  });
  it("miss points", () => { expect(missPoints(1)).toBe(25); expect(missPoints(5)).toBe(125); });
});

describe("liveOutcome", () => {
  it("handles up, down and flat", () => {
    expect(liveOutcome(100, 101, 0)).toBe(1);
    expect(liveOutcome(100, 99, 0)).toBe(2);
    expect(liveOutcome(100, 99, 1)).toBe(1);
    expect(liveOutcome(100, 101, 1)).toBe(2);
    expect(liveOutcome(100, 100, 1)).toBe(3);
  });
});

describe("tick series", () => {
  it("caps length and skips duplicates", () => {
    let s = [] as { t: number; p: number }[];
    for (let i = 0; i < 10; i++) s = pushTick(s, { t: i, p: i }, 5);
    expect(s.map((x) => x.t)).toEqual([5, 6, 7, 8, 9]);
    expect(pushTick(s, { t: 9, p: 9 }, 5)).toBe(s);
  });
  it("filters a round window", () => {
    const s = [1, 2, 3, 4, 5].map((t) => ({ t, p: t * 10 }));
    expect(roundWindow(s, 2, 4).map((x) => x.p)).toEqual([20, 30, 40]);
    expect(roundWindow(s, 4).map((x) => x.p)).toEqual([40, 50]);
  });
});

describe("sparkline geometry", () => {
  it("empty and single point", () => {
    expect(sparkPoints([], 100, 40)).toBe("");
    expect(sparkPoints([5], 100, 40)).toBe("50.0,38.0");
  });
  it("min at bottom, max at top", () => {
    const pts = sparkPoints([1, 3], 100, 40, 2).split(" ");
    expect(pts[0]).toBe("2.0,38.0");
    expect(pts[1]).toBe("98.0,2.0");
  });
  it("reference widens the range", () => {
    expect(sparkPoints([10, 10], 100, 40, 0, 20)).toBe("0.0,40.0 100.0,40.0");
    expect(refY([10, 10], 20, 40, 0)).toBe(0);
  });
});

describe("formatting", () => {
  it("pct, keys, clock", () => {
    expect(pctChange(100, 101)).toBeCloseTo(1);
    expect(pctChange(0, 5)).toBe(0);
    expect(shortKey("HJ6moq8Q62jmoQeeYFkhtpBf8pbq6BVcfWNyvcwArCXQ")).toBe("HJ6m…rCXQ");
    expect(formatClock(25_400)).toBe("26s");
    expect(formatClock(4_250)).toBe("4.3s");
    expect(formatClock(-5)).toBe("0.0s");
  });
});

describe("humanError", () => {
  it("maps program errors by hex and code", () => {
    expect(humanError(new Error("failed: custom program error: 0x1770"))).toMatch(/session key/);
    expect(humanError(new Error("custom program error: 0x1779"))).toMatch(/not expired/);
    expect(humanError({ error: { errorCode: { number: 6003 } }, message: "x" })).toMatch(/cards you have/);
    expect(humanError(new Error('{"InstructionError":[0,{"Custom":6002}]}'))).toMatch(/already in progress/);
  });
  it("maps wallet and network errors", () => {
    expect(humanError(new Error("User rejected the request."))).toMatch(/rejected/);
    expect(humanError(new Error("Blockhash not found"))).toMatch(/expired/);
    expect(humanError(new Error("Failed to fetch"))).toMatch(/Network/);
  });
  it("truncates unknown long messages", () => {
    expect(humanError(new Error("x".repeat(500))).length).toBe(158);
  });
});

describe("stage machine", () => {
  const base = { hasPhantom: true, connected: true, playerExists: true, delegated: true, sessionOk: true, packPending: false, roundActive: false, remainingMs: 0, cardsLeft: false };
  it("walks the flow", () => {
    expect(stage({ ...base, connected: false, hasPhantom: false })).toBe("no-wallet");
    expect(stage({ ...base, connected: false })).toBe("connect");
    expect(stage({ ...base, playerExists: false })).toBe("setup");
    expect(stage({ ...base, delegated: false })).toBe("delegate");
    expect(stage({ ...base, sessionOk: false })).toBe("authorize");
    expect(stage(base)).toBe("pack");
    expect(stage({ ...base, packPending: true })).toBe("drawing");
    expect(stage({ ...base, cardsLeft: true })).toBe("choose");
    expect(stage({ ...base, roundActive: true, remainingMs: 1000 })).toBe("live");
    expect(stage({ ...base, roundActive: true, remainingMs: 0 })).toBe("settle");
  });
  it("an active round wins over a missing session link (wallet can still settle)", () => {
    expect(stage({ ...base, sessionOk: false, roundActive: true, remainingMs: 0 })).toBe("settle");
  });
});
