/**
 * Agent-allowance tools for the warden MCP server.
 *
 * Every tool that changes anything returns an UNSIGNED transaction for the human owner. None of them
 * accepts or returns a secret key, and the model cannot widen an allowance on its own: raising a limit
 * is a transaction only the account owner can sign.
 */
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import { explainAllowance, grant, raise, revoke, status, type Ctx } from "@stellar-warden/allowance";
import { AllowanceSpecSchema, type AllowanceSpec } from "@stellar-warden/core";

const specShape = {
  account: z.string().describe("The owner's OZ smart account (C-address)"),
  token: z.string().describe("Token contract the agent may spend (C-address, e.g. testnet USDC)"),
  agentKey: z.string().describe("The agent's PUBLIC key as hex (never a secret)"),
  agentKind: z.enum(["ed25519", "passkey", "mldsa"]).optional(),
  maxPerTx: z.string().describe("Largest single transfer, in the token's smallest unit"),
  durationLedgers: z.number().int().positive().describe("How long the grant lasts, in ledgers (17280 per day)"),
  dailyCap: z.string().optional().describe("Optional cap over a rolling day"),
  startLedger: z.number().int().nonnegative().optional(),
  payees: z.array(z.string()).optional().describe("Optional: the agent may only pay these addresses (G or C, at most 20)"),
};

type SpecInput = {
  account: string;
  token: string;
  agentKey: string;
  agentKind?: "ed25519" | "passkey" | "mldsa";
  maxPerTx: string;
  durationLedgers: number;
  dailyCap?: string;
  startLedger?: number;
  payees?: string[];
};

function toSpec(i: SpecInput): AllowanceSpec {
  return AllowanceSpecSchema.parse({
    account: i.account,
    agentSigner: { kind: i.agentKind ?? "ed25519", keyId: i.agentKey },
    token: i.token,
    maxPerTx: i.maxPerTx,
    durationLedgers: i.durationLedgers,
    ...(i.dailyCap ? { rollingCap: { amount: i.dailyCap, periodLedgers: 17280 } } : {}),
    ...(i.startLedger !== undefined ? { startLedger: i.startLedger } : {}),
    ...(i.payees ? { payees: i.payees } : {}),
  });
}

const text = (t: string) => ({ content: [{ type: "text" as const, text: t }] });
const failure = (err: unknown) => ({
  isError: true,
  content: [{ type: "text" as const, text: err instanceof Error ? err.message : String(err) }],
});

export function registerAllowTools(server: McpServer, ctxFor: (account: string) => Ctx): void {
  server.registerTool(
    "allow_explain",
    {
      title: "Explain an agent allowance in plain English",
      description: "Describe exactly what an allowance would let the agent do. No network, nothing built.",
      inputSchema: specShape,
    },
    async (input) => {
      try {
        return text(explainAllowance(toSpec(input)));
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "allow_build_grant",
    {
      title: "Build the (unsigned) grant transaction",
      description:
        "Builds the unsigned transaction that gives an agent a capped, time-limited allowance as an extra signer on the owner's smart account. The OWNER signs it with their own wallet; this tool never signs and holds no keys.",
      inputSchema: specShape,
    },
    async (input) => {
      try {
        const spec = toSpec(input);
        const out = await grant(spec, ctxFor(spec.account));
        return text(
          `${explainAllowance(spec)}\n\nUNSIGNED grant (rule "${out.ruleName}"):\n${out.xdr}\n\n` +
            `The account owner signs it with their own wallet, then submits it. The agent's limits are enforced on-chain.`,
        );
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "allow_build_raise",
    {
      title: "Build the (unsigned) transactions that raise an allowance",
      description: "Unsigned owner transactions that lift one or more limits on an existing allowance rule.",
      inputSchema: {
        account: z.string(),
        ruleId: z.number().int().nonnegative(),
        maxPerTx: z.string().optional(),
        dailyCap: z.string().optional(),
        payees: z.array(z.string()).optional().describe("Replace the allowlist. An empty list removes the restriction."),
      },
    },
    async ({ account, ruleId, maxPerTx, dailyCap, payees }) => {
      try {
        const p = await raise(
          ruleId,
          {
            ...(maxPerTx ? { maxPerTx } : {}),
            ...(dailyCap ? { rollingCapAmount: dailyCap } : {}),
            ...(payees ? { payees } : {}),
          },
          ctxFor(account),
        );
        return text(`${p.summary}\n${p.xdrs.map((x, i) => `UNSIGNED change ${i + 1}:\n${x}`).join("\n")}`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "allow_build_revoke",
    {
      title: "Build the (unsigned) revoke transaction",
      description: "Unsigned owner transaction that removes the allowance rule and ends the agent's access.",
      inputSchema: { account: z.string(), ruleId: z.number().int().nonnegative() },
    },
    async ({ account, ruleId }) => {
      try {
        const r = await revoke(ruleId, ctxFor(account));
        return text(`UNSIGNED revoke:\n${r.xdr}`);
      } catch (err) {
        return failure(err);
      }
    },
  );

  server.registerTool(
    "allow_status",
    {
      title: "Check an allowance",
      description: "Read how much of the rolling cap is used and when the allowance ends.",
      inputSchema: { account: z.string(), ruleId: z.number().int().nonnegative() },
    },
    async ({ account, ruleId }) => {
      try {
        const s = await status(ruleId, ctxFor(account));
        return text(
          s.active
            ? `Active. Spent ${s.spent} of ${s.limit}${s.expiresAtLedger ? `. Ends after ledger ${s.expiresAtLedger}.` : "."}`
            : "Rule not found (revoked, or never granted).",
        );
      } catch (err) {
        return failure(err);
      }
    },
  );
}
