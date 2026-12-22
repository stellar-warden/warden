import { LEDGERS_PER_DAY } from "@stellar-warden/core";

/** "7d" or "12h" or a plain ledger count ("120960") to ledgers. */
export function parseDuration(input: string): number {
  const m = /^(\d+)(d|h|m)?$/.exec(input.trim());
  if (!m) throw new Error(`cannot read duration "${input}": use ledgers (120960) or 7d, 12h, 30m`);
  const n = Number(m[1]);
  const perUnit = m[2] === "d" ? LEDGERS_PER_DAY : m[2] === "h" ? LEDGERS_PER_DAY / 24 : m[2] === "m" ? LEDGERS_PER_DAY / 1440 : 1;
  const ledgers = Math.round(n * perUnit);
  if (ledgers <= 0) throw new Error("duration must be greater than zero");
  return ledgers;
}
