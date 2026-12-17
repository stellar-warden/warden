/**
 * Warden Allowance demo.
 *
 *   pnpm demo:allowance              offline, deterministic, no network (CI)
 *   pnpm demo:allowance -- --testnet testnet mode: deploys contracts, throwaway keys, writes testnet-run.json
 *                                    (needs WARDEN_OZ_WASM_DIR and the stellar CLI; see examples/allowance/README.md)
 *
 * OFFLINE mode runs the real SDK (grant, raise, revoke, agent.pay, callbacks, signed webhook) against an
 * in-memory chain that applies the reference evaluator. The Rust differential test checks that evaluator
 * against the real contracts; the on-chain proof is the testnet run (examples/allowance/testnet-run.json).
 */
import { pathToFileURL } from "node:url";
import { StrKey } from "@stellar/stellar-sdk";
import { AllowanceSpecSchema, explainAllowance } from "@stellar-warden/core";
import {
  consoleSink,
  createAgent,
  grant,
  raise,
  refusalFromError,
  revoke,
  status,
  webhookSink,
  type Callbacks,
  type Ctx,
} from "@stellar-warden/allowance";
import { startReceiver } from "./receiver.js";
import { SimChain } from "./sim-chain.js";

const id = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const AGENT_KEY = "ab".repeat(32);
const SECRET = "demo-webhook-secret";

export interface DemoStep {
  n: number;
  title: string;
  outcome: string;
}

export async function runOfflineDemo(print: (line: string) => void = console.log): Promise<DemoStep[]> {
  const addrs = { account: id(1), token: id(2), guard: id(3), spendingLimit: id(4), agentKey: AGENT_KEY };
  const chain = new SimChain(addrs);
  const ctx: Ctx = {
    chain,
    account: addrs.account,
    source: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 8)),
    guard: addrs.guard,
    spendingLimit: addrs.spendingLimit,
    verifiers: { ed25519: id(5) },
  };
  const receiver = await startReceiver(SECRET);
  const steps: DemoStep[] = [];
  // Callbacks fire while a step runs, so the title is printed first and the outcome after them.
  let open: { n: number; title: string } | undefined;
  const begin = (title: string) => {
    open = { n: steps.length + 1, title };
    print(`[${String(open.n).padStart(2, "0")}] ${title}`);
  };
  const done = (outcome: string) => {
    steps.push({ n: open!.n, title: open!.title, outcome });
    print(`     -> ${outcome}`);
  };

  const hook = webhookSink(receiver.url, { secret: SECRET });
  const log = consoleSink((l) => print(`     callback: ${l}`));
  const callbacks: Callbacks = {
    onLimitReached: async (e) => {
      await log.onLimitReached?.(e);
      await hook.onLimitReached?.(e);
    },
    onRevoked: async (e) => {
      await log.onRevoked?.(e);
      await hook.onRevoked?.(e);
    },
    onExpired: async (e) => {
      await log.onExpired?.(e);
      await hook.onExpired?.(e);
    },
    onSoftLimit: async (e) => {
      await log.onSoftLimit?.(e);
      await hook.onSoftLimit?.(e);
    },
  };

  try {
    const payee = StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 9));
    const spec = AllowanceSpecSchema.parse({
      account: addrs.account,
      agentSigner: { kind: "ed25519", keyId: AGENT_KEY },
      token: addrs.token,
      maxPerTx: "100",
      durationLedgers: 17280 * 7,
      rollingCap: { amount: "250", periodLedgers: 17280 },
    });
    print(explainAllowance(spec));
    print("");

    const run = async (title: string, fn: () => Promise<string>) => {
      begin(title);
      done(await fn());
    };
    const show = (r: { ok: true; hash: string } | { ok: false; refusal: { reason: string; code?: number } }) =>
      r.ok ? `permitted, tx ${r.hash}` : `refused: ${r.refusal.reason}${r.refusal.code ? ` (code ${r.refusal.code})` : ""}`;
    const expectOk = (r: { ok: boolean }, text: string) => (r.ok ? text : `UNEXPECTED ${text}`);

    // 1. owner grants
    let ruleId = 0;
    let validUntil = 0;
    await run("Owner grants the agent an allowance (one signature on the owner's own account)", async () => {
      const g = await grant(spec, ctx);
      chain.ownerSigns(g.xdr);
      ruleId = [...chain.rules.keys()][0]!;
      validUntil = chain.rules.get(ruleId)!.validUntil;
      return `rule ${ruleId} active until ledger ${validUntil}`;
    });

    const signer = async (x: string) => `${x}:agent`;
    const agent = createAgent({ spec, ctx, signer, callbacks, ruleId, validUntil });

    await run("Agent pays 50 (within every limit)", async () => {
      const r = await agent.pay(payee, "50");
      return r.ok ? show(r) : `UNEXPECTED ${show(r)}`;
    });

    await run("Agent tries to pay 150 (max per transaction is 100)", async () => {
      const r = await agent.pay(payee, "150");
      return r.ok ? "UNEXPECTED permit" : show(r);
    });

    await run("Agent spends the rest of the day's cap of 250 (100 + 100), then tries 1 more", async () => {
      await agent.pay(payee, "100");
      await agent.pay(payee, "100");
      const r = await agent.pay(payee, "1");
      return r.ok ? "UNEXPECTED permit" : `${show(r)}; spent ${r.refusal.spent} of ${r.refusal.limit}`;
    });

    await run("Agent calls approve on the same token to give itself spending power", async () => {
      const tx = await chain.buildUnsigned(ctx.source, addrs.token, "approve", []);
      const sim = await chain.simulate(`${tx}:agent`);
      return `refused: ${refusalFromError(new Error(sim.error ?? "")).reason} (raw call, bypassing the SDK; still refused on-chain, no callback by design)`;
    });

    await run("Agent calls add_context_rule on the owner's account to widen its own rule", async () => {
      const tx = await chain.buildUnsigned(ctx.source, addrs.account, "add_context_rule", []);
      const sim = await chain.simulate(`${tx}:agent`);
      return `refused: no rule covers it (code ${refusalFromError(new Error(sim.error ?? "")).code})`;
    });

    // The limit callback carried a ready-to-sign proposal; here the owner signs the same kind of change.
    await run("Owner raises the limits (one signature per change)", async () => {
      const proposal = await raise(ruleId, { maxPerTx: "200", rollingCapAmount: "600" }, ctx);
      for (const x of proposal.xdrs) chain.ownerSigns(x);
      return proposal.summary;
    });

    const raised = { ...spec, maxPerTx: "200", rollingCap: { amount: "600", periodLedgers: 17280 } };
    const agent2 = createAgent({ spec: raised, ctx, signer, callbacks, ruleId, validUntil });
    await run("Agent pays 150 again", async () => {
      const r = await agent2.pay(payee, "150");
      return expectOk(r, show(r));
    });

    await run("Owner revokes the allowance", async () => {
      const st = await status(ruleId, ctx);
      chain.ownerSigns((await revoke(ruleId, ctx)).xdr);
      return `${st.spent} of ${st.limit} had been used; rule removed`;
    });

    await run("Agent tries to pay after revocation", async () => {
      const r = await agent2.pay(payee, "5");
      return r.ok ? "UNEXPECTED permit" : show(r);
    });

    // webhook proof
    await new Promise((res) => setTimeout(res, 50));
    const types = receiver.received.map((x) => `${String(x.body.type)}${x.verified ? " (signature ok)" : " (BAD SIGNATURE)"}`);
    print(`\nwebhook receiver got ${receiver.received.length} signed events: ${types.join(", ")}`);
    print(`(offline mode: limits applied by the reference evaluator, not a chain. See examples/allowance/README.md.)`);
    if (receiver.received.some((x) => !x.verified)) throw new Error("a webhook arrived with a bad signature");
  } finally {
    await receiver.close();
  }
  return steps;
}

const isMain = process.argv[1] !== undefined && import.meta.url === pathToFileURL(process.argv[1]).href;
if (isMain) {
  if (process.argv.includes("--testnet")) {
    // Testnet mode deploys contracts and sends transactions with throwaway keys; see testnet.ts.
    import("./testnet.js").then(({ runTestnet }) =>
      runTestnet().then((r) => process.exit(r.ok ? 0 : 1)),
    ).catch((err) => {
      console.error(err instanceof Error ? err.message : err);
      process.exit(1);
    });
  } else {
    runOfflineDemo().then(
      (steps) => process.exit(steps.length === 10 && steps.every((s) => !s.outcome.startsWith("UNEXPECTED")) ? 0 : 1),
      (err) => {
        console.error(err instanceof Error ? err.message : err);
        process.exit(1);
      },
    );
  }
}
