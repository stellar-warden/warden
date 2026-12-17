import { createHmac, timingSafeEqual } from "node:crypto";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

export interface Received {
  verified: boolean;
  body: Record<string, unknown>;
}

/** A local webhook receiver that checks the HMAC signature and keeps what it receives. */
export async function startReceiver(secret: string): Promise<{ url: string; received: Received[]; close(): Promise<void> }> {
  const received: Received[] = [];
  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      const want = "sha256=" + createHmac("sha256", secret).update(body).digest("hex");
      const got = String(req.headers["x-warden-signature"] ?? "");
      const verified = got.length === want.length && timingSafeEqual(Buffer.from(got), Buffer.from(want));
      received.push({ verified, body: JSON.parse(body) as Record<string, unknown> });
      res.statusCode = verified ? 200 : 401;
      res.end(verified ? "ok" : "bad signature");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/hook`,
    received,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}
