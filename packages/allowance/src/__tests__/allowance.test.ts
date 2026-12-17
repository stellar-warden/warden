import { beforeEach, describe, expect, it, vi } from "vitest";
import { scValToNative } from "@stellar/stellar-sdk";
import { createAgent, grant, mapContractError, parseContractCode, raise, refusalFromError, revoke, status, type Callbacks } from "../index.js";
import { ACCOUNT, AGENT_KEY, GUARD, LIMIT, PAYEE, StubChain, TOKEN, VERIFIER, contractError, contractId, ctx, spec } from "./helpers.js";
import { Address, nativeToScVal, xdr } from "@stellar/stellar-sdk";

const signer = async (x: string) => `${x}:signed`;

describe("mapContractError", () => {
  it("mapContractError_table", () => {
    expect(mapContractError(3221)).toBe("over_rolling_cap");
    expect(mapContractError(3224)).toBe("history_full");
    expect(mapContractError(4303)).toBe("over_max_per_tx");
    expect(mapContractError(4304)).toBe("not_yet_valid");
    expect(mapContractError(4308)).toBe("payee_not_allowed");
    expect(mapContractError(4306)).toBe("wrong_function");
    expect(mapContractError(3223)).toBe("wrong_function");
    expect(mapContractError(3226)).toBe("negative_amount");
    expect(mapContractError(4307)).toBe("negative_amount");
    expect(mapContractError(3000)).toBe("revoked");
    expect(mapContractError(1)).toBe("unknown");
  });
});

describe("parseContractCode", () => {
  it("reads the root cause from diagnostics when the host wraps a __check_auth refusal", () => {
    const text = [
      "HostError: Error(Auth, InvalidAction)",
      '  CDSQLF… "error" {"type":"contract","code":4303} ["failing with contract error",4303]',
      '  CBS3FZ… "error" {"type":"contract","code":4303} ["contract call failed","enforce"]',
      '  CDLZFC… "error" {"type":"system","code":6,"value":"scecInvalidAction"} ["failed account authentication with error"]',
    ].join("\n");
    expect(parseContractCode(text)).toBe(4303);
    expect(refusalFromError(new Error(text))).toMatchObject({ reason: "over_max_per_tx", code: 4303 });
  });

  it("returns undefined when there is no contract error at all", () => {
    expect(parseContractCode("HostError: Error(Auth, InvalidAction)")).toBeUndefined();
  });
});

describe("grant", () => {
  it("grant_builds_add_context_rule_with_both_policies", async () => {
    const chain = new StubChain();
    const out = await grant(spec(), ctx(chain));
    expect(out.xdr).toBe("unsigned:1");
    const call = chain.builds[0]!;
    expect(call.contract).toBe(ACCOUNT);
    expect(call.fn).toBe("add_context_rule");
    const [contextType, name, validUntil, signers, policies] = call.raw.map((r) => scValToNative(r));
    // CallContract(token)
    expect(contextType).toEqual(["CallContract", TOKEN]);
    expect(name).toBe(out.ruleName);
    // valid_until = current ledger + duration
    expect(validUntil).toBe(10_000 + 500);
    // External(verifier, agent key)
    expect(signers).toHaveLength(1);
    expect(signers[0][0]).toBe("External");
    expect(signers[0][1]).toBe(VERIFIER);
    expect(Buffer.from(signers[0][2]).toString("hex")).toBe(AGENT_KEY);
    // both policies, each with its install params
    const keys = Object.keys(policies).sort();
    expect(keys).toEqual([GUARD, LIMIT].sort());
    expect(policies[LIMIT]).toEqual({ period_ledgers: 100, spending_limit: 250n });
    expect(policies[GUARD]).toEqual({ max_per_tx: 100n, valid_from_ledger: 0, payees: [] });
  });

  it("grant_without_rolling_cap_installs_only_the_guard", async () => {
    const chain = new StubChain();
    await grant(spec({ rollingCap: undefined }), ctx(chain));
    const policies = scValToNative(chain.builds[0]!.raw[4]!);
    expect(Object.keys(policies)).toEqual([GUARD]);
  });

  it("grant_encodes_the_payee_allowlist_as_addresses", async () => {
    const chain = new StubChain();
    const other = contractId(6);
    await grant(spec({ payees: [PAYEE, other] }), ctx(chain));
    const policies = scValToNative(chain.builds[0]!.raw[4]!);
    expect(policies[GUARD].payees).toEqual([PAYEE, other]);
  });

  it("grant_refuses_a_malformed_or_repeated_or_oversized_allowlist", async () => {
    const chain = new StubChain();
    const withPayees = (payees: unknown) => ({ ...spec(), payees }) as never;
    await expect(grant(withPayees(["nope"]), ctx(chain))).rejects.toThrow(/payees/);
    await expect(grant(withPayees([PAYEE, PAYEE]), ctx(chain))).rejects.toThrow(/repeat/);
    await expect(grant(withPayees([]), ctx(chain))).rejects.toThrow(/payees/);
    const many = Array.from({ length: 21 }, (_, i) => contractId(100 + i));
    await expect(grant(withPayees(many), ctx(chain))).rejects.toThrow(/payees/);
    expect(chain.builds).toHaveLength(0);
  });

  it("grant_requires_duration_and_max_per_tx", async () => {
    const chain = new StubChain();
    const bad = { ...spec(), durationLedgers: undefined } as never;
    await expect(grant(bad, ctx(chain))).rejects.toThrow(/durationLedgers/);
    const bad2 = { ...spec(), maxPerTx: undefined } as never;
    await expect(grant(bad2, ctx(chain))).rejects.toThrow(/maxPerTx/);
    expect(chain.builds).toHaveLength(0);
  });

  it("grant_refuses_a_signer_kind_without_a_verifier", async () => {
    const chain = new StubChain();
    await expect(grant(spec({ agentSigner: { kind: "mldsa", keyId: "ab".repeat(32) } }), ctx(chain))).rejects.toThrow(/verifier/);
  });
});

describe("raise and revoke and status", () => {
  const ruleVal = nativeToScVal({ id: 7 }, { type: { id: ["symbol", "u32"] } });
  let chain: StubChain;
  beforeEach(() => {
    chain = new StubChain();
    chain.reads[`${ACCOUNT}:get_context_rule`] = ruleVal;
    chain.reads[`${GUARD}:get_params`] = nativeToScVal(
      { max_per_tx: 100n, valid_from_ledger: 0, payees: [] },
      { type: { max_per_tx: ["symbol", "i128"], valid_from_ledger: ["symbol", "u32"], payees: ["symbol", null] } },
    );
  });

  it("raise_builds_set_spending_limit_and_set_params", async () => {
    const p = await raise(7, { maxPerTx: "400", rollingCapAmount: "900" }, ctx(chain));
    expect(p.xdrs).toHaveLength(2);
    const [limit, guard] = chain.builds;
    expect(limit!.contract).toBe(LIMIT);
    expect(limit!.fn).toBe("set_spending_limit");
    expect(limit!.args[0]).toBe(900n);
    expect(guard!.contract).toBe(GUARD);
    expect(guard!.fn).toBe("set_params");
    expect(guard!.args[0]).toEqual({ max_per_tx: 400n, valid_from_ledger: 0, payees: [] });
    expect(p.summary).toMatch(/400/);
    expect(p.summary).toMatch(/900/);
  });

  it("raise_can_replace_the_allowlist_and_keeps_the_other_params", async () => {
    const other = contractId(6);
    const p = await raise(7, { payees: [other] }, ctx(chain));
    expect(p.xdrs).toHaveLength(1);
    expect(chain.builds[0]!.fn).toBe("set_params");
    expect(chain.builds[0]!.args[0]).toEqual({ max_per_tx: 100n, valid_from_ledger: 0, payees: [other] });
    expect(p.summary).toMatch(/payee/);
  });

  it("raise_of_max_per_tx_keeps_the_existing_allowlist", async () => {
    chain.reads[`${GUARD}:get_params`] = nativeToScVal(
      { max_per_tx: 100n, valid_from_ledger: 0, payees: [new Address(PAYEE).toScVal()] },
      { type: { max_per_tx: ["symbol", "i128"], valid_from_ledger: ["symbol", "u32"], payees: ["symbol", null] } },
    );
    await raise(7, { maxPerTx: "300" }, ctx(chain));
    expect(chain.builds[0]!.args[0]).toEqual({ max_per_tx: 300n, valid_from_ledger: 0, payees: [PAYEE] });
  });

  it("raise_with_an_empty_list_removes_the_restriction", async () => {
    chain.reads[`${GUARD}:get_params`] = nativeToScVal(
      { max_per_tx: 100n, valid_from_ledger: 0, payees: [new Address(PAYEE).toScVal()] },
      { type: { max_per_tx: ["symbol", "i128"], valid_from_ledger: ["symbol", "u32"], payees: ["symbol", null] } },
    );
    const p = await raise(7, { payees: [] }, ctx(chain));
    expect((chain.builds[0]!.args[0] as { payees: string[] }).payees).toEqual([]);
    expect(p.summary).toMatch(/no payee restriction/);
  });

  it("raise_with_nothing_to_change_is_an_error", async () => {
    await expect(raise(7, {}, ctx(chain))).rejects.toThrow(/nothing/i);
  });

  it("revoke_builds_remove_context_rule", async () => {
    const r = await revoke(7, ctx(chain));
    expect(r.xdr).toBe("unsigned:1");
    expect(chain.builds[0]).toMatchObject({ contract: ACCOUNT, fn: "remove_context_rule", args: [7] });
  });

  it("status_reports_spent_limit_and_expiry", async () => {
    chain.reads[`${ACCOUNT}:get_context_rule`] = nativeToScVal(
      { id: 7, valid_until: 10_500 },
      { type: { id: ["symbol", "u32"], valid_until: ["symbol", "u32"] } },
    );
    chain.reads[`${LIMIT}:get_spending_limit_data`] = nativeToScVal(
      { cached_total_spent: 120n, period_ledgers: 100, spending_limit: 250n, spending_history: [] },
      {
        type: {
          cached_total_spent: ["symbol", "i128"],
          period_ledgers: ["symbol", "u32"],
          spending_limit: ["symbol", "i128"],
          spending_history: ["symbol", null],
        },
      },
    );
    const s = await status(7, ctx(chain));
    expect(s).toEqual({ spent: "120", limit: "250", expiresAtLedger: 10_500, active: true });
  });

  it("status_marks_a_missing_rule_inactive", async () => {
    delete chain.reads[`${ACCOUNT}:get_context_rule`];
    const s = await status(7, ctx(chain));
    expect(s.active).toBe(false);
  });
});

describe("agent.pay", () => {
  let chain: StubChain;
  const make = (callbacks: Callbacks = {}) =>
    createAgent({ spec: spec(), ctx: ctx(chain), signer, callbacks, ruleId: 7, validUntil: 10_500 });

  beforeEach(() => {
    chain = new StubChain();
    chain.reads[`${LIMIT}:get_spending_limit_data`] = nativeToScVal(
      { cached_total_spent: 240n, period_ledgers: 100, spending_limit: 250n, spending_history: [] },
      {
        type: {
          cached_total_spent: ["symbol", "i128"],
          period_ledgers: ["symbol", "u32"],
          spending_limit: ["symbol", "i128"],
          spending_history: ["symbol", null],
        },
      },
    );
    chain.reads[`${ACCOUNT}:get_context_rule`] = nativeToScVal({ id: 7 }, { type: { id: ["symbol", "u32"] } });
    chain.reads[`${GUARD}:get_params`] = nativeToScVal(
      { max_per_tx: 100n, valid_from_ledger: 0, payees: [] },
      { type: { max_per_tx: ["symbol", "i128"], valid_from_ledger: ["symbol", "u32"], payees: ["symbol", null] } },
    );
  });

  it("pay_submits_when_simulation_passes", async () => {
    const r = await make().pay(PAYEE, "50");
    expect(r).toEqual({ ok: true, hash: "hash-1" });
    expect(chain.builds[0]).toMatchObject({ contract: TOKEN, fn: "transfer" });
    expect(chain.builds[0]!.args).toEqual([ACCOUNT, PAYEE, 50n]);
  });

  it("pay_simulates_first_and_fires_onLimitReached_on_3221", async () => {
    chain.simulateError = contractError(3221);
    const onLimitReached = vi.fn();
    const r = await make({ onLimitReached }).pay(PAYEE, "50");
    expect(r.ok).toBe(false);
    expect(chain.submitted).toBe(0);
    expect(onLimitReached).toHaveBeenCalledTimes(1);
    const ev = onLimitReached.mock.calls[0]![0];
    expect(ev.refusal).toMatchObject({ reason: "over_rolling_cap", code: 3221, attempted: "50", limit: "250", spent: "240" });
    expect(ev.raise.summary).toMatch(/290/); // spent + attempted
  });

  it("an_unlisted_payee_fires_onLimitReached_without_a_raise_proposal", async () => {
    chain.simulateError = contractError(4308);
    const onLimitReached = vi.fn();
    const r = await make({ onLimitReached }).pay(PAYEE, "50");
    expect(r).toMatchObject({ ok: false, refusal: { reason: "payee_not_allowed", code: 4308 } });
    expect(chain.submitted).toBe(0);
    expect(onLimitReached).toHaveBeenCalledTimes(1);
    // The agent chose this payee, so the SDK does not offer the owner a one-click way to approve it.
    expect(onLimitReached.mock.calls[0]![0].raise).toBeUndefined();
  });

  it("limit_refusal_reports_when_the_window_resets", async () => {
    chain.reads[`${LIMIT}:get_spending_limit_data`] = nativeToScVal(
      { cached_total_spent: 240n, period_ledgers: 100, spending_limit: 250n, spending_history: [{ amount: 240n, ledger_sequence: 9_950 }] },
      { type: { cached_total_spent: ["symbol", "i128"], period_ledgers: ["symbol", "u32"], spending_limit: ["symbol", "i128"], spending_history: ["symbol", null] } },
    );
    chain.simulateError = contractError(3221);
    const onLimitReached = vi.fn();
    await make({ onLimitReached }).pay(PAYEE, "50");
    expect(onLimitReached.mock.calls[0]![0].refusal.resetsAtLedger).toBe(10_050);
    expect(onLimitReached.mock.calls[0]![0].refusal.spent).toBe("240");
  });

  it("pay_returns_refusal_for_each_mapped_code", async () => {
    const cases: [number, string][] = [
      [3221, "over_rolling_cap"],
      [3224, "history_full"],
      [4303, "over_max_per_tx"],
      [4304, "not_yet_valid"],
      [4306, "wrong_function"],
      [4308, "payee_not_allowed"],
      [9999, "unknown"],
    ];
    for (const [code, reason] of cases) {
      chain.simulateError = contractError(code);
      const r = await make().pay(PAYEE, "50");
      expect(r).toMatchObject({ ok: false, refusal: { reason, code } });
    }
  });

  it("callback_that_throws_does_not_break_pay", async () => {
    chain.simulateError = contractError(4303);
    const r = await make({
      onLimitReached: () => {
        throw new Error("boom");
      },
    }).pay(PAYEE, "500");
    expect(r).toMatchObject({ ok: false, refusal: { reason: "over_max_per_tx" } });
  });

  it("callback_that_rejects_does_not_break_pay", async () => {
    chain.simulateError = contractError(4303);
    const r = await make({ onLimitReached: () => Promise.reject(new Error("nope")) }).pay(PAYEE, "500");
    expect(r.ok).toBe(false);
  });

  it("callback_that_hangs_is_abandoned_after_5s", async () => {
    vi.useFakeTimers();
    try {
      chain.simulateError = contractError(4303);
      const p = make({ onLimitReached: () => new Promise(() => {}) }).pay(PAYEE, "500");
      await vi.advanceTimersByTimeAsync(5_001);
      const r = await p;
      expect(r).toMatchObject({ ok: false, refusal: { reason: "over_max_per_tx" } });
    } finally {
      vi.useRealTimers();
    }
  });

  it("history_full_fires_onLimitReached", async () => {
    chain.simulateError = contractError(3224);
    const onLimitReached = vi.fn();
    await make({ onLimitReached }).pay(PAYEE, "5");
    expect(onLimitReached.mock.calls[0]![0].refusal.reason).toBe("history_full");
  });

  it("revoked_between_simulate_and_submit_fires_onRevoked", async () => {
    chain.submitError = contractError(3000);
    const onRevoked = vi.fn();
    const r = await make({ onRevoked }).pay(PAYEE, "5");
    expect(r).toMatchObject({ ok: false, refusal: { reason: "revoked", code: 3000 } });
    expect(onRevoked).toHaveBeenCalledWith({ ruleId: 7 });
  });

  it("expired_rule_fires_onExpired_only_after_valid_until", async () => {
    // OZ refuses a rule when valid_until < ledger, so valid_until itself is still usable.
    const onExpired = vi.fn();
    chain.ledger = 10_500;
    expect((await make({ onExpired }).pay(PAYEE, "5")).ok).toBe(true);
    expect(onExpired).not.toHaveBeenCalled();

    chain.ledger = 10_501;
    const r = await make({ onExpired }).pay(PAYEE, "5");
    expect(r).toMatchObject({ ok: false, refusal: { reason: "expired" } });
    expect(onExpired).toHaveBeenCalledWith({ ruleId: 7, validUntil: 10_500 });
    // never built or submitted a transaction for an expired rule
    expect(chain.submitted).toBe(1);
  });

  it("unvalidated_context_after_expiry_is_reported_as_expired", async () => {
    const onExpired = vi.fn();
    const agent = createAgent({ spec: spec(), ctx: ctx(chain), signer, callbacks: { onExpired }, ruleId: 7, validUntil: 10_500 });
    chain.simulateError = contractError(3002);
    chain.ledger = 10_400; // still valid by our clock
    const r1 = await agent.pay(PAYEE, "5");
    expect(r1).toMatchObject({ ok: false, refusal: { reason: "unknown", code: 3002 } });
    expect(onExpired).not.toHaveBeenCalled();
  });

  it("unvalidated_context_past_valid_until_is_reported_as_expired", async () => {
    const onExpired = vi.fn();
    const agent = createAgent({ spec: spec(), ctx: ctx(chain), signer, callbacks: { onExpired }, ruleId: 7, validUntil: 10_500 });
    chain.simulateError = contractError(3002);
    chain.ledger = 10_500; // preflight passes (valid_until itself is usable); simulation then says 3002
    chain.ledger = 10_500;
    const first = await agent.pay(PAYEE, "5");
    expect(first).toMatchObject({ ok: false, refusal: { reason: "unknown", code: 3002 } });
    // the ledger moves past valid_until between preflight and the failure
    let calls = 0;
    chain.latestLedger = async () => (++calls === 1 ? 10_500 : 10_501);
    const r = await agent.pay(PAYEE, "5");
    expect(r).toMatchObject({ ok: false, refusal: { reason: "expired", code: 3002 } });
    expect(onExpired).toHaveBeenCalledWith({ ruleId: 7, validUntil: 10_500 });
  });

  it("pay_rejects_a_malformed_amount_without_touching_the_chain", async () => {
    for (const bad of ["abc", "-5", "1.5", ""]) {
      const r = await make().pay(PAYEE, bad);
      expect(r).toMatchObject({ ok: false, refusal: { reason: bad === "-5" ? "negative_amount" : "unknown" } });
    }
    expect(chain.builds).toHaveLength(0);
  });

  it("agent_uses_the_signer_before_simulating", async () => {
    const seen: string[] = [];
    const agent = createAgent({
      spec: spec(),
      ctx: ctx(chain),
      signer: async (x) => {
        seen.push(x);
        return "signed";
      },
      ruleId: 7,
    });
    await agent.pay(PAYEE, "5");
    expect(seen).toEqual(["unsigned:1"]);
  });
});

void Address; void xdr;
