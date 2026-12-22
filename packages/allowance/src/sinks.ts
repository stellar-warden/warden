import { createHmac } from "node:crypto";
import type { Callbacks } from "./agent.js";

export interface WebhookOptions {
  /** When set, each request carries `x-warden-signature: sha256=<hex hmac of the body>`. */
  secret?: string;
  fetch?: typeof fetch;
  log?: (msg: string) => void;
}

/** POST each callback as JSON `{ type, ... }` to a URL. A delivery failure is logged and swallowed. */
export function webhookSink(url: string, opts: WebhookOptions = {}): Callbacks {
  const doFetch = opts.fetch ?? globalThis.fetch;
  const log = opts.log ?? ((m: string) => console.error(`[warden webhook] ${m}`));

  async function send(payload: Record<string, unknown>): Promise<void> {
    const body = JSON.stringify(payload);
    const headers: Record<string, string> = { "content-type": "application/json" };
    if (opts.secret) headers["x-warden-signature"] = "sha256=" + createHmac("sha256", opts.secret).update(body).digest("hex");
    try {
      const res = await doFetch(url, { method: "POST", headers, body });
      if (!res.ok) log(`${url} answered ${res.status} for ${String(payload.type)}`);
    } catch (err) {
      log(`delivery of ${String(payload.type)} to ${url} failed: ${err instanceof Error ? err.message : String(err)}`);
    }
  }

  return {
    onLimitReached: (e) => send({ type: "limit_reached", refusal: e.refusal, raise: e.raise }),
    onSoftLimit: (e) => send({ type: "soft_limit", ...e }),
    onRevoked: (e) => send({ type: "revoked", ...e }),
    onExpired: (e) => send({ type: "expired", ...e }),
  };
}

/** One readable line per event. */
export function consoleSink(print: (line: string) => void = console.log): Callbacks {
  return {
    onLimitReached: (e) =>
      print(`limit reached: ${e.refusal.reason}${e.refusal.attempted ? ` (tried ${e.refusal.attempted}` : ""}${e.refusal.limit ? `, limit ${e.refusal.limit}` : ""}${e.refusal.attempted ? ")" : ""}`),
    onSoftLimit: (e) => print(`soft limit: ${e.percent}% used (${e.spent} of ${e.limit})`),
    onRevoked: (e) => print(`revoked: rule ${e.ruleId}`),
    onExpired: (e) => print(`expired: rule ${e.ruleId} ended at ledger ${e.validUntil}`),
  };
}
