import { Account, Address, Contract, Keypair, Networks, Operation, StrKey, Transaction, TransactionBuilder, hash, nativeToScVal, scValToNative, xdr } from "@stellar/stellar-sdk";
import { describe, expect, it } from "vitest";
import { authDigest, countContexts, ed25519SmartAccountSigner, type Rpc } from "../signers.js";

const contractId = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const ACCOUNT = contractId(1);
const TOKEN = contractId(2);
const VERIFIER = contractId(5);

function unsignedTransfer(source: Keypair): string {
  const call = new Contract(TOKEN).call("transfer", new Address(ACCOUNT).toScVal(), new Address(contractId(9)).toScVal(), nativeToScVal(5n, { type: "i128" }));
  const invocation = new xdr.SorobanAuthorizedInvocation({
    function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(
      new xdr.InvokeContractArgs({
        contractAddress: new Address(TOKEN).toScAddress(),
        functionName: "transfer",
        args: [new Address(ACCOUNT).toScVal(), new Address(contractId(9)).toScVal(), nativeToScVal(5n, { type: "i128" })],
      }),
    ),
    subInvocations: [],
  });
  const entry = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsAddress(
      new xdr.SorobanAddressCredentials({
        address: new Address(ACCOUNT).toScAddress(),
        nonce: xdr.Int64.fromString("42"),
        signatureExpirationLedger: 0,
        signature: xdr.ScVal.scvVoid(),
      }),
    ),
    rootInvocation: invocation,
  });
  const op = call as xdr.Operation;
  const body = (Operation.invokeHostFunction as unknown as (o: unknown) => xdr.Operation)({
    func: (op.body().invokeHostFunctionOp() as xdr.InvokeHostFunctionOp).hostFunction(),
    auth: [entry],
  });
  return new TransactionBuilder(new Account(source.publicKey(), "1"), { fee: "100", networkPassphrase: Networks.TESTNET })
    .addOperation(body)
    .setTimeout(300)
    .build()
    .toXDR();
}

describe("ed25519SmartAccountSigner", () => {
  it("signs the OZ auth digest with the chosen rule id and puts it in the credential", async () => {
    const agent = Keypair.random();
    const fee = Keypair.random();
    const rpc: Rpc = {
      latestLedger: async () => 1000,
      simulate: async () => ({ transactionData: new xdr.SorobanTransactionData({
        ext: new xdr.SorobanTransactionDataExt(0),
        resources: new xdr.SorobanResources({ footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }), instructions: 1, diskReadBytes: 0, writeBytes: 0 }),
        resourceFee: xdr.Int64.fromString("1"),
      }).toXDR("base64"), minResourceFee: "100" }),
    };
    const sign = ed25519SmartAccountSigner({ rpc, networkPassphrase: Networks.TESTNET, account: ACCOUNT, ruleId: 7, verifier: VERIFIER, signer: agent, feeSigner: fee });
    const out = TransactionBuilder.fromXDR(await sign(unsignedTransfer(fee)), Networks.TESTNET);
    const op = (out as unknown as { operations: Operation.InvokeHostFunction[] }).operations[0]!;
    const entry = op.auth![0]!;
    const creds = entry.credentials().address();
    expect(creds.signatureExpirationLedger()).toBe(1120);

    const sig = scValToNative(creds.signature()) as { context_rule_ids: number[]; signers: Map<unknown, Uint8Array> | Record<string, Uint8Array> };
    expect(sig.context_rule_ids).toEqual([7]);

    // recompute the digest the contract would and check the signature against the agent key
    const payload = hash(
      xdr.HashIdPreimage.envelopeTypeSorobanAuthorization(
        new xdr.HashIdPreimageSorobanAuthorization({
          networkId: hash(Buffer.from(Networks.TESTNET)),
          nonce: creds.nonce(),
          signatureExpirationLedger: 1120,
          invocation: entry.rootInvocation(),
        }),
      ).toXDR(),
    );
    const digest = authDigest(ACCOUNT, payload, [7]);
    const sigScVal = creds.signature().map()!;
    const signersMap = sigScVal.find((e) => scValToNative(e.key()) === "signers")!.val().map()!;
    expect(signersMap).toHaveLength(1);
    const signerKey = signersMap[0]!.key().vec()!;
    expect(scValToNative(signerKey[0]!)).toBe("External");
    expect(Address.fromScVal(signerKey[1]!).toString()).toBe(VERIFIER);
    expect(Buffer.from(signerKey[2]!.bytes()).equals(agent.rawPublicKey())).toBe(true);
    expect(agent.verify(digest, Buffer.from(signersMap[0]!.val().bytes()))).toBe(true);
    // a different rule id must change the digest
    expect(authDigest(ACCOUNT, payload, [8]).equals(digest)).toBe(false);
  });

  it("counts the simulated resource fee once, so an expensive call still fits in a transaction", async () => {
    const fee = Keypair.random();
    // above half of uint32: counted twice it cannot be encoded at all
    const resourceFee = "2454710907";
    const rpc: Rpc = {
      latestLedger: async () => 1000,
      simulate: async () => ({
        transactionData: new xdr.SorobanTransactionData({
          ext: new xdr.SorobanTransactionDataExt(0),
          resources: new xdr.SorobanResources({ footprint: new xdr.LedgerFootprint({ readOnly: [], readWrite: [] }), instructions: 1, diskReadBytes: 0, writeBytes: 0 }),
          resourceFee: xdr.Int64.fromString(resourceFee),
        }).toXDR("base64"),
        minResourceFee: resourceFee,
      }),
    };
    const sign = ed25519SmartAccountSigner({ rpc, networkPassphrase: Networks.TESTNET, account: ACCOUNT, ruleId: 1, verifier: VERIFIER, signer: Keypair.random(), feeSigner: fee });
    const out = TransactionBuilder.fromXDR(await sign(unsignedTransfer(fee)), Networks.TESTNET) as Transaction;
    expect(out.fee).toBe((10_000 + Number(resourceFee)).toString());
  });

  it("rethrows a simulation refusal with the contract error text", async () => {
    const fee = Keypair.random();
    const rpc: Rpc = { latestLedger: async () => 1, simulate: async () => ({ error: "HostError: Error(Contract, #4303)" }) };
    const sign = ed25519SmartAccountSigner({ rpc, networkPassphrase: Networks.TESTNET, account: ACCOUNT, ruleId: 1, verifier: VERIFIER, signer: Keypair.random(), feeSigner: fee });
    await expect(sign(unsignedTransfer(fee))).rejects.toThrow(/#4303/);
  });

  it("refuses a transaction that needs no authorization from the account", async () => {
    const fee = Keypair.random();
    const other = contractId(77);
    const rpc: Rpc = { latestLedger: async () => 1, simulate: async () => ({}) };
    const sign = ed25519SmartAccountSigner({ rpc, networkPassphrase: Networks.TESTNET, account: other, ruleId: 1, verifier: VERIFIER, signer: Keypair.random(), feeSigner: fee });
    await expect(sign(unsignedTransfer(fee))).rejects.toThrow(/needs no authorization/);
  });

  it("counts every sub-invocation as a context", () => {
    const leaf = () => new xdr.SorobanAuthorizedInvocation({ function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(new xdr.InvokeContractArgs({ contractAddress: new Address(TOKEN).toScAddress(), functionName: "x", args: [] })), subInvocations: [] });
    const root = new xdr.SorobanAuthorizedInvocation({ function: leaf().function(), subInvocations: [leaf(), leaf()] });
    expect(countContexts(root)).toBe(3);
  });
});
