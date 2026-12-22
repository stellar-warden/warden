import { StrKey, scValToNative, type xdr } from "@stellar/stellar-sdk";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { describe, expect, it } from "vitest";
import type { Chain, Ctx } from "@stellar-warden/allowance";
import { registerAllowTools } from "../allow-tools.js";

const id = (n: number) => StrKey.encodeContract(Buffer.alloc(32, n));
const builds: { fn: string; args: unknown[] }[] = [];
const chain: Chain = {
  latestLedger: async () => 10_000,
  buildUnsigned: async (_s: string, _c: string, fn: string, args: xdr.ScVal[]) => {
    builds.push({ fn, args: args.map((a) => scValToNative(a)) });
    return `UNSIGNED-${fn}`;
  },
  read: async () => {
    throw new Error("no rule");
  },
  simulate: async () => ({}),
  submit: async () => ({ hash: "h" }),
};
const ctxFor = (account: string): Ctx => ({
  chain,
  account,
  source: StrKey.encodeEd25519PublicKey(Buffer.alloc(32, 8)),
  guard: id(3),
  spendingLimit: id(4),
  verifiers: { ed25519: id(5) },
});

async function connect() {
  const server = new McpServer({ name: "t", version: "0" });
  registerAllowTools(server, ctxFor);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "c", version: "0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  return client;
}

const grantArgs = {
  account: id(1),
  token: id(2),
  agentKey: "ab".repeat(32),
  maxPerTx: "100",
  durationLedgers: 120_960,
  dailyCap: "250",
};

const textOf = (r: unknown) => ((r as { content: { text: string }[] }).content[0]?.text ?? "");

describe("allowance MCP tools", () => {
  it("mcp_tools_listed", async () => {
    const client = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name).sort();
    expect(names).toEqual(["allow_build_grant", "allow_build_raise", "allow_build_revoke", "allow_explain", "allow_status"]);
  });

  it("mcp_build_grant_never_returns_a_secret", async () => {
    const client = await connect();
    const tools = (await client.listTools()).tools;
    for (const t of tools) {
      const props = Object.keys((t.inputSchema as { properties?: object }).properties ?? {}).join(" ");
      expect(props, t.name).not.toMatch(/secret|seed|private/i);
    }
    const out = textOf(await client.callTool({ name: "allow_build_grant", arguments: grantArgs }));
    expect(out).toContain("UNSIGNED-add_context_rule");
    expect(out).not.toMatch(/\bS[A-Z2-7]{55}\b/);
    expect(out).toMatch(/signs it with their own wallet|owner/i);
  });

  it("allow_build_grant_accepts_payees", async () => {
    const client = await connect();
    builds.length = 0;
    const out = textOf(await client.callTool({ name: "allow_build_grant", arguments: { ...grantArgs, payees: [id(6)] } }));
    expect(out).toContain("UNSIGNED-add_context_rule");
    const policies = builds[0]!.args[4] as Record<string, { payees: string[] }>;
    expect(policies[id(3)]!.payees).toEqual([id(6)]);
  });

  it("allow_explain_needs_no_network", async () => {
    const client = await connect();
    builds.length = 0;
    const out = textOf(await client.callTool({ name: "allow_explain", arguments: grantArgs }));
    expect(out).toMatch(/at most 100 per transaction/);
    expect(builds).toHaveLength(0);
  });

  it("invalid_input_is_reported_as_a_tool_error_not_a_crash", async () => {
    const client = await connect();
    const r = await client.callTool({ name: "allow_build_grant", arguments: { ...grantArgs, maxPerTx: "-5" } });
    expect((r as { isError?: boolean }).isError).toBe(true);
  });

  it("revoke_and_raise_build_unsigned_transactions", async () => {
    const client = await connect();
    const rev = textOf(await client.callTool({ name: "allow_build_revoke", arguments: { account: id(1), ruleId: 7 } }));
    expect(rev).toContain("UNSIGNED-remove_context_rule");
    const st = textOf(await client.callTool({ name: "allow_status", arguments: { account: id(1), ruleId: 7 } }));
    expect(st).toMatch(/not found/);
  });
});
