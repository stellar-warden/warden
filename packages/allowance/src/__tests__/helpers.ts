import { StrKey, scValToNative, xdr } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema, type AllowanceSpec } from "@stellar-warden/core";
import type { Chain, Ctx } from "../chain.js";

export const contractId = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
export const ACCOUNT = contractId(1);
export const TOKEN = contractId(2);
export const GUARD = contractId(3);
export const LIMIT = contractId(4);
export const VERIFIER = contractId(5);
export const PAYEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
export const FEE = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 8));
export const AGENT_KEY = "ab".repeat(32);

export const spec = (over: Record<string, unknown> = {}): AllowanceSpec =>
  AllowanceSpecSchema.parse({
    account: ACCOUNT,
    agentSigner: { kind: "ed25519", keyId: AGENT_KEY },
    token: TOKEN,
    maxPerTx: "100",
    durationLedgers: 500,
    rollingCap: { amount: "250", periodLedgers: 100 },
    balanceFloor: "1000",
    ...over,
  });

export interface Call {
  contract: string;
  fn: string;
  args: unknown[];
  raw: xdr.ScVal[];
}

/** A scriptable chain: records builds, answers reads, and lets a test choose how simulate/submit fail. */
export class StubChain implements Chain {
  ledger = 10_000;
  builds: Call[] = [];
  simulateError: string | undefined;
  submitError: string | undefined;
  submitted = 0;
  reads: Record<string, xdr.ScVal> = {};

  async latestLedger() {
    return this.ledger;
  }
  async buildUnsigned(_source: string, contract: string, fn: string, args: xdr.ScVal[]) {
    this.builds.push({ contract, fn, args: args.map((a) => scValToNative(a)), raw: args });
    return `unsigned:${this.builds.length}`;
  }
  async read(contract: string, fn: string) {
    const v = this.reads[`${contract}:${fn}`];
    if (!v) throw new Error(`no stubbed read for ${contract}:${fn}`);
    return v;
  }
  async simulate(_signedXdr: string) {
    return this.simulateError ? { error: this.simulateError } : {};
  }
  async submit(_signedXdr: string) {
    if (this.submitError) throw new Error(this.submitError);
    this.submitted += 1;
    return { hash: `hash-${this.submitted}` };
  }
}

export const ctx = (chain: StubChain): Ctx => ({
  chain,
  account: ACCOUNT,
  source: FEE,
  guard: GUARD,
  spendingLimit: LIMIT,
  verifiers: { ed25519: VERIFIER },
});

export const contractError = (code: number) =>
  `HostError: Error(Contract, #${code})\n\nEvent log (newest first):\n   0: [Diagnostic Event] contract:${ACCOUNT}`;
