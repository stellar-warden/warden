import { expect, test } from "vitest";
import { resetTrick, type TrickChain } from "./reset-trick.js";

const PERIOD = 24;

/** One ledger per sleep; a payment lands `lag` ledgers later. `full` says whether the limit is used up. */
function fakeChain(start: number, full: (paidAt: number, now: number) => boolean, lag = 1): TrickChain {
  let now = start;
  let paidAt: number | undefined;
  return {
    latestLedger: async () => now,
    sleep: async () => void now++,
    pay: async () => {
      if (paidAt !== undefined && full(paidAt, now)) return { paid: false, code: 105 };
      now += lag;
      paidAt = now;
      return { paid: true, ledger: now, hash: "h" };
    },
  };
}
const rolling = (paidAt: number, now: number) => paidAt + PERIOD > now;
const resetting = (paidAt: number, now: number) => Math.floor(paidAt / PERIOD) === Math.floor(now / PERIOD);

test("a rolling limit refuses the second round, wherever in the period it starts", async () => {
  for (let start = 1000; start < 1000 + PERIOD; start++) {
    const r = await resetTrick(fakeChain(start, rolling), PERIOD);
    expect(r.reset % PERIOD).toBe(0);
    expect(r.before.ledger).toBeLessThan(r.reset);
    expect(r.after.ledger).toBeGreaterThanOrEqual(r.reset);
    expect(r.after.code).toBe(105);
  }
});

test("the same steps catch a limit that resets", async () => {
  await expect(resetTrick(fakeChain(1000, resetting), PERIOD)).rejects.toThrow("spent twice");
});

test("a payment that lands after the reset proves nothing, so it is an error", async () => {
  await expect(resetTrick(fakeChain(1000, rolling, 9), PERIOD)).rejects.toThrow("too late");
});
