import { StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import type { Chain } from "@stellar-warden/allowance";
import { runAllow } from "../allow.js";

const id = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ENV = {
  WARDEN_GUARD: id(3),
  WARDEN_SPENDING_LIMIT: id(4),
  WARDEN_ED25519_VERIFIER: id(5),
  WARDEN_FEE_ADDRESS: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 8)),
};
const FLAGS = ["--account", id(1), "--token", id(2), "--agent-key", "ab".repeat(32)];

function stub() {
  const builds: { contract: string; fn: string; args: unknown[] }[] = [];
  const chain: Chain = {
    latestLedger: async () => 10_000,
    buildUnsigned: async (_s: string, contract: string, fn: string, args: xdr.ScVal[]) => {
      builds.push({ contract, fn, args: args.map((a) => scValToNative(a)) });
      return `UNSIGNED-${fn}`;
    },
    read: async () => {
      throw new Error("no rule");
    },
    simulate: async () => ({}),
    submit: async () => ({ hash: "h" }),
  };
  return { chain, builds };
}

async function run(args: string[], env: Record<string, string | undefined> = ENV) {
  const { chain, builds } = stub();
  const lines: string[] = [];
  const errs: string[] = [];
  const code = await runAllow(args, env, chain, (l) => lines.push(l), (l) => errs.push(l));
  return { code, out: lines.join("\n"), err: errs.join("\n"), builds };
}

describe("warden allow", () => {
  it("cli_grant_requires_duration_and_max", async () => {
    const noDuration = await run(["grant", ...FLAGS, "--max-per-tx", "100"]);
    expect(noDuration.code).toBe(1);
    expect(noDuration.err).toMatch(/--duration/);
    const noMax = await run(["grant", ...FLAGS, "--duration", "7d"]);
    expect(noMax.code).toBe(1);
    expect(noMax.err).toMatch(/--max-per-tx/);
    expect(noMax.builds).toHaveLength(0);
  });

  it("cli_grant_prints_explanation_and_xdr", async () => {
    const r = await run(["grant", ...FLAGS, "--max-per-tx", "100", "--duration", "7d", "--daily-cap", "250"]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/at most 100 per transaction/);
    expect(r.out).toMatch(/120960 ledgers/);
    expect(r.out).toMatch(/at most 250 in total per 17280 ledgers/);
    expect(r.out).toContain("UNSIGNED-add_context_rule");
    expect(r.builds[0]!.fn).toBe("add_context_rule");
  });

  it("cli_grant_with_payees_explains_and_encodes_them", async () => {
    const payees = `${id(6)},${id(7)}`;
    const r = await run(["grant", ...FLAGS, "--max-per-tx", "100", "--duration", "7d", "--payees", payees]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/may only pay/);
    const policies = r.builds[0]!.args[4] as Record<string, { payees: string[] }>;
    expect(policies[ENV.WARDEN_GUARD]!.payees).toEqual([id(6), id(7)]);
  });

  it("cli_grant_rejects_a_malformed_payee_before_building_anything", async () => {
    const r = await run(["grant", ...FLAGS, "--max-per-tx", "100", "--duration", "7d", "--payees", "nope"]);
    expect(r.code).toBe(1);
    expect(r.builds).toHaveLength(0);
  });

  it("cli_refuses_submit_because_it_never_signs_for_the_owner", async () => {
    const r = await run(["grant", ...FLAGS, "--max-per-tx", "100", "--duration", "7d", "--submit"]);
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/owner/i);
  });

  it("cli_revoke_prints_unsigned_xdr", async () => {
    const r = await run(["revoke", "--account", id(1), "--rule", "7"]);
    expect(r.code).toBe(0);
    expect(r.out).toContain("UNSIGNED-remove_context_rule");
  });

  it("cli_reports_missing_deployment_addresses", async () => {
    const r = await run(["grant", ...FLAGS, "--max-per-tx", "100", "--duration", "7d"], {});
    expect(r.code).toBe(1);
    expect(r.err).toMatch(/WARDEN_GUARD/);
  });

  it("cli_rejects_a_bad_duration_and_unknown_subcommand", async () => {
    expect((await run(["grant", ...FLAGS, "--max-per-tx", "100", "--duration", "soon"])).code).toBe(1);
    expect((await run(["frobnicate"])).code).toBe(1);
  });
});
