/** The two ways to sign: the Varial extension (called Freighter until October 2026), or a phone wallet (LOBSTR) over WalletConnect. */
import { getNetworkDetails, isConnected, requestAccess, signTransaction } from "@stellar/freighter-api";
import { Networks } from "@stellar/stellar-sdk";

export interface Wallet {
  name: string;
  address: string;
  sign(xdr: string): Promise<string>;
}

export async function connectVarial(): Promise<Wallet> {
  if (!(await isConnected()).isConnected) throw new Error("Varial (formerly Freighter) was not found in this browser");
  const access = await requestAccess();
  if (access.error) throw new Error(access.error.message);
  const net = await getNetworkDetails();
  if (net.error) throw new Error(net.error.message);
  if (net.networkPassphrase !== Networks.TESTNET) throw new Error("switch Varial to Test Net, then connect again");
  const address = access.address;
  return {
    name: "Varial",
    address,
    async sign(xdr) {
      const r = await signTransaction(xdr, { networkPassphrase: Networks.TESTNET, address });
      if (r.error) throw new Error(r.error.message);
      return r.signedTxXdr;
    },
  };
}

const CHAIN = "stellar:testnet";

/** `showUri` gets the pairing link to draw as a QR code (or open directly on the phone itself). */
export async function connectWalletConnect(projectId: string, showUri: (uri: string) => void): Promise<Wallet> {
  const { default: SignClient } = await import("@walletconnect/sign-client");
  const client = await SignClient.init({
    projectId,
    metadata: { name: "Warden Allowance", description: "Spending limits for agents", url: location.origin, icons: [] },
  });
  const { uri, approval } = await client.connect({
    requiredNamespaces: { stellar: { chains: [CHAIN], methods: ["stellar_signXDR"], events: [] } },
  });
  if (!uri) throw new Error("WalletConnect gave no pairing link");
  showUri(uri);
  const session = await approval();
  const address = session.namespaces.stellar?.accounts[0]?.split(":")[2];
  if (!address) throw new Error("the wallet shared no testnet account");
  return {
    name: "LOBSTR",
    address,
    async sign(xdr) {
      const r = await client.request<{ signedXDR: string }>({
        topic: session.topic,
        chainId: CHAIN,
        request: { method: "stellar_signXDR", params: { xdr } },
      });
      return r.signedXDR;
    },
  };
}
