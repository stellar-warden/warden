import { scValToNative } from "@stellar/stellar-sdk";
import type { AllowanceSpec } from "@stellar-warden/core";
import type { AgentSigner, Ctx } from "./chain.js";
import { addr, i128, u32 } from "./encode.js";
import { parseContractCode, mapContractError, type Refusal } from "./errors.js";
import { raise, type RaiseProposal } from "./grant.js";

const CALLBACK_TIMEOUT_MS = 5_000;

export interface Callbacks {
  onLimitReached?(e: { refusal: Refusal; raise?: RaiseProposal }): void | Promise<void>;
  onSoftLimit?(e: { percent: number; spent: string; limit: string }): void | Promise<void>;
  onRevoked?(e: { ruleId: number }): void | Promise<void>;
  onExpired?(e: { ruleId: number; validUntil: number }): void | Promise<void>;
}

export type PayResult = { ok: true; hash: string } | { ok: false; refusal: Refusal };

export interface AgentOptions {
  spec: AllowanceSpec;
  ctx: Ctx;
  signer: AgentSigner;
  callbacks?: Callbacks;
  /** The allowance's context rule id, from the grant. */
  ruleId: number;
  /** The rule's `valid_until` ledger, when known. Lets the agent report expiry instead of a generic failure. */
  validUntil?: number;
}

/** Run a developer callback without letting it throw, reject or hang the payment. */
export async function safeCall<E>(fn: ((e: E) => void | Promise<void>) | undefined, event: E): Promise<void> {
  if (!fn) return;
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    await Promise.race([
      Promise.resolve().then(() => fn(event)),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, CALLBACK_TIMEOUT_MS);
      }),
    ]);
  } catch {
    // a failing callback never changes the payment result
  } finally {
    if (timer) clearTimeout(timer);
  }
}

const LIMIT_REASONS = new Set(["over_max_per_tx", "over_rolling_cap", "history_full", "below_floor"]);

/**
 * An agent's payment surface. `pay` builds the transfer, has the agent sign, then simulates BEFORE
 * submitting so a refusal comes back as a typed result (and a callback) instead of a failed transaction.
 * The caps themselves are enforced on-chain; nothing here can widen them.
 */
export function createAgent(opts: AgentOptions): { pay(to: string, amount: string): Promise<PayResult> } {
  const { spec, ctx, signer, callbacks = {}, ruleId, validUntil } = opts;

  async function window(): Promise<{ spent?: string; limit?: string; resetsAtLedger?: number }> {
    try {
      const d = scValToNative(await ctx.chain.read(ctx.spendingLimit, "get_spending_limit_data", [u32(ruleId), addr(ctx.account)])) as {
        cached_total_spent: bigint;
        spending_limit: bigint;
        period_ledgers: number;
        spending_history: { ledger_sequence: number | bigint }[];
      };
      const first = d.spending_history?.[0];
      return {
        spent: d.cached_total_spent.toString(),
        limit: d.spending_limit.toString(),
        resetsAtLedger: first ? Number(first.ledger_sequence) + Number(d.period_ledgers) : undefined,
      };
    } catch {
      return {};
    }
  }

  async function refuse(err: unknown, attempted: string): Promise<PayResult> {
    const text = err instanceof Error ? err.message : String(err);
    const code = parseContractCode(text);
    let refusal: Refusal = code === undefined ? { reason: "unknown" } : { reason: mapContractError(code), code };

    // OZ answers 3002 for both "no rule covers this" and "rule expired": use the ledger clock to tell.
    if (code === 3002 && validUntil !== undefined && (await ctx.chain.latestLedger()) > validUntil) {
      refusal = { reason: "expired", code };
    }
    refusal.attempted = attempted;

    if (refusal.reason === "revoked") {
      await safeCall(callbacks.onRevoked, { ruleId });
    } else if (refusal.reason === "expired" && validUntil !== undefined) {
      await safeCall(callbacks.onExpired, { ruleId, validUntil });
    } else if (LIMIT_REASONS.has(refusal.reason)) {
      let proposal: RaiseProposal | undefined;
      if (refusal.reason === "over_max_per_tx") {
        refusal.limit = spec.maxPerTx;
        proposal = await raise(ruleId, { maxPerTx: attempted }, ctx).catch(() => undefined);
      } else if (refusal.reason === "over_rolling_cap" || refusal.reason === "history_full") {
        const w = await window();
        refusal.limit = w.limit ?? spec.rollingCap?.amount;
        refusal.spent = w.spent;
        refusal.resetsAtLedger = w.resetsAtLedger;
        if (w.spent !== undefined) {
          const needed = (BigInt(w.spent) + BigInt(attempted)).toString();
          proposal = await raise(ruleId, { rollingCapAmount: needed }, ctx).catch(() => undefined);
        }
      } else if (refusal.reason === "below_floor") {
        refusal.limit = spec.balanceFloor;
      }
      await safeCall(callbacks.onLimitReached, { refusal, raise: proposal });
    }
    return { ok: false, refusal };
  }

  return {
    async pay(to, amount) {
      if (!/^-?\d+$/.test(amount)) {
        return { ok: false, refusal: { reason: "unknown", attempted: amount } };
      }
      if (BigInt(amount) < 0n) {
        return { ok: false, refusal: { reason: "negative_amount", attempted: amount } };
      }
      // OZ refuses a rule only when valid_until < ledger, so valid_until itself is still usable.
      if (validUntil !== undefined && (await ctx.chain.latestLedger()) > validUntil) {
        await safeCall(callbacks.onExpired, { ruleId, validUntil });
        return { ok: false, refusal: { reason: "expired", attempted: amount } };
      }
      try {
        const unsigned = await ctx.chain.buildUnsigned(ctx.source, spec.token, "transfer", [addr(ctx.account), addr(to), i128(amount)]);
        const signed = await signer(unsigned);
        const sim = await ctx.chain.simulate(signed);
        if (sim.error) return await refuse(new Error(sim.error), amount);
        const sent = await ctx.chain.submit(signed);
        return { ok: true, hash: sent.hash };
      } catch (err) {
        return await refuse(err, amount);
      }
    },
  };
}
