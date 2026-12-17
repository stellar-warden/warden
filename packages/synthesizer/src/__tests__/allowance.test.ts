import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { AllowanceSpecSchema, type AllowanceSpec } from "@stellar-warden/core";
import {
  canonicalAllowanceSpec,
  evalAllowance,
  generateAllowanceCases,
  inferAllowance,
  recordSpend,
  renderAllowanceCasesFile,
  type AllowanceAttempt,
  type AllowanceReason,
  type AllowanceState,
} from "../index.js";
import { ACCOUNT, USDC, payrollRecording } from "./fixtures.js";

const GRANT = 1_000;
const spec: AllowanceSpec = AllowanceSpecSchema.parse({
  account: ACCOUNT,
  agentSigner: { kind: "ed25519", keyId: "agent-1" },
  token: USDC,
  maxPerTx: "100",
  durationLedgers: 500,
  rollingCap: { amount: "250", periodLedgers: 100 },
  startLedger: 900,
});
const fresh = (): AllowanceState => ({ spent: [], revoked: false, grantLedger: GRANT });
const attempt = (over: Partial<AllowanceAttempt> = {}): AllowanceAttempt => ({
  ledger: GRANT + 10,
  fn: "transfer",
  amount: "100",
  signer: "agent-1",
  ...over,
});

describe("evalAllowance", () => {
  it("eval_permits_at_max_per_tx", () => {
    expect(evalAllowance(spec, attempt({ amount: "100" }), fresh())).toEqual({ ok: true });
  });

  it("eval_refuses_each_reason", () => {
    const why = (a: Partial<AllowanceAttempt>, s: Partial<AllowanceState> = {}) => {
      const r = evalAllowance(spec, attempt(a), { ...fresh(), ...s });
      return r.ok ? "permit" : r.reason;
    };
    const table: [AllowanceReason, string][] = [
      ["over_max_per_tx", why({ amount: "101" })],
      ["over_rolling_cap", why({ amount: "100" }, { spent: [{ ledger: GRANT + 5, amount: "200" }] })],
      ["not_yet_valid", why({ ledger: 899 })],
      ["expired", why({ ledger: GRANT + 500 + 1 })],
      ["wrong_function", why({ fn: "approve" })],
      ["wrong_signer", why({ signer: "intruder" })],
      ["revoked", why({}, { revoked: true })],
      ["negative_amount", why({ amount: "-1" })],
    ];
    for (const [want, got] of table) expect(got, want).toBe(want);
  });

  it("boundaries_are_inclusive_where_the_contracts_are", () => {
    // valid_until itself is still valid (OZ refuses only valid_until < ledger).
    expect(evalAllowance(spec, attempt({ ledger: GRANT + 500 }), fresh()).ok).toBe(true);
    // start ledger itself is permitted.
    expect(evalAllowance(spec, attempt({ ledger: 900 }), fresh()).ok).toBe(true);
    // zero is always a no-op, even revoked-looking limits do not apply.
    expect(evalAllowance(spec, attempt({ amount: "0", ledger: 1 }), fresh()).ok).toBe(true);
  });

  it("rolling_window_evicts_after_period", () => {
    let state = fresh();
    const a1 = attempt({ ledger: GRANT + 10, amount: "100" });
    const a2 = attempt({ ledger: GRANT + 20, amount: "100" });
    for (const a of [a1, a2]) {
      expect(evalAllowance(spec, a, state).ok).toBe(true);
      state = recordSpend(state, a);
    }
    // 200 spent; 100 more would make 300 > 250.
    const a3 = attempt({ ledger: GRANT + 30, amount: "100" });
    expect(evalAllowance(spec, a3, state)).toEqual({ ok: false, reason: "over_rolling_cap" });
    // First entry (ledger GRANT+10) leaves the window at ledger GRANT+110 (entry <= ledger - period).
    expect(evalAllowance(spec, attempt({ ledger: GRANT + 109, amount: "100" }), state).ok).toBe(false);
    expect(evalAllowance(spec, attempt({ ledger: GRANT + 110, amount: "100" }), state).ok).toBe(true);
  });
});

describe("payee allowlist", () => {
  const A = "C" + "D".repeat(55);
  const B = "C" + "E".repeat(55);
  const STRANGER = "C" + "F".repeat(55);
  const listed: AllowanceSpec = AllowanceSpecSchema.parse({ ...spec, payees: [A, B] });
  const why = (a: Partial<AllowanceAttempt>, s: AllowanceSpec = listed) => {
    const r = evalAllowance(s, attempt(a), fresh());
    return r.ok ? "permit" : r.reason;
  };

  it("permits each listed payee and refuses anyone else", () => {
    expect(why({ to: A })).toBe("permit");
    expect(why({ to: B })).toBe("permit");
    expect(why({ to: STRANGER })).toBe("payee_not_allowed");
  });

  it("refuses an attempt that names no payee when a list is set", () => {
    expect(why({})).toBe("payee_not_allowed");
  });

  it("ignores the payee when there is no list", () => {
    expect(why({ to: STRANGER }, spec)).toBe("permit");
    expect(why({}, spec)).toBe("permit");
  });

  it("zero amount to an unlisted payee is permitted, like the contract", () => {
    expect(why({ amount: "0", to: STRANGER })).toBe("permit");
  });

  it("is checked after not_yet_valid and before the per-transaction maximum", () => {
    expect(why({ ledger: 899, to: STRANGER })).toBe("not_yet_valid");
    expect(why({ amount: "101", to: STRANGER })).toBe("payee_not_allowed");
    expect(why({ amount: "101", to: A })).toBe("over_max_per_tx");
  });

  it("the canonical spec generates the payee cases", () => {
    const names = generateAllowanceCases(canonicalAllowanceSpec()).map((c) => c.name);
    for (const n of ["payee_not_allowed", "payee_not_allowed_when_missing", "permit_second_payee", "permit_zero_amount_to_unlisted_payee"]) {
      expect(names, n).toContain(n);
    }
  });
});

describe("generateAllowanceCases", () => {
  it("generate_cases_covers_every_reason", () => {
    const cases = generateAllowanceCases(spec);
    const seen = new Set(cases.map((c) => c.expect));
    const reasons: AllowanceReason[] = [
      "over_max_per_tx",
      "over_rolling_cap",
      "not_yet_valid",
      "expired",
      "wrong_function",
      "wrong_signer",
      "revoked",
      "negative_amount",
    ];
    for (const r of reasons) expect(seen.has(r), r).toBe(true);
    expect(seen.has("permit")).toBe(true);
    for (const c of cases) {
      const r = evalAllowance(spec, c.attempt, c.state);
      expect(r.ok ? "permit" : r.reason, c.name).toBe(c.expect);
    }
  });

  it("minimal_spec_generates_only_reachable_reasons", () => {
    const min = AllowanceSpecSchema.parse({
      account: ACCOUNT,
      agentSigner: { kind: "ed25519", keyId: "a" },
      token: USDC,
      maxPerTx: "10",
      durationLedgers: 50,
    });
    const seen = new Set(generateAllowanceCases(min).map((c) => c.expect));
    expect(seen.has("payee_not_allowed")).toBe(false);
    expect(seen.has("over_rolling_cap")).toBe(false);
    expect(seen.has("not_yet_valid")).toBe(false);
    expect(seen.has("over_max_per_tx")).toBe(true);
  });

  it("cases_file_is_current", () => {
    const path = fileURLToPath(new URL("../../../../contracts/allowance-guard/tests/cases.json", import.meta.url));
    expect(readFileSync(path, "utf8")).toBe(renderAllowanceCasesFile());
  });

  it("canonical_spec_parses", () => {
    expect(AllowanceSpecSchema.safeParse(canonicalAllowanceSpec()).success).toBe(true);
  });
});

describe("inferAllowance", () => {
  it("infer_adds_headroom_and_requires_duration", () => {
    const s = inferAllowance(payrollRecording(), { headroomPct: 20, durationLedgers: 17280 * 7 });
    // largest recorded transfer 1_500_000_000 * 1.2
    expect(s.maxPerTx).toBe("1800000000");
    // recorded total 2_400_000_000 * 1.2, one day
    expect(s.rollingCap).toEqual({ amount: "2880000000", periodLedgers: 17280 });
    expect(s.durationLedgers).toBe(17280 * 7);
    expect(s.token).toBe(USDC);
    expect(s.account).toBe(ACCOUNT);
    expect(() => inferAllowance(payrollRecording(), { headroomPct: 20, durationLedgers: 0 })).toThrow();
  });

  it("infer_refuses_a_recording_without_transfers", () => {
    const rec = payrollRecording();
    rec.entries = rec.entries.slice(0, 1);
    expect(() => inferAllowance(rec, { headroomPct: 10, durationLedgers: 100 })).toThrow(/transfer/);
  });
});
