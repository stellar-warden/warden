import { createHmac } from "node:crypto";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import { consoleSink, createWatcher, fileStore, memoryStore, webhookSink, type ChainEvent, type EventSource } from "../index.js";

function source(batches: ChainEvent[][], latestLedger = 10_000): EventSource & { polls: number } {
  const s = {
    polls: 0,
    async getEvents() {
      const events = batches[Math.min(s.polls, batches.length - 1)] ?? [];
      s.polls += 1;
      return { events: s.polls > batches.length ? [] : events, cursor: `c${s.polls}`, latestLedger, gap: false };
    },
  };
  return s;
}

const enforced = (id: string, total: string, ledger = 9_000): ChainEvent => ({
  id,
  ledger,
  type: "spending_limit_enforced",
  ruleId: 7,
  totalSpentInPeriod: total,
});

describe("watcher", () => {
  it("soft_limit_fires_once_per_threshold", async () => {
    const onSoftLimit = vi.fn();
    const src = source([[enforced("e1", "200")], [enforced("e2", "220")]]);
    const w = createWatcher({ source: src, ruleId: 7, limit: "250", softPercents: [80], store: memoryStore(), callbacks: { onSoftLimit } });
    await w.poll();
    expect(onSoftLimit).toHaveBeenCalledTimes(1);
    expect(onSoftLimit).toHaveBeenCalledWith({ percent: 80, spent: "200", limit: "250" });
    await w.poll();
    expect(onSoftLimit).toHaveBeenCalledTimes(1);
  });

  it("soft_limit_rearms_after_the_window_empties", async () => {
    const onSoftLimit = vi.fn();
    const src = source([[enforced("e1", "210")], [enforced("e2", "20")], [enforced("e3", "205")]]);
    const w = createWatcher({ source: src, ruleId: 7, limit: "250", softPercents: [80], store: memoryStore(), callbacks: { onSoftLimit } });
    await w.poll();
    await w.poll();
    await w.poll();
    expect(onSoftLimit).toHaveBeenCalledTimes(2);
  });

  it("limit_change_event_updates_the_denominator", async () => {
    const onSoftLimit = vi.fn();
    const changed: ChainEvent = { id: "c1", ledger: 8_900, type: "spending_limit_changed", ruleId: 7, spendingLimit: "1000" };
    const src = source([[changed, enforced("e1", "200")]]);
    const w = createWatcher({ source: src, ruleId: 7, limit: "250", softPercents: [80], store: memoryStore(), callbacks: { onSoftLimit } });
    await w.poll();
    expect(onSoftLimit).not.toHaveBeenCalled(); // 200 of 1000 is 20%
  });

  it("restart_does_not_duplicate_callbacks", async () => {
    const store = memoryStore();
    const onSoftLimit = vi.fn();
    const events = [[enforced("e1", "230")]];
    await createWatcher({ source: source(events), ruleId: 7, limit: "250", softPercents: [80], store, callbacks: { onSoftLimit } }).poll();
    // new process, same store, RPC replays the same events
    await createWatcher({ source: source(events), ruleId: 7, limit: "250", softPercents: [80], store, callbacks: { onSoftLimit } }).poll();
    expect(onSoftLimit).toHaveBeenCalledTimes(1);
  });

  it("restart_with_a_new_event_does_not_refire_an_armed_threshold", async () => {
    const store = memoryStore();
    const onSoftLimit = vi.fn();
    await createWatcher({ source: source([[enforced("e1", "230")]]), ruleId: 7, limit: "250", softPercents: [80], store, callbacks: { onSoftLimit } }).poll();
    await createWatcher({ source: source([[enforced("e2", "240")]]), ruleId: 7, limit: "250", softPercents: [80], store, callbacks: { onSoftLimit } }).poll();
    expect(onSoftLimit).toHaveBeenCalledTimes(1);
  });

  it("rule_removed_event_fires_onRevoked", async () => {
    const onRevoked = vi.fn();
    const removed: ChainEvent = { id: "r1", ledger: 9_500, type: "context_rule_removed", ruleId: 7 };
    const other: ChainEvent = { id: "r2", ledger: 9_501, type: "context_rule_removed", ruleId: 8 };
    await createWatcher({ source: source([[other, removed]]), ruleId: 7, store: memoryStore(), callbacks: { onRevoked } }).poll();
    expect(onRevoked).toHaveBeenCalledTimes(1);
    expect(onRevoked).toHaveBeenCalledWith({ ruleId: 7 });
  });

  it("expiry_fires_onExpired_when_ledger_passes_valid_until", async () => {
    const onExpired = vi.fn();
    const store = memoryStore();
    const at = (ledger: number) =>
      createWatcher({ source: source([[]], ledger), ruleId: 7, validUntil: 10_500, store, callbacks: { onExpired } });
    await at(10_500).poll();
    expect(onExpired).not.toHaveBeenCalled();
    await at(10_501).poll();
    expect(onExpired).toHaveBeenCalledWith({ ruleId: 7, validUntil: 10_500 });
    await at(10_900).poll();
    expect(onExpired).toHaveBeenCalledTimes(1);
  });

  it("a_throwing_callback_does_not_stop_the_poll", async () => {
    const onRevoked = vi.fn(() => {
      throw new Error("x");
    });
    const onSoftLimit = vi.fn();
    const removed: ChainEvent = { id: "r1", ledger: 9_500, type: "context_rule_removed", ruleId: 7 };
    await createWatcher({
      source: source([[removed, enforced("e1", "240")]]),
      ruleId: 7,
      limit: "250",
      softPercents: [80],
      store: memoryStore(),
      callbacks: { onRevoked, onSoftLimit },
    }).poll();
    expect(onSoftLimit).toHaveBeenCalledTimes(1);
  });

  it("a_gap_in_events_is_reported_not_skipped", async () => {
    const warn = vi.fn();
    const src: EventSource = { getEvents: async () => ({ events: [], cursor: "c", latestLedger: 1, gap: true }) };
    await createWatcher({ source: src, ruleId: 7, store: memoryStore(), callbacks: {}, warn }).poll();
    expect(warn).toHaveBeenCalledWith(expect.stringMatching(/missed|gap|retention/i));
  });

  it("file_store_persists_between_instances", async () => {
    const path = join(mkdtempSync(join(tmpdir(), "warden-store-")), "state.json");
    const a = fileStore(path);
    await a.mark("x");
    await a.setCursor("cur");
    const b = fileStore(path);
    expect(await b.seen("x")).toBe(true);
    expect(await b.getCursor()).toBe("cur");
    expect(JSON.parse(readFileSync(path, "utf8")).cursor).toBe("cur");
  });
});

describe("sinks", () => {
  it("webhook_sink_signs_body", async () => {
    const seen: { url: string; init: RequestInit }[] = [];
    const fetchStub = (async (url: string, init: RequestInit) => {
      seen.push({ url, init });
      return new Response("ok");
    }) as unknown as typeof fetch;
    const sink = webhookSink("http://localhost:9/hook", { secret: "s3cret", fetch: fetchStub });
    await sink.onRevoked!({ ruleId: 7 });
    expect(seen).toHaveLength(1);
    const body = seen[0]!.init.body as string;
    expect(JSON.parse(body)).toEqual({ type: "revoked", ruleId: 7 });
    const sig = (seen[0]!.init.headers as Record<string, string>)["x-warden-signature"];
    expect(sig).toBe("sha256=" + createHmac("sha256", "s3cret").update(body).digest("hex"));
  });

  it("webhook_sink_without_secret_sends_no_signature", async () => {
    let headers: Record<string, string> = {};
    const fetchStub = (async (_u: string, init: RequestInit) => {
      headers = init.headers as Record<string, string>;
      return new Response("ok");
    }) as unknown as typeof fetch;
    await webhookSink("http://x", { fetch: fetchStub }).onExpired!({ ruleId: 1, validUntil: 5 });
    expect(headers["x-warden-signature"]).toBeUndefined();
  });

  it("webhook_sink_failure_is_swallowed_and_logged", async () => {
    const log = vi.fn();
    const fetchStub = (async () => {
      throw new Error("ECONNREFUSED");
    }) as unknown as typeof fetch;
    const sink = webhookSink("http://x", { fetch: fetchStub, log });
    await expect(sink.onLimitReached!({ refusal: { reason: "over_max_per_tx", attempted: "5" } })).resolves.toBeUndefined();
    expect(log).toHaveBeenCalledWith(expect.stringContaining("ECONNREFUSED"));
  });

  it("webhook_sink_serialises_a_limit_event", async () => {
    let body = "";
    const fetchStub = (async (_u: string, init: RequestInit) => {
      body = init.body as string;
      return new Response("ok");
    }) as unknown as typeof fetch;
    await webhookSink("http://x", { fetch: fetchStub }).onLimitReached!({
      refusal: { reason: "over_rolling_cap", code: 3221, attempted: "50", limit: "250", spent: "240" },
      raise: { xdrs: ["AAAA"], summary: "raise" },
    });
    expect(JSON.parse(body)).toMatchObject({ type: "limit_reached", refusal: { reason: "over_rolling_cap" }, raise: { summary: "raise" } });
  });

  it("console_sink_prints_one_line_per_event", async () => {
    const lines: string[] = [];
    const sink = consoleSink((l) => lines.push(l));
    await sink.onSoftLimit!({ percent: 80, spent: "200", limit: "250" });
    await sink.onRevoked!({ ruleId: 7 });
    expect(lines).toHaveLength(2);
    expect(lines[0]).toMatch(/80%/);
  });
});
