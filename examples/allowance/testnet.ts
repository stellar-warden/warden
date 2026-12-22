/**
 * Warden Allowance on Stellar TESTNET: deploys OZ's account, Ed25519 verifier and spending_limit policy
 * plus Warden's allowance-guard, then runs the 15-step flow with throwaway keys and records every result.
 *
 *   WARDEN_OZ_WASM_DIR=<oz target/wasm32v1-none/release> pnpm demo:allowance -- --testnet
 *
 * Throwaway keys only, generated per run and never written to disk. Native XLM stands in for USDC.
 */
import { execFileSync } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Keypair, Networks, StrKey } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema, explainAllowance } from "@stellar-warden/core";
import {
  createAgent,
  ed25519SmartAccountSigner,
  grant,
  raise,
  refusalFromError,
  revoke,
  rpcChain,
  rpcFromUrl,
  status,
  webhookSink,
  consoleSink,
  type Callbacks,
  type Ctx,
} from "@stellar-warden/allowance";
import { startReceiver } from "./receiver.js";

const RPC = process.env.WARDEN_RPC_URL ?? "https://soroban-testnet.stellar.org";
const PASSPHRASE = Networks.TESTNET;
const HERE = dirname(fileURLToPath(import.meta.url));
const GUARD_WASM = resolve(HERE, "../../contracts/allowance-guard/target/wasm32v1-none/release/allowance_guard.wasm");

interface Result {
  n: number;
  title: string;
  outcome: "permitted" | "refused" | "done" | "unexpected";
  detail: string;
  hash?: string;
}

function cli(args: string[], secret: string): string {
  const sep = args.indexOf("--");
  const full = sep < 0 ? [...args, "--network", "testnet"] : [...args.slice(0, sep), "--network", "testnet", ...args.slice(sep)];
  return execFileSync("stellar", full, {
    env: { ...process.env, STELLAR_ACCOUNT: secret },
    encoding: "utf8",
    stdio: ["ignore", "pipe", "pipe"],
  }).trim();
}

const deploy = (wasm: string, secret: string, ctorArgs: string[] = []) =>
  cli(["contract", "deploy", "--wasm", wasm, ...(ctorArgs.length ? ["--", ...ctorArgs] : [])], secret)
    .split("\n")
    .pop()!;

export async function runTestnet(print: (l: string) => void = console.log): Promise<{ ok: boolean; file: string }> {
  const ozDir = process.env.WARDEN_OZ_WASM_DIR;
  if (!ozDir) throw new Error("set WARDEN_OZ_WASM_DIR to the directory holding OZ's built example wasms");
  const results: Result[] = [];
  const run: Record<string, unknown> = { network: "testnet", rpc: RPC, startedAt: new Date().toISOString() };
  const fee = Keypair.random();
  const owner = Keypair.random();
  const agentKey = Keypair.random();
  // A second funded account the owner adds to the allowlist later in the run.
  const friend = Keypair.random();

  print("funding the fee payer with friendbot…");
  const fb = await fetch(`https://friendbot.stellar.org/?addr=${fee.publicKey()}`);
  if (!fb.ok) throw new Error(`friendbot ${fb.status}`);
  const fb2 = await fetch(`https://friendbot.stellar.org/?addr=${friend.publicKey()}`);
  if (!fb2.ok) throw new Error(`friendbot ${fb2.status}`);

  print("deploying verifier, spending_limit policy and allowance-guard…");
  const verifier = deploy(`${ozDir}/multisig_ed25519_verifier_example.wasm`, fee.secret());
  const spendingLimit = deploy(`${ozDir}/multisig_spending_limit_policy_example.wasm`, fee.secret());
  const guard = deploy(GUARD_WASM, fee.secret());
  const ownerSigner = JSON.stringify([{ External: [verifier, owner.rawPublicKey().toString("hex")] }]);
  print("deploying the OZ v0.8 smart account (owner = Ed25519 External signer)…");
  const account = deploy(`${ozDir}/multisig_account_example.wasm`, fee.secret(), ["--signers", ownerSigner, "--policies", "{}"]);
  const token = cli(["contract", "id", "asset", "--asset", "native"], fee.secret());
  Object.assign(run, { contracts: { account, verifier, spendingLimit, guard, token } });
  print(`account ${account}`);

  print("funding the account with 500 XLM…");
  cli(["contract", "invoke", "--id", token, "--", "transfer", "--from", fee.publicKey(), "--to", account, "--amount", "5000000000"], fee.secret());

  const chain = rpcChain({ rpcUrl: RPC, networkPassphrase: PASSPHRASE, readSource: fee.publicKey() });
  const rpc = rpcFromUrl(RPC);
  const ctx: Ctx = { chain, account, source: fee.publicKey(), guard, spendingLimit, verifiers: { ed25519: verifier } };
  const signAs = (key: Keypair, ruleId: number) =>
    ed25519SmartAccountSigner({ rpc, networkPassphrase: PASSPHRASE, account, ruleId, verifier, signer: key, feeSigner: fee });

  // The constructor's Default rule is the owner's. Find its id.
  let ownerRule = -1;
  let lastErr = "";
  for (let i = 0; i < 4 && ownerRule < 0; i++) {
    try {
      await chain.read(account, "get_context_rule", [(await import("@stellar/stellar-sdk")).nativeToScVal(i, { type: "u32" })]);
      ownerRule = i;
    } catch (err) {
      lastErr = err instanceof Error ? err.message.split("\n")[0] : String(err);
    }
  }
  if (ownerRule < 0) throw new Error(`could not find the owner's Default rule (${lastErr})`);
  run.ownerRuleId = ownerRule;
  const ownerSign = signAs(owner, ownerRule);
  const ownerSubmit = async (unsigned: string) => (await chain.submit(await ownerSign(unsigned))).hash;

  const receiver = await startReceiver("testnet-secret");
  const hook = webhookSink(receiver.url, { secret: "testnet-secret" });
  const log = consoleSink((l) => print(`     callback: ${l}`));
  const both = (k: keyof Callbacks) => async (e: never) => {
    await (log[k] as ((e: never) => unknown) | undefined)?.(e);
    await (hook[k] as ((e: never) => unknown) | undefined)?.(e);
  };
  const callbacks: Callbacks = { onLimitReached: both("onLimitReached"), onRevoked: both("onRevoked"), onExpired: both("onExpired"), onSoftLimit: both("onSoftLimit") };

  const begin = (title: string) => print(`[${String(results.length + 1).padStart(2, "0")}] ${title}`);
  const record = (title: string, outcome: Result["outcome"], detail: string, hash?: string) => {
    results.push({ n: results.length + 1, title, outcome, detail, hash });
    print(`     -> ${outcome}: ${detail}${hash ? ` (tx ${hash})` : ""}`);
  };

  try {
    const spec = AllowanceSpecSchema.parse({
      account,
      agentSigner: { kind: "ed25519", keyId: agentKey.rawPublicKey().toString("hex") },
      token,
      maxPerTx: "1000000",
      durationLedgers: 17280 * 7,
      rollingCap: { amount: "2500000", periodLedgers: 17280 },
      payees: [fee.publicKey()],
    });
    print(explainAllowance(spec));

    begin("Owner grants the agent an allowance");
    const g = await grant(spec, ctx);
    const grantHash = await ownerSubmit(g.xdr);
    let ruleId = -1;
    let validUntil = 0;
    for (let i = ownerRule + 1; i < ownerRule + 8 && ruleId < 0; i++) {
      try {
        const r = await status(i, ctx);
        if (r.active) {
          ruleId = i;
          validUntil = r.expiresAtLedger ?? 0;
        }
      } catch {
        /* next */
      }
    }
    if (ruleId < 0) throw new Error("grant submitted but the new rule was not found");
    record("Owner grants the agent an allowance", "done", `rule ${ruleId}, valid until ledger ${validUntil}`, grantHash);
    run.ruleId = ruleId;

    const payee = fee.publicKey();
    const agent = createAgent({ spec, ctx, signer: signAs(agentKey, ruleId), callbacks, ruleId, validUntil });
    const showRefusal = (r: { ok: false; refusal: { reason: string; code?: number; message?: string } }) =>
      `${r.refusal.reason}${r.refusal.code ? ` (contract error #${r.refusal.code})` : ""}${r.refusal.message ? `: ${r.refusal.message}` : ""}`;
    // `expected` is the refusal reason a correct run produces; a different reason is recorded as unexpected.
    const pay = async (title: string, amount: string, expected: "permit" | string, a = agent, to = payee) => {
      begin(title);
      const r = await a.pay(to, amount);
      if (r.ok) record(title, expected === "permit" ? "permitted" : "unexpected", `paid ${amount} stroops`, r.hash);
      else record(title, r.refusal.reason === expected ? "refused" : "unexpected", showRefusal(r));
    };

    await pay("Agent pays 500000 stroops (within every limit)", "500000", "permit");
    // Early on purpose: once the daily cap is full, `spending_limit` refuses first and hides the guard.
    await pay("Agent tries to pay an address that is not on the allowlist", "100000", "payee_not_allowed", agent, friend.publicKey());
    await pay("Agent tries 1500000 (max per transaction is 1000000)", "1500000", "over_max_per_tx");
    await pay("Agent pays 1000000 (at the max)", "1000000", "permit");
    await pay("Agent pays 1000000 (reaches the daily cap of 2500000)", "1000000", "permit");
    await pay("Agent tries 1 more stroop over the daily cap", "1", "over_rolling_cap");

    // raw attempts, bypassing the SDK
    const attempt = async (title: string, contract: string, fn: string, args: import("@stellar/stellar-sdk").xdr.ScVal[], key: Keypair, rule: number, expectCodes: number[]) => {
      begin(title);
      try {
        const unsigned = await chain.buildUnsigned(fee.publicKey(), contract, fn, args);
        const signed = await signAs(key, rule)(unsigned);
        const sent = await chain.submit(signed);
        record(title, "unexpected", "the call was accepted", sent.hash);
      } catch (err) {
        const r = refusalFromError(err);
        record(title, r.code !== undefined && expectCodes.includes(r.code) ? "refused" : "unexpected", `${r.reason}${r.code ? ` (contract error #${r.code})` : ""}${r.message ? `: ${r.message}` : ""}`);
      }
    };
    const { Address, nativeToScVal } = await import("@stellar/stellar-sdk");
    await attempt(
      "Agent calls approve on the token to give itself spending power",
      token,
      "approve",
      [new Address(account).toScVal(), new Address(fee.publicKey()).toScVal(), nativeToScVal(9_000_000_000n, { type: "i128" }), nativeToScVal((await chain.latestLedger()) + 1000, { type: "u32" })],
      agentKey,
      ruleId,
      [3223, 4306],
    );
    await attempt(
      "Agent calls remove_context_rule on the account, using its own rule",
      account,
      "remove_context_rule",
      [nativeToScVal(ownerRule, { type: "u32" })],
      agentKey,
      ruleId,
      [3002],
    );
    await attempt(
      "Agent tries to use the owner's Default rule",
      account,
      "remove_context_rule",
      [nativeToScVal(ownerRule, { type: "u32" })],
      agentKey,
      ownerRule,
      [3002],
    );

    begin("Owner raises the limits and adds a payee");
    const proposal = await raise(ruleId, { maxPerTx: "2000000", rollingCapAmount: "6000000", payees: [payee, friend.publicKey()] }, ctx);
    const hashes: string[] = [];
    for (const x of proposal.xdrs) hashes.push(await ownerSubmit(x));
    record("Owner raises the limits and adds a payee", "done", proposal.summary, hashes.join(","));

    const raised = createAgent({
      spec: { ...spec, maxPerTx: "2000000", rollingCap: { amount: "6000000", periodLedgers: 17280 }, payees: [payee, friend.publicKey()] },
      ctx, signer: signAs(agentKey, ruleId), callbacks, ruleId, validUntil,
    });
    await pay("Agent pays 1500000 again", "1500000", "permit", raised);
    await pay("Agent pays the newly allowed payee", "100000", "permit", raised, friend.publicKey());

    begin("Owner revokes the allowance");
    const rv = await revoke(ruleId, ctx);
    record("Owner revokes the allowance", "done", "rule removed", await ownerSubmit(rv.xdr));
    await pay("Agent tries to pay after revocation", "1", "revoked", raised);

    await new Promise((r) => setTimeout(r, 200));
    run.webhooksReceived = receiver.received.map((x) => ({ type: x.body.type, signatureVerified: x.verified }));
  } finally {
    await receiver.close();
  }

  const ok = results.every((r) => r.outcome !== "unexpected") && results.length === 15;
  Object.assign(run, { finishedAt: new Date().toISOString(), ok, results });
  const file = resolve(HERE, "testnet-run.json");
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, JSON.stringify(run, null, 2) + "\n");
  print(`wrote ${file} (ok=${ok})`);
  void StrKey;
  return { ok, file };
}
