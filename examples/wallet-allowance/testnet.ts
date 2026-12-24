/**
 * Wallet allowance on Stellar TESTNET with XLM. A plain keypair stands in for the owner's wallet: it signs
 * ordinary transactions, as a wallet would. Deploys nothing unless WARDEN_WALLET_CONTRACT is unset, in
 * which case it needs the `stellar` CLI and a built wasm.
 *
 *   (cd contracts/wallet-allowance && stellar contract build)
 *   pnpm tsx examples/wallet-allowance/testnet.ts
 */
import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Address, Asset, Contract, Keypair, Networks, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { rpcChain, walletGrantTx, walletPayTx, walletRefusal, walletRevokeTx, walletSpent, type WalletCtx } from "@stellar-warden/allowance";

const RPC = process.env.WARDEN_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const HERE = dirname(fileURLToPath(import.meta.url));
const XLM = 10_000_000n;

const server = new rpc.Server(RPC);
const [owner, agent, shop, stranger] = [Keypair.random(), Keypair.random(), Keypair.random(), Keypair.random()];
for (const k of [owner, agent, shop, stranger]) {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${k.publicKey()}`);
  if (!r.ok) throw new Error(`friendbot ${r.status}`);
}

const contract =
  process.env.WARDEN_WALLET_CONTRACT ??
  execFileSync(
    "stellar",
    ["contract", "deploy", "--wasm", resolve(HERE, "../../contracts/wallet-allowance/target/wasm32v1-none/release/wallet_allowance.wasm"), "--network", "testnet"],
    { env: { ...process.env, STELLAR_ACCOUNT: owner.secret() }, encoding: "utf8" },
  ).trim().split("\n").pop()!;
const token = Asset.native().contractId(PASSPHRASE);
const ctx: WalletCtx = { server, networkPassphrase: PASSPHRASE, contract, token };
console.log("contract", contract);

async function send(xdr: string, key: Keypair): Promise<string> {
  const tx = TransactionBuilder.fromXDR(xdr, PASSPHRASE);
  tx.sign(key);
  const sent = await server.sendTransaction(tx);
  if (sent.status === "ERROR") throw new Error("the network rejected the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`transaction ${done.status} ${sent.hash}`);
  return sent.hash;
}

async function balance(who: string): Promise<bigint> {
  const tx = new TransactionBuilder(await server.getAccount(owner.publicKey()), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(token).call("balance", new Address(who).toScVal()))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error("balance failed");
  return scValToNative(sim.result.retval) as bigint;
}

const steps: { title: string; ok: boolean; detail: string; hash?: string }[] = [];
const record = (title: string, ok: boolean, detail: string, hash?: string) => {
  steps.push({ title, ok, detail, hash });
  console.log(`[${steps.length}] ${title} -> ${ok ? "ok" : "UNEXPECTED"}: ${detail}${hash ? ` (tx ${hash})` : ""}`);
};

const pay = async (title: string, to: Keypair, amount: bigint, expected?: number) => {
  const before = await balance(to.publicKey());
  let hash: string | undefined;
  let refused: ReturnType<typeof walletRefusal>;
  try {
    hash = await send(await walletPayTx(ctx, owner.publicKey(), agent.publicKey(), to.publicKey(), amount * XLM), agent);
  } catch (e) {
    refused = walletRefusal(e);
    if (!refused) throw e;
  }
  const moved = (await balance(to.publicKey())) - before;
  const ok = expected ? refused?.code === expected && moved === 0n : moved === amount * XLM;
  record(title, ok, refused ? `refused #${refused.code} ${refused.reason}` : `paid ${amount} XLM from the owner's wallet`, hash);
};

// raw RPC: stellar-sdk 16.0.1 cannot decode the newest testnet ledger header in server.getLatestLedger()
const latest = await rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE }).latestLedger();
const rules = { agent: agent.publicKey(), perPayment: 5n * XLM, perPeriod: 12n * XLM, periodLedgers: 17280, expires: latest + 17280, payees: [shop.publicKey()] };
record("owner grants with one signature", true, "5 XLM per payment, 12 XLM per day, shop only, 100 XLM total", await send(await walletGrantTx(ctx, owner.publicKey(), 100n * XLM, rules), owner));

await pay("agent pays the shop 4", shop, 4n);
await pay("20 is over the per-payment limit", shop, 20n, 104);
await pay("a stranger is not a payee", stranger, 1n, 106);
await pay("agent pays the shop 4 again", shop, 4n);
await pay("agent pays the shop 4 a third time", shop, 4n);
await pay("a fourth 4 passes the daily limit", shop, 4n, 105);
const spent = await walletSpent(ctx, owner.publicKey());
record("contract reports spent today", spent === 12n * XLM, `${spent} stroops`);
record("owner revokes with one signature", true, "rules removed, token approval set to 0", await send(await walletRevokeTx(ctx, owner.publicKey()), owner));
await pay("a payment after revoke", shop, 1n, 101);

const failed = steps.filter((s) => !s.ok).length;
writeFileSync(resolve(HERE, "testnet-run.json"), `${JSON.stringify({ network: "testnet", at: new Date().toISOString(), contract, owner: owner.publicKey(), agent: agent.publicKey(), steps }, null, 2)}\n`);
console.log(failed ? `${failed} step(s) unexpected` : `all ${steps.length} steps as expected`);
process.exit(failed ? 1 : 0);
