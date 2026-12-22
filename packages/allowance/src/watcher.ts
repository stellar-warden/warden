import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { Address, scValToNative, xdr } from "@stellar/stellar-sdk";
import { rpcCall } from "@stellar-warden/recorder";
import { safeCall, type Callbacks } from "./agent.js";

/** A decoded on-chain event the watcher cares about. */
export type ChainEvent =
  | { id: string; ledger: number; type: "spending_limit_enforced"; ruleId: number; totalSpentInPeriod: string }
  | { id: string; ledger: number; type: "spending_limit_changed"; ruleId: number; spendingLimit: string }
  | { id: string; ledger: number; type: "context_rule_removed"; ruleId: number };

export interface EventBatch {
  events: ChainEvent[];
  cursor: string;
  latestLedger: number;
  /** True when the RPC no longer holds events we have not read (retention gap). */
  gap?: boolean;
}

export interface EventSource {
  getEvents(cursor?: string): Promise<EventBatch>;
}

export interface EventStore {
  getCursor(): Promise<string | undefined>;
  setCursor(c: string): Promise<void>;
  seen(id: string): Promise<boolean>;
  mark(id: string): Promise<void>;
  unmark(id: string): Promise<void>;
}

export function memoryStore(): EventStore {
  let cursor: string | undefined;
  const seen = new Set<string>();
  return {
    getCursor: async () => cursor,
    setCursor: async (c) => void (cursor = c),
    seen: async (id) => seen.has(id),
    mark: async (id) => void seen.add(id),
    unmark: async (id) => void seen.delete(id),
  };
}

/** A JSON file store, so a restarted watcher neither re-reads events nor repeats callbacks. */
export function fileStore(path: string): EventStore {
  const state: { cursor?: string; seen: string[] } = existsSync(path)
    ? (JSON.parse(readFileSync(path, "utf8")) as { cursor?: string; seen: string[] })
    : { seen: [] };
  const save = () => writeFileSync(path, JSON.stringify(state, null, 2));
  return {
    getCursor: async () => state.cursor,
    setCursor: async (c) => {
      state.cursor = c;
      save();
    },
    seen: async (id) => state.seen.includes(id),
    mark: async (id) => {
      if (!state.seen.includes(id)) state.seen.push(id);
      save();
    },
    unmark: async (id) => {
      state.seen = state.seen.filter((x) => x !== id);
      save();
    },
  };
}

export interface WatcherOptions {
  source: EventSource;
  ruleId: number;
  store: EventStore;
  callbacks: Callbacks;
  /** The rolling cap, to turn spent amounts into percentages. Updated by `spending_limit_changed` events. */
  limit?: string;
  /** Soft-limit thresholds in percent. Default [80]. */
  softPercents?: number[];
  /** The rule's `valid_until`. Enables `onExpired`. */
  validUntil?: number;
  warn?: (msg: string) => void;
}

export function createWatcher(opts: WatcherOptions): { poll(): Promise<void>; start(everyMs: number): () => void } {
  const { source, ruleId, store, callbacks } = opts;
  const percents = [...(opts.softPercents ?? [80])].sort((a, b) => a - b);
  const warn = opts.warn ?? ((m: string) => console.warn(`[warden watcher] ${m}`));
  let limit = opts.limit;

  async function onEnforced(total: string) {
    if (!limit) return;
    for (const pct of percents) {
      const key = `soft:${ruleId}:${pct}`;
      const armed = await store.seen(key);
      const reached = BigInt(total) * 100n >= BigInt(limit) * BigInt(pct);
      if (reached && !armed) {
        await store.mark(key);
        await safeCall(callbacks.onSoftLimit, { percent: pct, spent: total, limit });
      } else if (!reached && armed) {
        await store.unmark(key);
      }
    }
  }

  async function poll() {
    const batch = await source.getEvents(await store.getCursor());
    if (batch.gap) {
      warn("the RPC no longer holds some events since the last poll; limit and revoke events may have been missed (RPC retention is short)");
    }
    for (const ev of batch.events) {
      if (ev.ruleId !== ruleId) continue;
      if (await store.seen(ev.id)) continue;
      await store.mark(ev.id);
      if (ev.type === "spending_limit_changed") limit = ev.spendingLimit;
      else if (ev.type === "spending_limit_enforced") await onEnforced(ev.totalSpentInPeriod);
      else if (ev.type === "context_rule_removed") await safeCall(callbacks.onRevoked, { ruleId });
    }
    await store.setCursor(batch.cursor);

    // OZ refuses a rule only when valid_until < ledger.
    if (opts.validUntil !== undefined && batch.latestLedger > opts.validUntil) {
      const key = `expired:${ruleId}`;
      if (!(await store.seen(key))) {
        await store.mark(key);
        await safeCall(callbacks.onExpired, { ruleId, validUntil: opts.validUntil });
      }
    }
  }

  return {
    poll,
    start(everyMs) {
      let stopped = false;
      const tick = async () => {
        if (stopped) return;
        try {
          await poll();
        } catch (err) {
          warn(`poll failed: ${err instanceof Error ? err.message : String(err)}`);
        }
      };
      const timer = setInterval(tick, everyMs);
      void tick();
      return () => {
        stopped = true;
        clearInterval(timer);
      };
    },
  };
}

/**
 * Soroban RPC `getEvents` source. Checked once against live testnet events: `examples/allowance/check-events.ts`
 * decodes the events of the contracts in `testnet-run.json` and the watcher reports the expected callbacks
 * (see docs/superpowers/notes/2026-12-go-no-go.md). Unit tests exercise it through `EventSource` stubs.
 * Public RPC nodes keep events only for a short window, so the check only works soon after a run.
 */
export function rpcEventSource(opts: {
  rpcUrl: string;
  account: string;
  spendingLimit: string;
  startLedger: number;
}): EventSource {
  const cfg = { rpcUrl: opts.rpcUrl };
  interface RpcEvent {
    id: string;
    ledger: number;
    topic: string[];
    value: string;
  }
  return {
    async getEvents(cursor) {
      const params: Record<string, unknown> = {
        filters: [{ type: "contract", contractIds: [opts.account, opts.spendingLimit] }],
        pagination: { limit: 200, ...(cursor ? { cursor } : {}) },
        ...(cursor ? {} : { startLedger: opts.startLedger }),
      };
      const res = await rpcCall<{ events: RpcEvent[]; cursor?: string; latestLedger: number; oldestLedger?: number }>(cfg, "getEvents", params);
      const events: ChainEvent[] = [];
      for (const e of res.events) {
        const topics = e.topic.map((t) => scValToNative(xdr.ScVal.fromXDR(t, "base64")));
        const name = String(topics[0]);
        const data = scValToNative(xdr.ScVal.fromXDR(e.value, "base64")) as Record<string, unknown> | null;
        if (name === "context_rule_removed") {
          events.push({ id: e.id, ledger: e.ledger, type: "context_rule_removed", ruleId: Number(topics[1]) });
        } else if (name === "spending_limit_enforced" && data && sameAccount(topics[1], opts.account)) {
          events.push({
            id: e.id,
            ledger: e.ledger,
            type: "spending_limit_enforced",
            ruleId: Number(data.context_rule_id),
            totalSpentInPeriod: String(data.total_spent_in_period),
          });
        } else if (name === "spending_limit_changed" && data && sameAccount(topics[1], opts.account)) {
          events.push({
            id: e.id,
            ledger: e.ledger,
            type: "spending_limit_changed",
            ruleId: Number(data.context_rule_id),
            spendingLimit: String(data.spending_limit),
          });
        }
      }
      const gap = !cursor && res.oldestLedger !== undefined && res.oldestLedger > opts.startLedger;
      return { events, cursor: res.cursor ?? cursor ?? "", latestLedger: res.latestLedger, gap };
    },
  };
}

function sameAccount(topic: unknown, account: string): boolean {
  try {
    return typeof topic === "string" ? topic === account : Address.fromScVal(topic as never).toString() === account;
  } catch {
    return false;
  }
}
