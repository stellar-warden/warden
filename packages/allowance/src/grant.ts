import { scValToNative, type xdr } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema, explainAllowance, type AllowanceSpec } from "@stellar-warden/core";
import type { Ctx } from "./chain.js";
import { addr, addressMap, i128, struct, sym, u32 } from "./encode.js";
import { xdr as xdrNs } from "@stellar/stellar-sdk";

/** An unsigned change for the OWNER to sign. Nothing in this package signs for the owner. */
export interface RaiseProposal {
  /** One unsigned transaction per policy call. Soroban allows a single contract call per transaction. */
  xdrs: string[];
  summary: string;
}

export interface RaisePatch {
  maxPerTx?: string;
  balanceFloor?: string;
  /** New rolling cap amount. OZ `spending_limit` cannot change the period, only the amount. */
  rollingCapAmount?: string;
}

function parseSpec(input: unknown): AllowanceSpec {
  const r = AllowanceSpecSchema.safeParse(input);
  if (r.success) return r.data;
  const issues = r.error.issues.map((i) => `${i.path.join(".") || "spec"}: ${i.message}`).join("; ");
  throw new Error(`invalid allowance spec: ${issues}`);
}

function signerVal(spec: AllowanceSpec, ctx: Ctx): xdr.ScVal {
  const verifier = ctx.verifiers[spec.agentSigner.kind];
  if (!verifier) throw new Error(`no verifier contract configured for a ${spec.agentSigner.kind} agent signer`);
  if (!/^([0-9a-fA-F]{2})+$/.test(spec.agentSigner.keyId)) {
    throw new Error("agentSigner.keyId must be the signer's public key as hex");
  }
  return xdrNs.ScVal.scvVec([sym("External"), addr(verifier), xdrNs.ScVal.scvBytes(Buffer.from(spec.agentSigner.keyId, "hex"))]);
}

/**
 * Unsigned `add_context_rule` for the owner: one rule scoped to `CallContract(token)`, the agent as an
 * External signer, `valid_until` = now + duration, with the OZ spending limit (when a rolling cap is set)
 * and the allowance-guard attached.
 */
export async function grant(input: AllowanceSpec, ctx: Ctx): Promise<{ xdr: string; ruleName: string }> {
  const spec = parseSpec(input);
  const signer = signerVal(spec, ctx);
  const ledger = await ctx.chain.latestLedger();

  const policies: [string, xdr.ScVal][] = [
    [
      ctx.guard,
      struct({
        max_per_tx: i128(spec.maxPerTx),
        min_balance_after: i128(spec.balanceFloor ?? "0"),
        valid_from_ledger: u32(spec.startLedger ?? 0),
      }),
    ],
  ];
  if (spec.rollingCap) {
    policies.push([
      ctx.spendingLimit,
      struct({ period_ledgers: u32(spec.rollingCap.periodLedgers), spending_limit: i128(spec.rollingCap.amount) }),
    ]);
  }

  const ruleName = `allow-${ledger}`;
  const tx = await ctx.chain.buildUnsigned(ctx.source, ctx.account, "add_context_rule", [
    xdrNs.ScVal.scvVec([sym("CallContract"), addr(spec.token)]),
    xdrNs.ScVal.scvString(ruleName),
    u32(ledger + spec.durationLedgers),
    xdrNs.ScVal.scvVec([signer]),
    addressMap(policies),
  ]);
  return { xdr: tx, ruleName };
}

/** Unsigned policy changes that lift the limits. The owner signs; the agent can never widen its own limits. */
export async function raise(ruleId: number, patch: RaisePatch, ctx: Ctx): Promise<RaiseProposal> {
  if (patch.maxPerTx === undefined && patch.balanceFloor === undefined && patch.rollingCapAmount === undefined) {
    throw new Error("nothing to change: pass maxPerTx, balanceFloor or rollingCapAmount");
  }
  const rule = await ctx.chain.read(ctx.account, "get_context_rule", [u32(ruleId)]);
  const xdrs: string[] = [];
  const parts: string[] = [];

  if (patch.rollingCapAmount !== undefined) {
    xdrs.push(await ctx.chain.buildUnsigned(ctx.source, ctx.spendingLimit, "set_spending_limit", [i128(patch.rollingCapAmount), rule, addr(ctx.account)]));
    parts.push(`rolling cap to ${patch.rollingCapAmount}`);
  }
  if (patch.maxPerTx !== undefined || patch.balanceFloor !== undefined) {
    const cur = scValToNative(await ctx.chain.read(ctx.guard, "get_params", [u32(ruleId), addr(ctx.account)])) as {
      max_per_tx: bigint;
      min_balance_after: bigint;
      valid_from_ledger: number;
    };
    const next = {
      max_per_tx: patch.maxPerTx !== undefined ? BigInt(patch.maxPerTx) : cur.max_per_tx,
      min_balance_after: patch.balanceFloor !== undefined ? BigInt(patch.balanceFloor) : cur.min_balance_after,
      valid_from_ledger: cur.valid_from_ledger,
    };
    xdrs.push(
      await ctx.chain.buildUnsigned(ctx.source, ctx.guard, "set_params", [
        struct({
          max_per_tx: i128(next.max_per_tx),
          min_balance_after: i128(next.min_balance_after),
          valid_from_ledger: u32(next.valid_from_ledger),
        }),
        rule,
        addr(ctx.account),
      ]),
    );
    if (patch.maxPerTx !== undefined) parts.push(`max per transaction to ${patch.maxPerTx}`);
    if (patch.balanceFloor !== undefined) parts.push(`balance floor to ${patch.balanceFloor}`);
  }
  return { xdrs, summary: `Owner signs ${xdrs.length} change(s) on rule ${ruleId}: ${parts.join(", ")}.` };
}

/** Unsigned `remove_context_rule`. Removing the rule uninstalls both policies and ends the agent's access. */
export async function revoke(ruleId: number, ctx: Ctx): Promise<{ xdr: string }> {
  return { xdr: await ctx.chain.buildUnsigned(ctx.source, ctx.account, "remove_context_rule", [u32(ruleId)]) };
}

export interface AllowanceStatus {
  spent: string;
  limit: string;
  expiresAtLedger?: number;
  active: boolean;
}

export async function status(ruleId: number, ctx: Ctx): Promise<AllowanceStatus> {
  let rule: { valid_until?: number | null } | undefined;
  try {
    rule = scValToNative(await ctx.chain.read(ctx.account, "get_context_rule", [u32(ruleId)]));
  } catch {
    return { spent: "n/a", limit: "n/a", active: false };
  }
  const out: AllowanceStatus = { spent: "n/a", limit: "n/a", active: true };
  if (typeof rule?.valid_until === "number") out.expiresAtLedger = rule.valid_until;
  try {
    const d = scValToNative(await ctx.chain.read(ctx.spendingLimit, "get_spending_limit_data", [u32(ruleId), addr(ctx.account)])) as {
      cached_total_spent: bigint;
      spending_limit: bigint;
    };
    out.spent = d.cached_total_spent.toString();
    out.limit = d.spending_limit.toString();
  } catch {
    // no rolling cap installed on this rule
  }
  return out;
}

export { explainAllowance };
