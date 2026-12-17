/**
 * Read-only check: can `rpcEventSource` decode the live events of the contracts in testnet-run.json?
 *   pnpm tsx examples/allowance/check-events.ts [lookbackLedgers]
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { getLatestLedger } from "@stellar-warden/recorder";
import { createWatcher, memoryStore, rpcEventSource } from "@stellar-warden/allowance";

const RPC = process.env.WARDEN_RPC_URL ?? "https://soroban-testnet.stellar.org";
const here = dirname(fileURLToPath(import.meta.url));
const run = JSON.parse(readFileSync(resolve(here, "testnet-run.json"), "utf8")) as {
  contracts: { account: string; spendingLimit: string };
};
const lookback = Number(process.argv[2] ?? 10000);
const latest = (await getLatestLedger({ rpcUrl: RPC })).sequence;
const src = rpcEventSource({
  rpcUrl: RPC,
  account: run.contracts.account,
  spendingLimit: run.contracts.spendingLimit,
  startLedger: Math.max(latest - lookback, 1),
});
let cursor: string | undefined;
const all: unknown[] = [];
for (let i = 0; i < 20; i++) {
  const b = await src.getEvents(cursor);
  all.push(...b.events);
  if (b.gap) console.log("gap: the RPC no longer holds events from the start ledger");
  if (b.events.length === 0 || b.cursor === cursor) break;
  cursor = b.cursor;
}
console.log(`decoded ${all.length} events from ${run.contracts.account}`);
for (const e of all) console.log(JSON.stringify(e));

// Run the whole watcher over the same events. The run started with a rolling cap of 2500000 on rule 1,
// raised to 6000000 mid-run, then revoked, so a correct watcher reports one soft limit and one revoke.
const seen: string[] = [];
const watcher = createWatcher({
  source: rpcEventSource({
    rpcUrl: RPC,
    account: run.contracts.account,
    spendingLimit: run.contracts.spendingLimit,
    startLedger: Math.max(latest - lookback, 1),
  }),
  ruleId: 1,
  store: memoryStore(),
  limit: "2500000",
  callbacks: {
    onSoftLimit: (i) => void seen.push(`onSoftLimit ${i.percent}% spent ${i.spent} of ${i.limit}`),
    onRevoked: (i) => void seen.push(`onRevoked rule ${i.ruleId}`),
  },
});
await watcher.poll();
console.log(`watcher callbacks: ${seen.length ? seen.join(" | ") : "none"}`);
const expected = ["onSoftLimit 80% spent 2500000 of 2500000", "onRevoked rule 1"];
const ok = seen.length === expected.length && expected.every((x, i) => seen[i] === x);
console.log(ok ? "OK: watcher callbacks match the run" : "MISMATCH");
process.exit(ok ? 0 : 1);
