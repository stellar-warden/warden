/**
 * An in-memory stand-in for the chain, used by the OFFLINE demo and its test.
 *
 * It applies the reference evaluator (`evalAllowance`), which the Rust differential test checks against
 * the real contracts. It is NOT the chain: the testnet run is the on-chain proof. Error texts mimic the
 * host's `Error(Contract, #N)` so the SDK's real error mapping is what the demo exercises.
 */
import { Address, nativeToScVal, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema, type AllowanceSpec } from "@stellar-warden/core";
import { evalAllowance, recordSpend, type AllowanceAttempt, type AllowanceReason, type AllowanceState } from "@stellar-warden/synthesizer";
import type { Chain } from "@stellar-warden/allowance";

const CODE: Record<AllowanceReason, number> = {
  over_max_per_tx: 4303,
  over_rolling_cap: 3221,
  not_yet_valid: 4304,
  payee_not_allowed: 4308,
  expired: 3002,
  wrong_function: 3223,
  wrong_signer: 3016,
  revoked: 3000,
  negative_amount: 3226,
};

interface Tx {
  contract: string;
  fn: string;
  args: unknown[];
}

interface Rule {
  id: number;
  spec: AllowanceSpec;
  state: AllowanceState;
  validUntil: number;
}

export class SimChain implements Chain {
  ledger = 1_000_000;
  private nextRule = 1;
  private nextTx = 1;
  private hashes = 1;
  private txs = new Map<string, Tx>();
  rules = new Map<number, Rule>();

  constructor(
    private readonly addrs: { account: string; token: string; guard: string; spendingLimit: string; agentKey: string },
  ) {}

  advance(ledgers: number) {
    this.ledger += ledgers;
  }

  async latestLedger() {
    return this.ledger;
  }

  async buildUnsigned(_source: string, contract: string, fn: string, args: xdr.ScVal[]) {
    const id = `tx${this.nextTx++}`;
    this.txs.set(id, { contract, fn, args: args.map((a) => scValToNative(a)) });
    return id;
  }

  async read(contract: string, fn: string, args: xdr.ScVal[]) {
    const ruleId = Number(scValToNative(args[0] as xdr.ScVal));
    const rule = this.rules.get(ruleId);
    if (!rule) throw new Error("Error(Contract, #3000)");
    if (fn === "get_context_rule") return nativeToScVal({ id: ruleId, valid_until: rule.validUntil }, { type: { id: ["symbol", "u32"], valid_until: ["symbol", "u32"] } });
    if (fn === "get_params") {
      return nativeToScVal(
        {
          max_per_tx: BigInt(rule.spec.maxPerTx),
          valid_from_ledger: rule.spec.startLedger ?? 0,
          payees: (rule.spec.payees ?? []).map((p) => new Address(p).toScVal()),
        },
        { type: { max_per_tx: ["symbol", "i128"], valid_from_ledger: ["symbol", "u32"], payees: ["symbol", null] } },
      );
    }
    if (fn === "get_spending_limit_data" && rule.spec.rollingCap) {
      const period = rule.spec.rollingCap.periodLedgers;
      const live = rule.state.spent.filter((e) => e.ledger > Math.max(0, this.ledger - period));
      return nativeToScVal(
        {
          cached_total_spent: live.reduce((a, e) => a + BigInt(e.amount), 0n),
          period_ledgers: period,
          spending_limit: BigInt(rule.spec.rollingCap.amount),
          spending_history: live.map((e) => ({ amount: BigInt(e.amount), ledger_sequence: e.ledger })),
        },
        {
          type: {
            cached_total_spent: ["symbol", "i128"],
            period_ledgers: ["symbol", "u32"],
            spending_limit: ["symbol", "i128"],
            spending_history: ["symbol", null],
          },
        },
      );
    }
    throw new Error(`${contract}:${fn} not available in the offline demo`);
  }

  /** Evaluate a signed transaction the way the account + policies would. Returns an error text, or undefined. */
  private judge(signedXdr: string): string | undefined {
    const [id, who] = signedXdr.split(":");
    const tx = this.txs.get(id ?? "");
    if (!tx) return "unknown transaction";
    // The agent's key only authorises calls covered by its rule; anything else finds no rule.
    if (tx.contract !== this.addrs.token) return "Error(Contract, #3002)";
    const rule = [...this.rules.values()][0] ?? this.revokedGhost;
    if (!rule) return "Error(Contract, #3000)";
    const amount = tx.fn === "transfer" ? String(tx.args[2]) : "0";
    const attempt: AllowanceAttempt = {
      ledger: this.ledger,
      fn: tx.fn,
      amount,
      ...(tx.fn === "transfer" ? { to: String(tx.args[1]) } : {}),
      signer: who === "agent" ? this.addrs.agentKey : "unknown",
    };
    const verdict = evalAllowance(rule.spec, attempt, rule.state);
    return verdict.ok ? undefined : `HostError: Error(Contract, #${CODE[verdict.reason]})`;
  }

  /** The last rule, kept after revocation so the evaluator can answer `revoked`. */
  private revokedGhost: Rule | undefined;

  async simulate(signedXdr: string) {
    const error = this.judge(signedXdr);
    return error ? { error } : {};
  }

  async submit(signedXdr: string) {
    const error = this.judge(signedXdr);
    if (error) throw new Error(error);
    const tx = this.txs.get(signedXdr.split(":")[0] ?? "")!;
    const rule = [...this.rules.values()][0]!;
    const amount = BigInt(String(tx.args[2]));
    rule.state = recordSpend(rule.state, { ledger: this.ledger, fn: "transfer", amount: amount.toString(), signer: this.addrs.agentKey });
    this.ledger += 1;
    return { hash: `sim-${this.hashes++}` };
  }

  /** Apply a transaction the OWNER signed. In the demo this stands in for the owner's wallet. */
  ownerSigns(txId: string): void {
    const tx = this.txs.get(txId);
    if (!tx) throw new Error(`unknown transaction ${txId}`);
    if (tx.fn === "add_context_rule") {
      const [, , validUntil, signers, policies] = tx.args as [unknown, string, number, unknown[][], Record<string, Record<string, unknown>>];
      const guard = policies[this.addrs.guard]!;
      const limit = policies[this.addrs.spendingLimit];
      const keyBytes = signers[0]![2] as Uint8Array;
      const spec = AllowanceSpecSchema.parse({
        account: this.addrs.account,
        agentSigner: { kind: "ed25519", keyId: Buffer.from(keyBytes).toString("hex") },
        token: this.addrs.token,
        maxPerTx: String(guard.max_per_tx),
        durationLedgers: validUntil - this.ledger,
        startLedger: Number(guard.valid_from_ledger),
        ...(Array.isArray(guard.payees) && guard.payees.length > 0 ? { payees: guard.payees as string[] } : {}),
        ...(limit ? { rollingCap: { amount: String(limit.spending_limit), periodLedgers: Number(limit.period_ledgers) } } : {}),
      });
      const id = this.nextRule++;
      this.rules.set(id, { id, spec, validUntil, state: { spent: [], revoked: false, grantLedger: this.ledger } });
    } else if (tx.fn === "set_spending_limit") {
      const rule = [...this.rules.values()][0]!;
      rule.spec = { ...rule.spec, rollingCap: { ...rule.spec.rollingCap!, amount: String(tx.args[0]) } };
    } else if (tx.fn === "set_params") {
      const rule = [...this.rules.values()][0]!;
      const p = tx.args[0] as { max_per_tx: bigint; payees?: string[] };
      const { payees: _old, ...rest } = rule.spec;
      rule.spec = { ...rest, maxPerTx: p.max_per_tx.toString(), ...(p.payees && p.payees.length > 0 ? { payees: p.payees } : {}) };
    } else if (tx.fn === "remove_context_rule") {
      const rule = this.rules.get(Number(tx.args[0]));
      if (!rule) throw new Error("Error(Contract, #3000)");
      rule.state = { ...rule.state, revoked: true };
      this.revokedGhost = rule;
      this.rules.delete(rule.id);
    } else {
      throw new Error(`${tx.fn} is not an owner transaction the demo knows`);
    }
  }
}
