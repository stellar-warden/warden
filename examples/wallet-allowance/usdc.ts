/**
 * Circle's test USDC on Stellar testnet: read it, hold it, buy it with test XLM. Works in Node and a browser.
 * It is bought on the network's own exchange, so nobody needs a faucet login.
 */
import { Asset, Keypair, Operation, TransactionBuilder, rpc, xdr } from "@stellar/stellar-sdk";
import { retryRead } from "./retry.js";

export const USDC = new Asset("USDC", "GBBD47IF6LWK7P7MDEVSCWR7DPUWV3NY3DTQEVFL4NAT4AQH3ZLLFLA5");
const HORIZON = "https://horizon-testnet.stellar.org";

export type Server = Pick<rpc.Server, "getAccount" | "getLedgerEntries">;

/** USDC in base units (7 decimals), or undefined when the account cannot hold USDC yet (no trustline). */
export async function usdcBalance(server: Server, address: string): Promise<bigint | undefined> {
  const key = xdr.LedgerKey.trustline(
    new xdr.LedgerKeyTrustLine({ accountId: Keypair.fromPublicKey(address).xdrAccountId(), asset: USDC.toTrustLineXDRObject() }),
  );
  const { entries } = await retryRead(() => server.getLedgerEntries(key));
  return entries[0] ? BigInt(entries[0].val.trustLine().balance().toString()) : undefined;
}

async function classicTx(server: Server, passphrase: string, source: string, ops: xdr.Operation[]): Promise<string> {
  const builder = new TransactionBuilder(await retryRead(() => server.getAccount(source)), { fee: "10000", networkPassphrase: passphrase }).setTimeout(300);
  for (const op of ops) builder.addOperation(op);
  return builder.build().toXDR();
}

/** Unsigned: let `address` hold USDC. */
export const trustUsdcTx = (server: Server, passphrase: string, address: string) =>
  classicTx(server, passphrase, address, [Operation.changeTrust({ asset: USDC })]);

/** Unsigned: let `address` hold USDC and buy exactly `amount` (e.g. "20") with its XLM, at most 5% over today's price. */
export async function buyUsdcTx(server: Server, passphrase: string, address: string, amount: string): Promise<string> {
  const query = new URLSearchParams({
    source_assets: "native",
    destination_asset_type: "credit_alphanum4",
    destination_asset_code: USDC.getCode(),
    destination_asset_issuer: USDC.getIssuer()!,
    destination_amount: amount,
  });
  const r = await retryRead(() => fetch(`${HORIZON}/paths/strict-receive?${query}`));
  if (!r.ok) throw new Error(`could not get a USDC price (${r.status})`);
  const { _embedded } = (await r.json()) as { _embedded: { records: { source_amount: string; path: unknown[] }[] } };
  const direct = _embedded.records.find((p) => p.path.length === 0);
  if (!direct) throw new Error("nobody is selling test USDC right now; get some from faucet.circle.com");
  return classicTx(server, passphrase, address, [
    Operation.changeTrust({ asset: USDC }),
    Operation.pathPaymentStrictReceive({
      sendAsset: Asset.native(),
      sendMax: (Number(direct.source_amount) * 1.05).toFixed(7),
      destination: address,
      destAsset: USDC,
      destAmount: amount,
      path: [],
    }),
  ]);
}
