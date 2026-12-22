/**
 * Passkey owner on Stellar TESTNET: OZ v0.8 account owned by a P-256 passkey through OZ's webauthn
 * verifier. The authenticator here is a software one (node crypto), so this proves the contracts accept
 * what `webauthnSmartAccountSigner` builds; it does not exercise a browser or a hardware key.
 *
 *   WARDEN_OZ_WASM_DIR=<oz target/wasm32v1-none/release> pnpm tsx examples/allowance/testnet-passkey.ts
 */
import { execFileSync } from "node:child_process";
import { createHash, generateKeyPairSync, randomBytes, sign as nodeSign } from "node:crypto";
import { writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, nativeToScVal } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema } from "@stellar-warden/core";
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
} from "@stellar-warden/allowance";

const RPC = process.env.WARDEN_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const HERE = dirname(fileURLToPath(import.meta.url));
const ozDir = process.env.WARDEN_OZ_WASM_DIR;
if (!ozDir) throw new Error("set WARDEN_OZ_WASM_DIR to the directory holding OZ's built example wasms");

const fee = Keypair.random();
const agentKey = Keypair.random();
const stellar = (args: string[]) => {
  const sep = args.indexOf("--");
  const net = ["--network", "testnet"];
  const full = sep < 0 ? [...args, ...net] : [...args.slice(0, sep), ...net, ...args.slice(sep)];
  return execFileSync("stellar", full, { env: { ...process.env, STELLAR_ACCOUNT: fee.secret() }, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] }).trim();
};
const deploy = (wasm: string, ctor: string[] = []) =>
  stellar(["contract", "deploy", "--wasm", wasm, ...(ctor.length ? ["--", ...ctor] : [])]).split("\n").pop()!;

// Software passkey: P-256 key, user-present and user-verified flags set.
const { privateKey, publicKey } = generateKeyPairSync("ec", { namedCurve: "prime256v1" });
const jwk = publicKey.export({ format: "jwk" });
const keyData = Buffer.concat([Buffer.from([4]), Buffer.from(jwk.x!, "base64url"), Buffer.from(jwk.y!, "base64url"), randomBytes(16)]);
const assert = async (challenge: Buffer) => {
  const clientDataJSON = Buffer.from(JSON.stringify({ type: "webauthn.get", challenge: challenge.toString("base64url"), origin: "http://localhost" }));
  const authenticatorData = Buffer.concat([createHash("sha256").update("localhost").digest(), Buffer.from([0x05, 0, 0, 0, 1])]);
  const message = Buffer.concat([authenticatorData, createHash("sha256").update(clientDataJSON).digest()]);
  return { authenticatorData, clientDataJSON, signature: nodeSign("sha256", message, privateKey) };
};

const steps: { title: string; ok: boolean; detail: string; hash?: string }[] = [];
const record = (title: string, ok: boolean, detail: string, hash?: string) => {
  steps.push({ title, ok, detail, hash });
  console.log(`[${steps.length}] ${title} -> ${ok ? "ok" : "UNEXPECTED"}: ${detail}${hash ? ` (tx ${hash})` : ""}`);
};

const fb = await fetch(`https://friendbot.stellar.org/?addr=${fee.publicKey()}`);
if (!fb.ok) throw new Error(`friendbot ${fb.status}`);
console.log("deploying…");
const ed25519 = deploy(`${ozDir}/multisig_ed25519_verifier_example.wasm`);
const webauthn = deploy(`${ozDir}/multisig_webauthn_verifier_example.wasm`);
const spendingLimit = deploy(`${ozDir}/multisig_spending_limit_policy_example.wasm`);
const guard = deploy(resolve(HERE, "../../contracts/allowance-guard/target/wasm32v1-none/release/allowance_guard.wasm"));
const account = deploy(`${ozDir}/multisig_account_example.wasm`, [
  "--signers", JSON.stringify([{ External: [webauthn, keyData.toString("hex")] }]), "--policies", "{}",
]);
const token = stellar(["contract", "id", "asset", "--asset", "native"]);
stellar(["contract", "invoke", "--id", token, "--", "transfer", "--from", fee.publicKey(), "--to", account, "--amount", "100000000"]);

const chain = rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE, readSource: fee.publicKey() });
const rpc = rpcFromUrl(RPC);
const ctx: Ctx = { chain, account, source: fee.publicKey(), guard, spendingLimit, verifiers: { ed25519 } };
const base = { rpc, networkPassphrase: PASSPHRASE, account, feeSigner: fee };

let ownerRule = -1;
for (let i = 0; i < 4 && ownerRule < 0; i++) {
  try {
    await chain.read(account, "get_context_rule", [nativeToScVal(i, { type: "u32" })]);
    ownerRule = i;
  } catch { /* next */ }
}
if (ownerRule < 0) throw new Error("owner's Default rule not found");
const ownerSign = webauthnSmartAccountSigner({ ...base, ruleId: ownerRule, verifier: webauthn, keyData, assert });

const spec = AllowanceSpecSchema.parse({
  account,
  agentSigner: { kind: "ed25519", keyId: agentKey.rawPublicKey().toString("hex") },
  token,
  maxPerTx: "1000000",
  durationLedgers: 17280,
  rollingCap: { amount: "2500000", periodLedgers: 17280 },
});
const granted = await chain.submit(await ownerSign((await grant(spec, ctx)).xdr));
let ruleId = -1;
let validUntil = 0;
for (let i = ownerRule + 1; i < ownerRule + 8 && ruleId < 0; i++) {
  try {
    const r = await status(i, ctx);
    if (r.active) { ruleId = i; validUntil = r.expiresAtLedger ?? 0; }
  } catch { /* next */ }
}
record("Owner grants the allowance with a passkey", ruleId >= 0, `rule ${ruleId}`, granted.hash);

const agent = createAgent({ spec, ctx, ruleId, validUntil, signer: ed25519SmartAccountSigner({ ...base, ruleId, verifier: ed25519, signer: agentKey }) });
const paid = await agent.pay(fee.publicKey(), "500000");
record("Agent pays inside the limit", paid.ok, paid.ok ? "paid 500000 stroops" : paid.refusal.reason, paid.ok ? paid.hash : undefined);
const over = await agent.pay(fee.publicKey(), "1500000");
record("Agent is refused over the limit", !over.ok && over.refusal.reason === "over_max_per_tx", over.ok ? "was paid" : over.refusal.reason);

const revoked = await chain.submit(await ownerSign((await revoke(ruleId, ctx)).xdr));
record("Owner revokes with a passkey", true, "rule removed", revoked.hash);
const after = await agent.pay(fee.publicKey(), "1");
record("Agent is refused after revocation", !after.ok && after.refusal.reason === "revoked", after.ok ? "was paid" : after.refusal.reason);

const ok = steps.length === 5 && steps.every((s) => s.ok);
writeFileSync(resolve(HERE, "testnet-passkey-run.json"), JSON.stringify({ network: "testnet", authenticator: "software P-256 (node crypto), not a browser or hardware key", finishedAt: new Date().toISOString(), ok, contracts: { account, webauthn, ed25519, spendingLimit, guard, token }, steps }, null, 2) + "\n");
console.log(`ok=${ok}`);
process.exit(ok ? 0 : 1);
