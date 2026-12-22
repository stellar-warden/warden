/** What the page does, with no DOM in it: a testnet account owned by a passkey, and an agent paying from it. */
import { Address, Keypair, Networks, Operation, TransactionBuilder, nativeToScVal, rpc, scValToNative, xdr } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema, type AllowanceSpec } from "@stellar-warden/core";
import {
  createAgent,
  ed25519SmartAccountSigner,
  grant,
  revoke,
  rpcChain,
  rpcFromUrl,
  status,
  webauthnSmartAccountSigner,
  type Ctx,
  type PayResult,
  type RaiseProposal,
} from "@stellar-warden/allowance";
import { assertPasskey, createPasskey, type Passkey } from "./passkey.js";
import net from "./testnet.json";

const RPC = "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const DAY_LEDGERS = 17280;

export const toStroops = (xlm: string): string => {
  const m = /^(\d+)(?:\.(\d{1,7}))?$/.exec(xlm.trim());
  if (!m) throw new Error(`"${xlm}" is not an XLM amount`);
  return (BigInt(m[1]!) * 10_000_000n + BigInt((m[2] ?? "").padEnd(7, "0"))).toString();
};
export const toXlm = (stroops: string | bigint): string => {
  const v = BigInt(stroops);
  const frac = (v % 10_000_000n).toString().padStart(7, "0").replace(/0+$/, "");
  return `${v / 10_000_000n}${frac ? `.${frac}` : ""}`;
};

const server = new rpc.Server(RPC);

async function friendbot(address: string): Promise<void> {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!r.ok) throw new Error(`the testnet faucet answered ${r.status}; try again in a minute`);
}

/** Send a transaction whose only authority is the fee key (deploying and funding the account). */
async function sendAsFeePayer(fee: Keypair, op: xdr.Operation) {
  const tx = new TransactionBuilder(await server.getAccount(fee.publicKey()), { fee: "1000000", networkPassphrase: PASSPHRASE })
    .addOperation(op)
    .setTimeout(120)
    .build();
  const ready = await server.prepareTransaction(tx);
  ready.sign(fee);
  const sent = await server.sendTransaction(ready);
  if (sent.status === "ERROR") throw new Error("the network rejected the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`transaction ${done.status.toLowerCase()}`);
  return { hash: sent.hash, returnValue: done.returnValue };
}

export interface Session {
  passkey: Passkey;
  fee: Keypair;
  agentKey: Keypair;
  account: string;
  shop: string;
  stranger: string;
  ownerRule: number;
  ctx: Ctx;
}

/** Create a passkey, then deploy and fund an OpenZeppelin smart account that only that passkey owns. */
export async function createAccount(progress: (s: string) => void): Promise<Session> {
  progress("Waiting for your passkey");
  const passkey = await createPasskey();
  const [fee, agentKey, shop, stranger] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
  progress("Getting test money");
  await Promise.all([fee, shop, stranger].map((k) => friendbot(k.publicKey())));

  progress("Creating your smart account");
  const ownerSigner = xdr.ScVal.scvVec([
    xdr.ScVal.scvSymbol("External"),
    new Address(net.webauthn).toScVal(),
    xdr.ScVal.scvBytes(passkey.keyData),
  ]);
  const deployed = await sendAsFeePayer(
    fee,
    Operation.createCustomContract({
      address: new Address(fee.publicKey()),
      wasmHash: Buffer.from(net.accountWasmHash, "hex"),
      constructorArgs: [xdr.ScVal.scvVec([ownerSigner]), xdr.ScVal.scvMap([])],
    }),
  );
  if (!deployed.returnValue) throw new Error("the deploy returned no account address");
  const account = Address.fromScVal(deployed.returnValue).toString();

  progress("Putting 100 test XLM in it");
  await sendAsFeePayer(
    fee,
    Operation.invokeContractFunction({
      contract: net.token,
      function: "transfer",
      args: [new Address(fee.publicKey()).toScVal(), new Address(account).toScVal(), nativeToScVal(1_000_000_000n, { type: "i128" })],
    }),
  );

  const chain = rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE, readSource: fee.publicKey() });
  const ctx: Ctx = { chain, account, source: fee.publicKey(), guard: net.guard, spendingLimit: net.spendingLimit, verifiers: { ed25519: net.ed25519 } };
  let ownerRule = -1;
  for (let i = 0; i < 4 && ownerRule < 0; i++) {
    try {
      await chain.read(account, "get_context_rule", [nativeToScVal(i, { type: "u32" })]);
      ownerRule = i;
    } catch {
      /* not this id */
    }
  }
  if (ownerRule < 0) throw new Error("could not find the owner's rule on the new account");
  return { passkey, fee, agentKey, account, shop: shop.publicKey(), stranger: stranger.publicKey(), ownerRule, ctx };
}

/** Ask the passkey to sign one unsigned change and submit it. Every owner change goes through here. */
export async function ownerSubmit(s: Session, unsigned: string): Promise<string> {
  const sign = webauthnSmartAccountSigner({
    rpc: rpcFromUrl(RPC),
    networkPassphrase: PASSPHRASE,
    account: s.account,
    ruleId: s.ownerRule,
    verifier: net.webauthn,
    feeSigner: s.fee,
    keyData: s.passkey.keyData,
    assert: (challenge) => assertPasskey(s.passkey, challenge),
  });
  return (await s.ctx.chain.submit(await sign(unsigned))).hash;
}

export interface Allowance {
  spec: AllowanceSpec;
  ruleId: number;
  validUntil: number;
}

export async function grantAllowance(s: Session, perPayment: string, perDay: string): Promise<Allowance & { hash: string }> {
  const spec = AllowanceSpecSchema.parse({
    account: s.account,
    agentSigner: { kind: "ed25519", keyId: s.agentKey.rawPublicKey().toString("hex") },
    token: net.token,
    maxPerTx: toStroops(perPayment),
    durationLedgers: DAY_LEDGERS,
    rollingCap: { amount: toStroops(perDay), periodLedgers: DAY_LEDGERS },
    payees: [s.shop],
  });
  const hash = await ownerSubmit(s, (await grant(spec, s.ctx)).xdr);
  for (let i = s.ownerRule + 1; i < s.ownerRule + 8; i++) {
    try {
      const r = await status(i, s.ctx);
      if (r.active) return { spec, ruleId: i, validUntil: r.expiresAtLedger ?? 0, hash };
    } catch {
      /* not this id */
    }
  }
  throw new Error("the allowance was submitted but its rule was not found");
}

export async function agentPay(
  s: Session,
  a: Allowance,
  to: string,
  xlm: string,
): Promise<{ result: PayResult; raise?: RaiseProposal }> {
  let raise: RaiseProposal | undefined;
  const agent = createAgent({
    spec: a.spec,
    ctx: s.ctx,
    ruleId: a.ruleId,
    validUntil: a.validUntil,
    signer: ed25519SmartAccountSigner({
      rpc: rpcFromUrl(RPC),
      networkPassphrase: PASSPHRASE,
      account: s.account,
      ruleId: a.ruleId,
      verifier: net.ed25519,
      feeSigner: s.fee,
      signer: s.agentKey,
    }),
    callbacks: {
      onLimitReached: (e) => {
        raise = e.raise;
      },
    },
  });
  return { result: await agent.pay(to, toStroops(xlm)), raise };
}

export async function spentToday(s: Session, a: Allowance): Promise<{ spent: string; limit: string }> {
  const d = scValToNative(
    await s.ctx.chain.read(net.spendingLimit, "get_spending_limit_data", [nativeToScVal(a.ruleId, { type: "u32" }), new Address(s.account).toScVal()]),
  ) as { cached_total_spent: bigint; spending_limit: bigint };
  return { spent: d.cached_total_spent.toString(), limit: d.spending_limit.toString() };
}

export async function revokeAllowance(s: Session, a: Allowance): Promise<string> {
  return ownerSubmit(s, (await revoke(a.ruleId, s.ctx)).xdr);
}
