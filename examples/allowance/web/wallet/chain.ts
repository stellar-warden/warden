/** What the wallet page does on testnet, with no DOM in it. The agent's key lives only in this tab. */
import { Keypair, Networks, TransactionBuilder, rpc } from "@stellar/stellar-sdk";
import { rpcChain, walletGrantTx, walletPayTx, walletRefusal, walletRevokeTx, walletSpent, type WalletCtx } from "@stellar-warden/allowance";
import { resetTrick, type TrickResult } from "../../../wallet-allowance/reset-trick.js";
import { retryRead } from "../../../wallet-allowance/retry.js";
import { USDC, buyUsdcTx, trustUsdcTx, usdcBalance } from "../../../wallet-allowance/usdc.js";
import net from "../testnet.json";
import type { Wallet } from "./wallets.js";

const RPC = "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const DAY_LEDGERS = 17280;
/** Two minutes of ledgers: short enough to watch a reset pass. */
const SHORT_LEDGERS = 24;

const server = new rpc.Server(RPC);
const ctx: WalletCtx = { server, networkPassphrase: PASSPHRASE, contract: net.walletAllowance, token: USDC.contractId(PASSPHRASE) };
const chain = rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE });
const latestLedger = () => retryRead(() => chain.latestLedger());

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

/** Undefined when the account cannot hold USDC yet. */
export const balance = (address: string) => usdcBalance(server, address);

async function submit(signedXdr: string): Promise<{ hash: string; ledger: number }> {
  const sent = await server.sendTransaction(TransactionBuilder.fromXDR(signedXdr, PASSPHRASE));
  if (sent.status === "ERROR") throw new Error("the network rejected the transaction");
  const done = await server.pollTransaction(sent.hash, { attempts: 30 });
  if (done.status !== "SUCCESS") throw new Error(`transaction ${done.status.toLowerCase()}`);
  return { hash: sent.hash, ledger: done.ledger };
}

/** One signature: let the wallet hold test USDC and buy some with its test XLM. */
export async function buyUsdc(wallet: Wallet, amount: string): Promise<string> {
  return (await submit(await wallet.sign(await buyUsdcTx(server, PASSPHRASE, wallet.address, amount)))).hash;
}

/** A fresh agent key and two addresses that can receive USDC: a test shop and a stranger. */
export async function newActors(): Promise<{ agent: Keypair; shop: string; stranger: string }> {
  const [agent, shop, stranger] = [Keypair.random(), Keypair.random(), Keypair.random()];
  await Promise.all([agent, shop, stranger].map((k) => friendbot(k.publicKey())));
  await Promise.all(
    [shop, stranger].map(async (k) => {
      const tx = TransactionBuilder.fromXDR(await trustUsdcTx(server, PASSPHRASE, k.publicKey()), PASSPHRASE);
      tx.sign(k);
      await submit(tx.toXDR());
    }),
  );
  return { agent, shop: shop.publicKey(), stranger: stranger.publicKey() };
}

export interface Rules {
  perPayment: bigint;
  perDay: bigint;
  total: bigint;
  payee: string;
}

export async function grant(wallet: Wallet, agent: Keypair, r: Rules, periodLedgers = DAY_LEDGERS): Promise<string> {
  if ((await usdcBalance(server, r.payee)) === undefined) throw new Error("that address cannot receive test USDC yet");
  const xdr = await walletGrantTx(ctx, wallet.address, r.total, {
    agent: agent.publicKey(),
    perPayment: r.perPayment,
    perPeriod: r.perDay,
    periodLedgers,
    expires: (await latestLedger()) + DAY_LEDGERS,
    payees: [r.payee],
  });
  return (await submit(await wallet.sign(xdr))).hash;
}

export async function agentPay(owner: string, agent: Keypair, to: string, amount: bigint): Promise<{ hash: string; ledger: number }> {
  const tx = TransactionBuilder.fromXDR(await walletPayTx(ctx, owner, agent.publicKey(), to, amount), PASSPHRASE);
  tx.sign(agent);
  return submit(tx.toXDR());
}

export async function revoke(wallet: Wallet): Promise<string> {
  return (await submit(await wallet.sign(await walletRevokeTx(ctx, wallet.address)))).hash;
}

export const spentToday = (owner: string) => walletSpent(ctx, owner);

/** Sign a 2-minute limit, then have the agent spend all of it on both sides of a reset. */
export async function tryResetTrick(wallet: Wallet, agent: Keypair, payee: string, limit: bigint, say: (message: string) => void): Promise<TrickResult> {
  await grant(wallet, agent, { perPayment: limit, perDay: limit, total: 2n * limit, payee }, SHORT_LEDGERS);
  return resetTrick(
    {
      latestLedger,
      sleep: (ms) => new Promise((done) => setTimeout(done, ms)),
      async pay() {
        try {
          return { paid: true, ...(await agentPay(wallet.address, agent, payee, limit)) };
        } catch (err) {
          const refused = walletRefusal(err);
          if (!refused) throw err;
          return { paid: false, code: refused.code };
        }
      },
    },
    SHORT_LEDGERS,
    say,
  );
}
