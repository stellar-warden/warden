import {
  Address,
  StrKey,
  Keypair,
  Operation,
  scValToNative,
  Transaction,
  TransactionBuilder,
  hash,
  xdr,
} from "@stellar/stellar-sdk";
import { getLatestLedger, rpcCall } from "@stellar-warden/recorder";
import type { AgentSigner } from "./chain.js";
import { addr, sym, u32 } from "./encode.js";
import { webauthnSigData, type PasskeyAssertion } from "./webauthn.js";

/**
 * Signing for OpenZeppelin v0.8 smart accounts, written from OZ's `do_check_auth` source.
 *
 * Every External signer signs `sha256(xdr(AuthDigestPreimage))`, where the preimage is the struct
 * `{ account, context_rule_ids, signature_payload }`. The credential's signature is the struct
 * `{ context_rule_ids, signers: Map<Signer, Bytes> }`. `context_rule_ids` holds one rule id per
 * authorized context, in order, so the signer picks which rule validates each call.
 */

/** The 32-byte digest an External signer signs. */
export function authDigest(account: string, signaturePayload: Buffer, ruleIds: number[]): Buffer {
  const preimage = xdr.ScVal.scvMap([
    new xdr.ScMapEntry({ key: sym("account"), val: addr(account) }),
    new xdr.ScMapEntry({ key: sym("context_rule_ids"), val: xdr.ScVal.scvVec(ruleIds.map(u32)) }),
    new xdr.ScMapEntry({ key: sym("signature_payload"), val: xdr.ScVal.scvBytes(signaturePayload) }),
  ]);
  return hash(preimage.toXDR());
}

/** How many auth contexts an entry covers: its root invocation plus every sub-invocation. */
export function countContexts(inv: xdr.SorobanAuthorizedInvocation): number {
  return 1 + inv.subInvocations().reduce((n, s) => n + countContexts(s), 0);
}

export interface Rpc {
  latestLedger(): Promise<number>;
  /** Returns the simulation's resource data, or an error text. */
  simulate(txXdr: string): Promise<{ error?: string; transactionData?: string; minResourceFee?: string }>;
}

/** Render simulation diagnostic events as short lines, so a failure says where it happened. */
export function describeDiagnostics(events: string[] | undefined, tail = 8): string {
  const lines: string[] = [];
  const all = events ?? [];
  const isError = (b64: string) => safe(() => xdr.DiagnosticEvent.fromXDR(b64, "base64").event().body().v0().topics().map((t) => JSON.stringify(scValToNative(t))).join(" ")).includes('"error"');
  const picked = all.filter((e, i) => i >= all.length - tail || isError(e));
  for (const b64 of picked) {
    try {
      const ev = xdr.DiagnosticEvent.fromXDR(b64, "base64").event();
      const body = ev.body().v0();
      const topics = body.topics().map((t) => safe(() => JSON.stringify(scValToNative(t), (_k, v) => (typeof v === "bigint" ? v.toString() : v)))).join(" ");
      const data = safe(() => JSON.stringify(scValToNative(body.data()), (_k, v) => (typeof v === "bigint" ? v.toString() : v)));
      const contract = ev.contractId() ? StrKey.encodeContract(ev.contractId() as unknown as Buffer) : "-";
      lines.push(`  ${contract.slice(0, 6)}… ${topics.replace(/\{"type":"Buffer","data":\[[0-9,]*\]\}/g, "<bytes>")} ${data.replace(/\{"type":"Buffer","data":\[[0-9,]*\]\}/g, "<bytes>")}`.slice(0, 420));
    } catch {
      /* skip an event we cannot decode */
    }
  }
  return lines.join("\n");
}

const safe = (f: () => string): string => {
  try {
    return f();
  } catch {
    return "?";
  }
};

export function rpcFromUrl(rpcUrl: string): Rpc {
  return {
    latestLedger: async () => (await getLatestLedger({ rpcUrl })).sequence,
    async simulate(txXdr) {
      const sim = await rpcCall<{ error?: string; transactionData?: string; minResourceFee?: string; events?: string[] }>(
        { rpcUrl },
        "simulateTransaction",
        { transaction: txXdr },
      );
      if (sim.error) return { error: `${sim.error}\n${describeDiagnostics(sim.events)}` };
      return sim;
    },
  };
}

export interface SmartAccountSignerOptions {
  rpc: Rpc;
  networkPassphrase: string;
  /** The OZ smart account whose auth entries are signed. */
  account: string;
  /** The context rule that must validate the call (the allowance rule for the agent, the Default rule for the owner). */
  ruleId: number;
  /** The deployed verifier contract the rule's External signer points at. */
  verifier: string;
  /** Signs the transaction envelope and pays fees. Holds no authority over the account. */
  feeSigner: Keypair;
  validLedgers?: number;
}

export interface Ed25519SignerOptions extends SmartAccountSignerOptions {
  /** The smart account signer's key (agent or owner). */
  signer: Keypair;
}

export interface WebauthnSignerOptions extends SmartAccountSignerOptions {
  /** The signer's stored key data: the 65-byte public key followed by the credential id. */
  keyData: Buffer;
  /** Ask the authenticator to sign `challenge` (`navigator.credentials.get` in a browser). */
  assert: (challenge: Buffer) => Promise<PasskeyAssertion>;
}

const BASE_FEE = 10_000;

/**
 * Sign an unsigned transaction as an External signer of an OZ v0.8 account: sign the account's auth
 * entries, re-simulate so `__check_auth` and the policies run (a refusal throws with the contract error
 * text, which `agent.pay` turns into a typed refusal), then sign the envelope.
 */
function externalSigner(
  o: SmartAccountSignerOptions,
  keyData: Buffer,
  signDigest: (digest: Buffer) => Promise<Buffer>,
): AgentSigner {
  return async (unsignedXdr) => {
    const tx = TransactionBuilder.fromXDR(unsignedXdr, o.networkPassphrase) as Transaction;
    const op = tx.operations[0] as Operation.InvokeHostFunction;
    if (tx.operations.length !== 1 || op.type !== "invokeHostFunction") {
      throw new Error("expected a single invokeHostFunction operation");
    }
    const expiry = (await o.rpc.latestLedger()) + (o.validLedgers ?? 120);
    let signed = 0;
    const auth: xdr.SorobanAuthorizationEntry[] = [];
    for (const entry of op.auth ?? []) {
      if (entry.credentials().switch() !== xdr.SorobanCredentialsType.sorobanCredentialsAddress()) {
        auth.push(entry);
        continue;
      }
      const creds = entry.credentials().address();
      if (Address.fromScAddress(creds.address()).toString() !== o.account) {
        auth.push(entry);
        continue;
      }
      signed += 1;
      creds.signatureExpirationLedger(expiry);
      const payload = hash(
        xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
          new xdr.HashIdPreimageSorobanAuthorization({
            networkId: hash(Buffer.from(o.networkPassphrase)),
            nonce: creds.nonce(),
            signatureExpirationLedger: expiry,
            invocation: entry.rootInvocation(),
          }),
        ).toXDR(),
      );
      const ruleIds = Array.from({ length: countContexts(entry.rootInvocation()) }, () => o.ruleId);
      const signature = await signDigest(authDigest(o.account, payload, ruleIds));
      const signerKey = xdr.ScVal.scvVec([sym("External"), addr(o.verifier), xdr.ScVal.scvBytes(keyData)]);
      creds.signature(
        xdr.ScVal.scvMap([
          new xdr.ScMapEntry({ key: sym("context_rule_ids"), val: xdr.ScVal.scvVec(ruleIds.map(u32)) }),
          new xdr.ScMapEntry({
            key: sym("signers"),
            val: xdr.ScVal.scvMap([new xdr.ScMapEntry({ key: signerKey, val: xdr.ScVal.scvBytes(signature) })]),
          }),
        ]),
      );
      auth.push(entry);
    }
    if (signed === 0) throw new Error(`the transaction needs no authorization from ${o.account}`);

    const withAuth = TransactionBuilder.cloneFrom(tx, { fee: BASE_FEE.toString() })
      .clearOperations()
      .addOperation(Operation.invokeHostFunction({ func: op.func, auth }))
      .build();
    const sim = await o.rpc.simulate(withAuth.toXDR());
    if (sim.error) throw new Error(sim.error);
    if (!sim.transactionData || sim.minResourceFee === undefined) throw new Error("simulation returned no transactionData");
    const final = TransactionBuilder.cloneFrom(withAuth, {
      // inclusion fee only: build() adds the resource fee carried in sorobanData
      fee: BASE_FEE.toString(),
      sorobanData: xdr.SorobanTransactionData.fromXDR(sim.transactionData, "base64"),
    }).build();
    final.sign(o.feeSigner);
    return final.toXDR();
  };
}

export function ed25519SmartAccountSigner(o: Ed25519SignerOptions): AgentSigner {
  return externalSigner(o, o.signer.rawPublicKey(), async (digest) => o.signer.sign(digest));
}

/** Passkey signer for OZ's `webauthn` verifier: the authenticator signs the auth digest as its challenge. */
export function webauthnSmartAccountSigner(o: WebauthnSignerOptions): AgentSigner {
  return externalSigner(o, o.keyData, async (digest) => webauthnSigData(await o.assert(digest)));
}
