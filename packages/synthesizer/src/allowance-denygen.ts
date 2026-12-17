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
    startLedger: 900,
    payees: ["C" + "D".repeat(55), "C" + "E".repeat(55)],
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
  const start = spec.startLedger ?? 0;
  const grant = Math.max(1_000_000, start);
  const ledger = grant;
  const okAmount = cap !== undefined && cap < max ? cap : max;

  const base = (over: Partial<AllowanceAttempt> = {}): AllowanceAttempt => ({
    ledger,
    fn: "transfer",
    amount: okAmount.toString(),
    signer: spec.agentSigner.keyId,
    ...(spec.payees && spec.payees.length > 0 ? { to: spec.payees[0] } : {}),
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
  add("permit_zero_amount", "permit", base({ amount: "0" }));
  add("permit_at_valid_until", "permit", base({ ledger: grant + spec.durationLedgers }));
  add("over_max_per_tx", "over_max_per_tx", base({ amount: (max + 1n).toString() }));
  add("wrong_function_approve", "wrong_function", base({ fn: "approve" }));
  add("wrong_function_transfer_from", "wrong_function", base({ fn: "transfer_from" }));
  add("wrong_signer", "wrong_signer", base({ signer: "intruder" }));
  add("revoked", "revoked", base(), fresh({ revoked: true }));
  add("expired", "expired", base({ ledger: grant + spec.durationLedgers + 1 }));
  add("negative_amount", "negative_amount", base({ amount: "-1" }));

  if (cap !== undefined) {
    add("over_rolling_cap", "over_rolling_cap", base({ amount: "1" }), fresh({ spent: [{ ledger, amount: cap.toString() }] }));
    add(
      "rolling_window_still_counts_one_ledger_before_eviction",
      "over_rolling_cap",
      base({ amount: "1" }),
      fresh({ spent: [{ ledger: ledger - period + 1, amount: cap.toString() }] }),
    );
    add(
      "permit_after_window_evicts",
      "permit",
      base(),
      fresh({ spent: [{ ledger: ledger - period, amount: cap.toString() }] }),
    );
  }
  if (spec.payees && spec.payees.length > 0) {
    const stranger = "C" + "F".repeat(55);
    add("payee_not_allowed", "payee_not_allowed", base({ to: stranger }));
    add("payee_not_allowed_when_missing", "payee_not_allowed", { ...base(), to: undefined });
    if (spec.payees.length > 1) add("permit_second_payee", "permit", base({ to: spec.payees[1] }));
    add("permit_zero_amount_to_unlisted_payee", "permit", base({ amount: "0", to: stranger }));
  }
  if (start > 0) {
    add("not_yet_valid", "not_yet_valid", base({ ledger: start - 1 }));
    add("permit_at_start_ledger", "permit", base({ ledger: start }));
  }
  return out;
}

/** The exact bytes of `contracts/allowance-guard/tests/cases.json`. */
export function renderAllowanceCasesFile(): string {
  const spec = canonicalAllowanceSpec();
  return JSON.stringify({ spec, cases: generateAllowanceCases(spec) }, null, 2) + "\n";
}
