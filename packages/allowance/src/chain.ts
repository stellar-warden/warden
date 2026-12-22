import { Account, Contract, TransactionBuilder, xdr } from "@stellar/stellar-sdk";
import { getLatestLedger, simulateTransaction } from "@stellar-warden/recorder";
import { buildUnsignedContractCall, submitTx } from "@stellar-warden/sdk";

/**
 * Everything the package needs from the network. A stub implements this in tests and in the
 * offline demo; `rpcChain` implements it over Soroban RPC.
 */
export interface Chain {
  latestLedger(): Promise<number>;
  /** Unsigned, simulation-assembled transaction for one contract call. Throws with the simulation error text. */
  buildUnsigned(
    source: string,
    contract: string,
    fn: string,
    args: xdr.ScVal[],
    opts?: { sequenceOffset?: number },
  ): Promise<string>;
  /** Read-only call; returns the return value. Throws when the call fails. */
  read(contract: string, fn: string, args: xdr.ScVal[]): Promise<xdr.ScVal>;
  /** Simulate a transaction whose auth entries are already signed, so `__check_auth` and the policies run. */
  simulate(signedXdr: string): Promise<{ error?: string }>;
  /** Submit and wait. Throws with the failure text. */
  submit(signedXdr: string): Promise<{ hash: string }>;
}

export type SignerKind = "ed25519" | "passkey" | "mldsa";

export interface Ctx {
  chain: Chain;
  /** The owner's OZ v0.8 smart account (C...). */
  account: string;
  /** Funded G-address that pays fees. Holds no authority over the account. */
  source: string;
  /** Deployed `allowance-guard` contract. */
  guard: string;
  /** Deployed OZ `spending_limit` policy contract. */
  spendingLimit: string;
  /** Verifier contract per signer kind, for the agent's External signer. */
  verifiers: Partial<Record<SignerKind, string>>;
}

/** A function that signs the agent's auth entries in an unsigned transaction and returns the signed XDR. */
export type AgentSigner = (unsignedXdr: string) => Promise<string>;

/** Soroban RPC implementation of `Chain`. Signing the agent's auth entries stays with the `AgentSigner`. */
export function rpcChain(opts: { rpcUrl: string; networkPassphrase: string; /** A funded G-address to simulate reads from. */ readSource?: string }): Chain {
  const cfg = { rpcUrl: opts.rpcUrl };
  return {
    async latestLedger() {
      return (await getLatestLedger(cfg)).sequence;
    },
    buildUnsigned(source, contract, fn, args, o) {
      return buildUnsignedContractCall(
        { rpcUrl: opts.rpcUrl, networkPassphrase: opts.networkPassphrase, source, sequenceOffset: o?.sequenceOffset },
        contract,
        fn,
        args,
      );
    },
    async read(contract, fn, args) {
      // Simulation needs some source account; a read never submits, so a throwaway sequence is fine.
      const tx = new TransactionBuilder(new Account(opts.readSource ?? "GAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAWHF", "0"), {
        fee: "100",
        networkPassphrase: opts.networkPassphrase,
      })
        .addOperation(new Contract(contract).call(fn, ...args))
        .setTimeout(30)
        .build();
      const sim = await simulateTransaction(cfg, tx.toXDR());
      if (sim.error) throw new Error(sim.error);
      const ret = sim.results?.[0]?.xdr;
      if (!ret) throw new Error(`${fn} returned nothing`);
      return xdr.ScVal.fromXDR(ret, "base64");
    },
    async simulate(signedXdr) {
      const sim = await simulateTransaction(cfg, signedXdr);
      return sim.error ? { error: sim.error } : {};
    },
    async submit(signedXdr) {
      const res = await submitTx(cfg, signedXdr);
      return { hash: res.hash };
    },
  };
}
