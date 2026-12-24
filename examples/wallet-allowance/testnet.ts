/**
 * Wallet allowance on Stellar TESTNET with Circle's test USDC. A plain keypair stands in for the owner's
 * wallet: it signs ordinary transactions, as a wallet would. Uses the contract in ../allowance/web/testnet.json
 * unless told otherwise. Refused payments are also sent to the network, so each one has a failed transaction
 * anyone can look up. The last part waits for a reset to pass, so a run takes about five minutes.
 *
 *   pnpm demo:wallet
 *
 * To deploy your own copy instead (needs the `stellar` CLI):
 *   (cd contracts/wallet-allowance && stellar contract build)
 *   WARDEN_WALLET_CONTRACT=new pnpm demo:wallet
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Keypair, Networks, Operation, Transaction, TransactionBuilder, nativeToScVal, rpc, xdr } from "@stellar/stellar-sdk";
import { rpcChain, walletGrantTx, walletPayTx, walletRefusal, walletRevokeTx, walletSpent, type WalletCtx } from "@stellar-warden/allowance";
import net from "../allowance/web/testnet.json" with { type: "json" };
import { resetTrick } from "./reset-trick.js";
import { retryRead } from "./retry.js";
import { USDC, buyUsdcTx, trustUsdcTx, usdcBalance } from "./usdc.js";

const RPC = process.env.WARDEN_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const HERE = dirname(fileURLToPath(import.meta.url));
const ONE = 10_000_000n;
const DAY = 17280;
/** Two minutes of ledgers: short enough to sit through a reset. */
const SHORT = 24;

const server = new rpc.Server(RPC);
const [owner, agent, shop, stranger] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
for (const k of [owner, agent, shop, stranger]) {
  const r = await retryRead(() => fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`));
  // 400 means a retried request finds the account already funded
  if (!r.ok && r.status !== 400) throw new Error(`friendbot ${r.status}`);
}

const wanted = process.env.WARDEN_WALLET_CONTRACT ?? net.walletAllowance;
const contract =
  wanted !== "new"
    ? wanted
    : execFileSync(
        "stellar",
        ["contract", "deploy", "--wasm", resolve(HERE, "../../contracts/wallet-allowance/target/wasm32v1-none/release/wallet_allowance.wasm"), "--network", "testnet"],
        { env: { ...process.env, STELLAR_ACCOUNT: owner.secret() }, encoding: "utf8" },
      ).trim().split("\n").pop()!;
const token = USDC.contractId(PASSPHRASE);
const ctx: WalletCtx = { server, networkPassphrase: PASSPHRASE, contract, token };
console.log("contract", contract);

async function submit(tx: Transaction, key: Keypair): Promise<rpc.Api.GetSuccessfulTransactionResponse | rpc.Api.GetFailedTransactionResponse> {
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("the network rejected the transaction");
  const done = await retryRead(() => server.pollTransaction(sent.hash, { attempts: 30 }));
  if (done.status === "NOT_FOUND") throw new Error(`transaction not found ${sent.hash}`);
  return done;
}

async function send(unsigned: string, key: Keypair): Promise<{ hash: string; ledger: number }> {
  const done = await submit(TransactionBuilder.fromXDR(unsigned, PASSPHRASE) as Transaction, key);
  if (done.status !== "SUCCESS") throw new Error(`transaction ${done.status} ${done.txHash}`);
  return { hash: done.txHash, ledger: done.ledger };
}

const balance = async (who: Keypair) => (await usdcBalance(server, who.publicKey())) ?? 0n;

/** The last payment that worked: a refused one borrows its footprint, because a refusal cannot be simulated. */
let worked: Transaction | undefined;

/** Contract error codes a transaction failed with, from the diagnostics the RPC keeps. */
const failureCodes = (tx: rpc.Api.GetFailedTransactionResponse) =>
  (tx.diagnosticEventsXdr ?? [])
    .flatMap((e) => [...e.event().body().v0().topics(), e.event().body().v0().data()])
    .flatMap((v) => (v.switch() === xdr.ScValType.scvError() && v.error().switch() === xdr.ScErrorType.sceContract() ? [v.error().contractCode()] : []));

/** Send a payment the rules refuse, so the network itself records the failure. Undefined before any payment worked. */
async function sendRefused(to: string, amount: bigint, code: number): Promise<string | undefined> {
  if (!worked) return undefined;
  const args = [owner.publicKey(), token, agent.publicKey(), to].map((a) => new Address(a).toScVal()).concat(nativeToScVal(amount, { type: "i128" }));
  const invocation = new xdr.InvokeContractArgs({ contractAddress: new Address(contract).toScAddress(), functionName: "pay", args });
  const auth = new xdr.SorobanAuthorizationEntry({
    credentials: xdr.SorobanCredentials.sorobanCredentialsSourceAccount(),
    rootInvocation: new xdr.SorobanAuthorizedInvocation({
      function: xdr.SorobanAuthorizedFunction.sorobanAuthorizedFunctionTypeContractFn(invocation),
      subInvocations: [],
    }),
  });
  const tx = new TransactionBuilder(await retryRead(() => server.getAccount(agent.publicKey())), { fee: worked.fee, networkPassphrase: PASSPHRASE })
    .addOperation(Operation.invokeHostFunction({ func: xdr.HostFunction.hostFunctionTypeInvokeContract(invocation), auth: [auth] }))
    .setSorobanData(worked.toEnvelope().v1().tx().ext().sorobanData())
    .setTimeout(60)
    .build();
  const done = await submit(tx, agent);
  if (done.status === "SUCCESS") throw new Error(`the network accepted a payment the rules refuse ${done.txHash}`);
  // a transaction can also fail for its fee or footprint, which would prove nothing about the rules
  if (!failureCodes(done).includes(code)) throw new Error(`failed for another reason than #${code}: ${done.txHash}`);
  return done.txHash;
}

const steps: { title: string; ok: boolean; detail: string; hash?: string; failedHash?: string }[] = [];
const record = (title: string, ok: boolean, detail: string, hash?: string, failedHash?: string) => {
  steps.push({ title, ok, detail, hash, failedHash });
  const tx = hash ? ` (tx ${hash})` : failedHash ? ` (failed tx ${failedHash})` : "";
  console.log(`[${steps.length}] ${title} -> ${ok ? "ok" : "UNEXPECTED"}: ${detail}${tx}`);
};

type Outcome = { paid: true; ledger: number; hash: string } | { paid: false; code: number; reason: string; hash?: string };

async function agentPays(to: Keypair, amount: bigint): Promise<Outcome> {
  let unsigned: string;
  try {
    unsigned = await walletPayTx(ctx, owner.publicKey(), agent.publicKey(), to.publicKey(), amount);
  } catch (e) {
    const refused = walletRefusal(e);
    if (!refused) throw e;
    return { paid: false, ...refused, hash: await sendRefused(to.publicKey(), amount, refused.code) };
  }
  const done = await send(unsigned, agent);
  worked = TransactionBuilder.fromXDR(unsigned, PASSPHRASE) as Transaction;
  return { paid: true, ...done };
}

const pay = async (title: string, to: Keypair, amount: bigint, expected?: number) => {
  const before = await balance(to);
  const r = await agentPays(to, amount * ONE);
  const moved = (await balance(to)) - before;
  if (r.paid) record(title, !expected && moved === amount * ONE, `paid ${amount} USDC from the owner's wallet`, r.hash);
  else record(title, r.code === expected && moved === 0n, `refused #${r.code} ${r.reason}`, undefined, r.hash);
};

// raw RPC: stellar-sdk 16.0.1 cannot decode the newest testnet ledger header in server.getLatestLedger()
const chain = rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE });
const latestLedger = () => retryRead(() => chain.latestLedger());
const grant = async (total: bigint, limits: { perPayment: bigint; perPeriod: bigint; periodLedgers: number }) => {
  const rules = { ...limits, agent: agent.publicKey(), expires: (await latestLedger()) + DAY, payees: [shop.publicKey()] };
  return (await send(await walletGrantTx(ctx, owner.publicKey(), total, rules), owner)).hash;
};

await Promise.all([shop, stranger].map(async (k) => send(await trustUsdcTx(server, PASSPHRASE, k.publicKey()), k)));
const bought = await send(await buyUsdcTx(server, PASSPHRASE, owner.publicKey(), "20"), owner);
record("owner buys 20 test USDC with test XLM", (await balance(owner)) === 20n * ONE, "on the network's own exchange", bought.hash);

record("owner grants with one signature", true, "1 USDC per payment, 3 USDC per day, shop only, 10 USDC total", await grant(10n * ONE, { perPayment: ONE, perPeriod: 3n * ONE, periodLedgers: DAY }));
await pay("agent pays the shop 1", shop, 1n);
await pay("5 is over the per-payment limit", shop, 5n, 104);
await pay("a stranger is not a payee", stranger, 1n, 106);
await pay("agent pays the shop 1 again", shop, 1n);
await pay("agent pays the shop 1 a third time", shop, 1n);
await pay("a fourth 1 passes the daily limit", shop, 1n, 105);
const spent = await walletSpent(ctx, owner.publicKey());
record("contract reports spent today", spent === 3n * ONE, `${spent} base units`);

record("owner grants a 2-minute limit to try the reset trick", true, "2 USDC per 24 ledgers", await grant(10n * ONE, { perPayment: 2n * ONE, perPeriod: 2n * ONE, periodLedgers: SHORT }));
const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));
const trick = await resetTrick({ latestLedger, sleep, pay: () => agentPays(shop, 2n * ONE) }, SHORT, (m) => console.log(`    ${m}`));
record("the whole limit is spent just before a reset", trick.before.ledger < trick.reset, `ledger ${trick.before.ledger}; a limit that resets would start again at ${trick.reset}`, trick.before.hash);
record("spending it again just after the reset is refused", trick.after.code === 105, `ledger ${trick.after.ledger}: refused #${trick.after.code}; a limit that resets would have paid`, undefined, trick.after.hash);
while ((await latestLedger()) < trick.before.ledger + SHORT) await sleep(2000);
await pay("a full 2 minutes after the first payment, the agent can pay again", shop, 2n);

record("owner revokes with one signature", true, "rules removed, token approval set to 0", (await send(await walletRevokeTx(ctx, owner.publicKey()), owner)).hash);
await pay("a payment after revoke", shop, 1n, 101);
record("the rest never left the owner's wallet", (await balance(owner)) === 13n * ONE, `${(await balance(owner)) / ONE} of 20 USDC`);

const failed = steps.filter((s) => !s.ok).length;
writeFileSync(resolve(HERE, "testnet-run.json"), `${JSON.stringify({ network: "testnet", at: new Date().toISOString(), contract, token: `USDC ${token}`, owner: owner.publicKey(), agent: agent.publicKey(), steps }, null, 2)}\n`);
console.log(failed ? `${failed} step(s) unexpected` : `all ${steps.length} steps as expected`);
process.exit(failed ? 1 : 0);
