import { AllowanceSpecSchema, flattenInvocations, type AllowanceSpec, type Recording } from "@stellar-warden/core";

const LEDGERS_PER_DAY = 17280;

export interface InferAllowanceOptions {
  /** Added on top of what was recorded, in percent. */
  headroomPct: number;
  /** Required: how long the grant lasts, in ledgers. */
  durationLedgers: number;
  /** Which token to govern when the recording moves several. */
  token?: string;
  agentSigner?: AllowanceSpec["agentSigner"];
}

const withHeadroom = (v: bigint, pct: number): bigint => (v * BigInt(100 + pct) + 99n) / 100n;

/**
 * Propose limits from a recorded flow: max per transaction is the largest recorded transfer plus
 * headroom; the daily cap is the recorded total plus headroom (the recording is treated as one day).
 */
export function inferAllowance(recording: Recording, opts: InferAllowanceOptions): AllowanceSpec {
  if (!Number.isInteger(opts.durationLedgers) || opts.durationLedgers <= 0) {
    throw new Error("durationLedgers is required and must be a positive integer");
  }
  if (!Number.isFinite(opts.headroomPct) || opts.headroomPct < 0) {
    throw new Error("headroomPct must be zero or more");
  }

  const transfers = recording.entries
    .flatMap(flattenInvocations)
    .filter((i) => i.function === "transfer" && i.args.length === 3 && i.args[2]?.kind === "i128");
  if (transfers.length === 0) throw new Error("recording has no token transfer to base an allowance on");

  const tokens = [...new Set(transfers.map((t) => t.contract))];
  const token = opts.token ?? tokens[0]!;
  if (!opts.token && tokens.length > 1) {
    throw new Error(`recording moves ${tokens.length} tokens; pass opts.token to choose one`);
  }

  const amounts = transfers
    .filter((t) => t.contract === token)
    .map((t) => BigInt((t.args[2] as { value: string }).value));
  if (amounts.length === 0) throw new Error(`recording has no transfer on token ${token}`);
  const largest = amounts.reduce((a, b) => (a > b ? a : b));
  const total = amounts.reduce((a, b) => a + b, 0n);

  return AllowanceSpecSchema.parse({
    account: recording.account,
    agentSigner: opts.agentSigner ?? { kind: "ed25519", keyId: "agent" },
    token,
    maxPerTx: withHeadroom(largest, opts.headroomPct).toString(),
    durationLedgers: opts.durationLedgers,
    rollingCap: { amount: withHeadroom(total, opts.headroomPct).toString(), periodLedgers: LEDGERS_PER_DAY },
  });
}
