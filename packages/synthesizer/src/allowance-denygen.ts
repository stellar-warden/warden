import { AllowanceSpecSchema, type AllowanceSpec } from "@stellar-warden/core";
import {
  evalAllowance,
  type AllowanceAttempt,
  type AllowanceReason,
  type AllowanceState,
} from "./allowance-eval.js";

export interface AllowanceCase {
  name: string;
  attempt: AllowanceAttempt;
  state: AllowanceState;
  expect: "permit" | AllowanceReason;
}

/** Fixed spec behind the committed `cases.json`, so the file is reproducible byte for byte. */
export function canonicalAllowanceSpec(): AllowanceSpec {
  return AllowanceSpecSchema.parse({
    account: "C" + "A".repeat(55),
    agentSigner: { kind: "ed25519", keyId: "agent-1" },
    token: "C" + "B".repeat(55),
    maxPerTx: "100",
    durationLedgers: 500,
    rollingCap: { amount: "250", periodLedgers: 100 },
    balanceFloor: "1000",
    startLedger: 900,
  });
}

/**
 * Permit and deny cases for one spec. Each deny case breaks exactly one limit; a case whose
 * intended reason is unreachable for this spec (say the rolling cap sits below max per tx) is
 * dropped rather than mislabelled. `expect` always comes from the reference evaluator.
 */
export function generateAllowanceCases(spec: AllowanceSpec): AllowanceCase[] {
  const max = BigInt(spec.maxPerTx);
  const cap = spec.rollingCap ? BigInt(spec.rollingCap.amount) : undefined;
  const period = spec.rollingCap?.periodLedgers ?? 0;
  const floor = spec.balanceFloor !== undefined ? BigInt(spec.balanceFloor) : 0n;
  const start = spec.startLedger ?? 0;
  const grant = Math.max(1_000_000, start);
  const ledger = grant;
  const okAmount = cap !== undefined && cap < max ? cap : max;
  const rich = (amount: bigint) => (floor + amount + 1000n).toString();

  const base = (over: Partial<AllowanceAttempt> = {}): AllowanceAttempt => ({
    ledger,
    fn: "transfer",
    amount: okAmount.toString(),
    balance: rich(okAmount),
    signer: spec.agentSigner.keyId,
    ...over,
  });
  const fresh = (over: Partial<AllowanceState> = {}): AllowanceState => ({
    spent: [],
    revoked: false,
    grantLedger: grant,
    ...over,
  });

  const out: AllowanceCase[] = [];
  const add = (name: string, intended: "permit" | AllowanceReason, attempt: AllowanceAttempt, state = fresh()) => {
    const v = evalAllowance(spec, attempt, state);
    const got = v.ok ? "permit" : v.reason;
    if (got !== intended) return; // unreachable for this spec
    out.push({ name, attempt, state, expect: got });
  };

  add("permit_at_limit", "permit", base());
  add("permit_zero_amount", "permit", base({ amount: "0", balance: "0" }));
  add("permit_at_valid_until", "permit", base({ ledger: grant + spec.durationLedgers }));
  add("over_max_per_tx", "over_max_per_tx", base({ amount: (max + 1n).toString(), balance: rich(max + 1n) }));
  add("wrong_function_approve", "wrong_function", base({ fn: "approve" }));
  add("wrong_function_transfer_from", "wrong_function", base({ fn: "transfer_from" }));
  add("wrong_signer", "wrong_signer", base({ signer: "intruder" }));
  add("revoked", "revoked", base(), fresh({ revoked: true }));
  add("expired", "expired", base({ ledger: grant + spec.durationLedgers + 1 }));
  add("negative_amount", "negative_amount", base({ amount: "-1" }));

  if (cap !== undefined) {
    add("over_rolling_cap", "over_rolling_cap", base({ amount: "1", balance: rich(1n) }), fresh({ spent: [{ ledger, amount: cap.toString() }] }));
    add(
      "rolling_window_still_counts_one_ledger_before_eviction",
      "over_rolling_cap",
      base({ amount: "1", balance: rich(1n) }),
      fresh({ spent: [{ ledger: ledger - period + 1, amount: cap.toString() }] }),
    );
    add(
      "permit_after_window_evicts",
      "permit",
      base(),
      fresh({ spent: [{ ledger: ledger - period, amount: cap.toString() }] }),
    );
  }
  if (start > 0) {
    add("not_yet_valid", "not_yet_valid", base({ ledger: start - 1 }));
    add("permit_at_start_ledger", "permit", base({ ledger: start }));
  }
  if (spec.balanceFloor !== undefined) {
    add("below_floor", "below_floor", base({ balance: (floor + okAmount - 1n).toString() }));
    add("permit_exactly_at_floor", "permit", base({ balance: (floor + okAmount).toString() }));
  }
  return out;
}

/** The exact bytes of `contracts/allowance-guard/tests/cases.json`. */
export function renderAllowanceCasesFile(): string {
  const spec = canonicalAllowanceSpec();
  return JSON.stringify({ spec, cases: generateAllowanceCases(spec) }, null, 2) + "\n";
}
