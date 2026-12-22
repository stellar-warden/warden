import type { AllowanceSpec } from "@stellar-warden/core";

/**
 * Reference evaluator for an AllowanceSpec. It mirrors what the account does on-chain
 * (rule validity, signer match) plus what OZ `spending_limit` and Warden's
 * `allowance-guard` enforce, so the two implementations can be compared case by case.
 * It decides nothing on-chain: the contracts do.
 */

export type AllowanceReason =
  | "over_max_per_tx"
  | "over_rolling_cap"
  | "not_yet_valid"
  | "payee_not_allowed"
  | "expired"
  | "wrong_function"
  | "wrong_signer"
  | "revoked"
  | "negative_amount";

export interface AllowanceAttempt {
  ledger: number;
  fn: string;
  /** i128 as decimal string. */
  amount: string;
  /** Key id of the signer that authorized the call. */
  signer: string;
  /** Payee of the transfer (its second argument). Only consulted when the spec has `payees`. */
  to?: string;
}

export interface AllowanceState {
  /** Transfers already counted by the rolling window, oldest first. */
  spent: { ledger: number; amount: string }[];
  revoked: boolean;
  /** Ledger at which the rule was added. The rule's `valid_until` is this plus `durationLedgers`. */
  grantLedger: number;
}

export type AllowanceVerdict = { ok: true } | { ok: false; reason: AllowanceReason };

const refuse = (reason: AllowanceReason): AllowanceVerdict => ({ ok: false, reason });

/**
 * Check order follows the account: rule gone, rule expired, signer not in rule, then the
 * policies in rule order ([spending_limit, allowance-guard]).
 */
export function evalAllowance(spec: AllowanceSpec, a: AllowanceAttempt, state: AllowanceState): AllowanceVerdict {
  if (state.revoked) return refuse("revoked");
  // OZ refuses a rule only when `valid_until < ledger`, so valid_until itself is still valid.
  if (a.ledger > state.grantLedger + spec.durationLedgers) return refuse("expired");
  if (a.signer !== spec.agentSigner.keyId) return refuse("wrong_signer");
  if (a.fn !== "transfer") return refuse("wrong_function");

  const amount = BigInt(a.amount);
  if (amount < 0n) return refuse("negative_amount");
  // A zero transfer moves nothing; both policies let it through.
  if (amount === 0n) return { ok: true };

  if (spec.rollingCap) {
    const cutoff = Math.max(0, a.ledger - spec.rollingCap.periodLedgers);
    let total = 0n;
    for (const e of state.spent) if (e.ledger > cutoff) total += BigInt(e.amount);
    if (total + amount > BigInt(spec.rollingCap.amount)) return refuse("over_rolling_cap");
  }
  if (a.ledger < (spec.startLedger ?? 0)) return refuse("not_yet_valid");
  if (spec.payees && spec.payees.length > 0 && (a.to === undefined || !spec.payees.includes(a.to))) {
    return refuse("payee_not_allowed");
  }
  if (amount > BigInt(spec.maxPerTx)) return refuse("over_max_per_tx");
  return { ok: true };
}

/** State after a permitted, non-zero transfer. Zero transfers leave the window untouched. */
export function recordSpend(state: AllowanceState, a: AllowanceAttempt): AllowanceState {
  if (BigInt(a.amount) <= 0n) return state;
  return { ...state, spent: [...state.spent, { ledger: a.ledger, amount: a.amount }] };
}
