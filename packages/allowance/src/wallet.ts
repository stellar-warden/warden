/**
 * Allowance from a classic wallet, over the `wallet-allowance` contract. The owner signs one ordinary
 * transaction to grant or revoke (any Stellar wallet can), and the agent signs its own to pay. Browser-safe.
 */
import { Address, Contract, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";

export interface WalletRules {
  /** G-address of the agent; only its signature lets a payment run. */
  agent: string;
  /** Token base units (stroops for XLM). */
  perPayment: bigint;
  perPeriod: bigint;
  periodLedgers: number;
  /** Last ledger on which a payment is allowed. */
  expires: number;
  /** Who may be paid. Empty means anyone. */
  payees: string[];
}

export interface WalletCtx {
  server: Pick<rpc.Server, "getAccount" | "prepareTransaction" | "simulateTransaction">;
  networkPassphrase: string;
  /** Deployed `wallet-allowance` contract. */
  contract: string;
  /** Token contract the allowance is for. */
  token: string;
}

export const WALLET_ERRORS: Record<number, string> = {
  101: "no allowance",
  102: "expired",
  103: "amount must be positive",
  104: "over the per-payment limit",
  105: "over the limit for this period",
  106: "payee not allowed",
  107: "rules rejected",
  108: "too many payments in one period",
  109: "not the agent",
  110: "over the total allowance",
};

/** The contract's own refusal code in a simulation error, or undefined for any other failure. */
export function walletRefusal(error: unknown): { code: number; reason: string } | undefined {
  const code = Number(/Error\(Contract, #(\d+)\)/.exec(String(error))?.[1]);
  const reason = WALLET_ERRORS[code];
  return reason ? { code, reason } : undefined;
}

/** `Rules` as the contract reads it: a struct is a map with its field names in sorted order. */
export function rulesScVal(r: WalletRules): xdr.ScVal {
  const entry = (k: string, val: xdr.ScVal) => new xdr.ScMapEntry({ key: xdr.ScVal.scvSymbol(k), val });
  const i128 = (v: bigint) => nativeToScVal(v, { type: "i128" });
  const u32 = (v: number) => nativeToScVal(v, { type: "u32" });
  return xdr.ScVal.scvMap([
    entry("agent", new Address(r.agent).toScVal()),
    entry("expires", u32(r.expires)),
    entry("payees", xdr.ScVal.scvVec(r.payees.map((p) => new Address(p).toScVal()))),
    entry("per_payment", i128(r.perPayment)),
    entry("per_period", i128(r.perPeriod)),
    entry("period_ledgers", u32(r.periodLedgers)),
  ]);
}

const address = (a: string) => new Address(a).toScVal();

async function call(ctx: WalletCtx, source: string, fn: string, args: xdr.ScVal[]) {
  return new TransactionBuilder(await ctx.server.getAccount(source), { fee: "10000", networkPassphrase: ctx.networkPassphrase })
    .addOperation(new Contract(ctx.contract).call(fn, ...args))
    .setTimeout(300)
    .build();
}

/** Unsigned XDR for the owner's wallet: store the rules and approve `total` on the token. */
export async function walletGrantTx(ctx: WalletCtx, owner: string, total: bigint, rules: WalletRules): Promise<string> {
  const tx = await call(ctx, owner, "grant", [address(owner), address(ctx.token), nativeToScVal(total, { type: "i128" }), rulesScVal(rules)]);
  return (await ctx.server.prepareTransaction(tx)).toXDR();
}

/** Unsigned XDR for the owner's wallet: forget the rules and set the token approval to zero. */
export async function walletRevokeTx(ctx: WalletCtx, owner: string): Promise<string> {
  const tx = await call(ctx, owner, "revoke", [address(owner), address(ctx.token)]);
  return (await ctx.server.prepareTransaction(tx)).toXDR();
}

/** Unsigned XDR for the agent. Throws the simulation error when a rule refuses; see `walletRefusal`. */
export async function walletPayTx(ctx: WalletCtx, owner: string, agent: string, to: string, amount: bigint): Promise<string> {
  const tx = await call(ctx, agent, "pay", [address(owner), address(ctx.token), address(agent), address(to), nativeToScVal(amount, { type: "i128" })]);
  return (await ctx.server.prepareTransaction(tx)).toXDR();
}

/** Amount paid inside the current period. */
export async function walletSpent(ctx: WalletCtx, owner: string): Promise<bigint> {
  const sim = await ctx.server.simulateTransaction(await call(ctx, owner, "spent", [address(owner), address(ctx.token)]));
  if (rpc.Api.isSimulationError(sim)) throw new Error(sim.error);
  if (!sim.result) throw new Error("spent returned nothing");
  return scValToNative(sim.result.retval) as bigint;
}
