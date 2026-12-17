import { describe, expect, it } from "vitest";
import { AllowanceSpecSchema, explainAllowance, type AllowanceSpec } from "../index.js";

const ACCOUNT = "C" + "A".repeat(55);
const TOKEN = "C" + "B".repeat(55);
const OWNER_G = "G" + "A".repeat(55);

const minimal = {
  account: ACCOUNT,
  agentSigner: { kind: "ed25519", keyId: "agent-1" },
  token: TOKEN,
  maxPerTx: "50000000",
  durationLedgers: 17280 * 7,
};

describe("AllowanceSpec", () => {
  it("rejects_missing_duration", () => {
    const { durationLedgers: _d, ...rest } = minimal;
    expect(AllowanceSpecSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects_missing_max_per_tx", () => {
    const { maxPerTx: _m, ...rest } = minimal;
    expect(AllowanceSpecSchema.safeParse(rest).success).toBe(false);
  });

  it("rejects_non_contract_account", () => {
    expect(AllowanceSpecSchema.safeParse({ ...minimal, account: OWNER_G }).success).toBe(false);
  });

  it("accepts_minimal_spec", () => {
    expect(AllowanceSpecSchema.safeParse(minimal).success).toBe(true);
  });

  it("rejects_unknown_keys_and_bad_durations", () => {
    expect(AllowanceSpecSchema.safeParse({ ...minimal, extra: 1 }).success).toBe(false);
    expect(AllowanceSpecSchema.safeParse({ ...minimal, durationLedgers: 0 }).success).toBe(false);
    expect(AllowanceSpecSchema.safeParse({ ...minimal, durationLedgers: 1.5 }).success).toBe(false);
    expect(AllowanceSpecSchema.safeParse({ ...minimal, maxPerTx: "0" }).success).toBe(false);
    expect(AllowanceSpecSchema.safeParse({ ...minimal, maxPerTx: "-5" }).success).toBe(false);
  });
});

describe("explainAllowance", () => {
  const full: AllowanceSpec = AllowanceSpecSchema.parse({
    ...minimal,
    rollingCap: { amount: "200000000", periodLedgers: 17280 },
    balanceFloor: "100000000",
    startLedger: 123456,
  });

  it("explain_mentions_every_limit_set", () => {
    const text = explainAllowance(full);
    expect(text).toContain("50000000");
    expect(text).toContain(`${17280 * 7} ledgers`);
    expect(text).toContain("about 7 days");
    expect(text).toContain("200000000");
    expect(text).toContain("17280 ledgers");
    expect(text).toContain("100000000");
    expect(text).toContain("123456");
    expect(text).toContain("ed25519");
  });

  it("explain_omits_unset_optional_limits", () => {
    const text = explainAllowance(AllowanceSpecSchema.parse(minimal));
    expect(text).not.toMatch(/rolling|floor|start/i);
    expect(text).toContain("50000000");
  });

  it("explain_is_deterministic", () => {
    expect(explainAllowance(full)).toBe(explainAllowance(full));
  });
});
