/** What the wallet page does on testnet, with no DOM in it. The agent's key lives only in this tab. */
import { Address, Asset, Contract, Keypair, Networks, TransactionBuilder, rpc, scValToNative } from "@stellar/stellar-sdk";
import { rpcChain, walletGrantTx, walletPayTx, walletRevokeTx, walletSpent, type WalletCtx } from "@stellar-warden/allowance";
import net from "../testnet.json";
import type { Wallet } from "./wallets.js";

const RPC = "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const DAY_LEDGERS = 17280;

const server = new rpc.Server(RPC);
const ctx: WalletCtx = { server, networkPassphrase: PASSPHRASE, contract: net.walletAllowance, token: Asset.native().contractId(PASSPHRASE) };

async function friendbot(address: string): Promise<void> {
  const r = await fetch(`https://friendbot.stellar.org/?addr=${address}`);
  if (!r.ok) throw new Error(`the testnet faucet answered ${r.status}; try again in a minute`);
}

const exists = (address: string) =>
  server.getAccount(address).then(
    () => true,
    () => false,
  );

export const ensureFunded = async (address: string): Promise<void> => {
  if (!(await exists(address))) await friendbot(address);
};

export async function balance(address: string): Promise<bigint> {
  const tx = new TransactionBuilder(await server.getAccount(address), { fee: "100", networkPassphrase: PASSPHRASE })
    .addOperation(new Contract(ctx.token).call("balance", new Address(address).toScVal()))
    .setTimeout(30)
    .build();
  const sim = await server.simulateTransaction(tx);
  if (rpc.Api.isSimulationError(sim) || !sim.result) throw new Error("could not read the balance");
  return scValToNative(sim.result.retval) as bigint;
}

async function submit(signedXdr: string): Promise<string> {
  const sent = await server.sendTransaction(TransactionBuilder.fromXDR(signedXdr, PASSPHRASE));
  if (sent.status === "ERROR") throw new Error("the network rejected the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`transaction ${done.status.toLowerCase()}`);
  return sent.hash;
}

/** A fresh agent key and a test shop, both funded so they exist on the ledger. */
export async function newActors(): Promise<{ agent: Keypair; shop: string; stranger: string }> {
  const [agent, shop, stranger] = [Keypair.random(), Keypair.random(), Keypair.random()];
  await Promise.all([agent, shop, stranger].map((k) => friendbot(k.publicKey())));
  return { agent, shop: shop.publicKey(), stranger: stranger.publicKey() };
}

export interface Rules {
  perPayment: bigint;
  perDay: bigint;
  total: bigint;
  payee: string;
}

export async function grant(wallet: Wallet, agent: Keypair, r: Rules): Promise<string> {
  await ensureFunded(r.payee);
  const latest = await rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE }).latestLedger();
  const xdr = await walletGrantTx(ctx, wallet.address, r.total, {
    agent: agent.publicKey(),
    perPayment: r.perPayment,
    perPeriod: r.perDay,
    periodLedgers: DAY_LEDGERS,
    expires: latest + DAY_LEDGERS,
    payees: [r.payee],
  });
  return submit(await wallet.sign(xdr));
}

export async function agentPay(owner: string, agent: Keypair, to: string, amount: bigint): Promise<string> {
  const tx = TransactionBuilder.fromXDR(await walletPayTx(ctx, owner, agent.publicKey(), to, amount), PASSPHRASE);
  tx.sign(agent);
  return submit(tx.toXDR());
}

export async function revoke(wallet: Wallet): Promise<string> {
  return submit(await wallet.sign(await walletRevokeTx(ctx, wallet.address)));
}

export const spentToday = (owner: string) => walletSpent(ctx, owner);
