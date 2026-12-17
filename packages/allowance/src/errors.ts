import type { AllowanceReason } from "@stellar-warden/synthesizer";

export type RefusalReason = AllowanceReason | "history_full" | "unknown";

export interface Refusal {
  reason: RefusalReason;
  code?: number;
  limit?: string;
  spent?: string;
  attempted?: string;
  resetsAtLedger?: number;
  /** The underlying error text (truncated), kept when the reason is `unknown` so nothing is hidden. */
  message?: string;
}

/**
 * Contract error code to reason. Codes come from OZ `spending_limit` (3220-3227), OZ smart account
 * (3000-3018) and Warden's `allowance-guard` (4300-4307). 3002 is deliberately `unknown`: OZ returns
 * it both for an expired rule and for a call no rule covers, so the agent decides using its clock.
 */
export function mapContractError(code: number): RefusalReason {
  switch (code) {
    case 3221:
      return "over_rolling_cap";
    case 3224:
      return "history_full";
    case 3223:
    case 4306:
      return "wrong_function";
    case 3226:
    case 4307:
      return "negative_amount";
    case 4303:
      return "over_max_per_tx";
    case 4304:
      return "not_yet_valid";
    case 3000:
      return "revoked";
    default:
      return "unknown";
  }
}

/** Pull the first `Error(Contract, #N)` out of a simulation or submit error text. */
export function parseContractCode(text: string): number | undefined {
  const m = /Error\(Contract, #(\d+)\)/.exec(text);
  return m ? Number(m[1]) : undefined;
}

export function refusalFromError(err: unknown): Refusal {
  const text = err instanceof Error ? err.message : String(err);
  const code = parseContractCode(text);
  const reason = code === undefined ? "unknown" : mapContractError(code);
  const refusal: Refusal = code === undefined ? { reason } : { reason, code };
  if (reason === "unknown") refusal.message = text.slice(0, 1200);
  return refusal;
}
