/**
 * `warden allow ...` — grant, raise, revoke and inspect an agent allowance.
 *
 * Every command prints the plain-English meaning and an UNSIGNED transaction for the OWNER to sign
 * in their own wallet. This command never signs for the owner and never reads an owner secret.
 */
import {
  ctxFromEnv,
  explainAllowance,
  grant,
  parseDuration,
  raise,
  revoke,
  status,
  type Chain,
  type Ctx,
  type RaisePatch,
  type SignerKind,
} from "@stellar-warden/allowance";
import { AllowanceSpecSchema } from "@stellar-warden/core";

export async function runAllow(
  argv: string[],
  env: Record<string, string | undefined>,
  chain: Chain,
  print: (line: string) => void,
  printErr: (line: string) => void,
): Promise<number> {
  const [sub, ...rest] = argv;
  const flags = parseFlags(rest);
  const fail = (msg: string) => {
    printErr(msg);
    return 1;
  };
  const need = (key: string): string => {
    const v = flags[key];
    if (!v || v === "true") throw new UsageError(`missing --${key}`);
    return v;
  };

  try {
    if ("submit" in flags) {
      throw new UsageError(
        "--submit is not supported: warden never signs for the owner. Sign the printed transaction with the owner's wallet (passkey, hardware or Ed25519).",
      );
    }
    switch (sub) {
      case "grant": {
        const kind = (flags.kind ?? "ed25519") as SignerKind;
        const spec = AllowanceSpecSchema.parse({
          account: need("account"),
          agentSigner: { kind, keyId: need("agent-key") },
          token: need("token"),
          maxPerTx: need("max-per-tx"),
          durationLedgers: parseDuration(need("duration")),
          ...(flags["daily-cap"] ? { rollingCap: { amount: flags["daily-cap"], periodLedgers: 17280 } } : {}),
          ...(flags.start ? { startLedger: Number(flags.start) } : {}),
          ...(flags.payees ? { payees: flags.payees.split(",").map((x) => x.trim()) } : {}),
        });
        const ctx = makeCtx(env, chain, spec.account);
        const out = await grant(spec, ctx);
        print(explainAllowance(spec));
        print("");
        print(`UNSIGNED grant (rule "${out.ruleName}") — the account owner signs and submits it:`);
        print(out.xdr);
        return 0;
      }
      case "raise": {
        const patch: RaisePatch = {
          ...(flags["max-per-tx"] ? { maxPerTx: flags["max-per-tx"] } : {}),
          ...(flags["daily-cap"] ? { rollingCapAmount: flags["daily-cap"] } : {}),
          // `--payees none` removes the restriction, which widens the grant, so it is spelled out.
          ...(flags.payees ? { payees: flags.payees === "none" ? [] : flags.payees.split(",").map((x) => x.trim()) } : {}),
        };
        const p = await raise(Number(need("rule")), patch, makeCtx(env, chain, need("account")));
        print(p.summary);
        p.xdrs.forEach((x, i) => {
          print(`UNSIGNED change ${i + 1} of ${p.xdrs.length}:`);
          print(x);
        });
        return 0;
      }
      case "revoke": {
        const r = await revoke(Number(need("rule")), makeCtx(env, chain, need("account")));
        print("UNSIGNED revoke — removing the rule ends the agent's access and uninstalls both policies:");
        print(r.xdr);
        return 0;
      }
      case "status": {
        const s = await status(Number(need("rule")), makeCtx(env, chain, need("account")));
        print(
          s.active
            ? `rule active · spent ${s.spent} of ${s.limit}${s.expiresAtLedger ? ` · expires after ledger ${s.expiresAtLedger}` : ""}`
            : "rule not found (revoked, or never granted)",
        );
        return 0;
      }
      default:
        return fail("usage: warden allow grant|raise|revoke|status (see packages/cli/src/allow.ts)");
    }
  } catch (err) {
    return fail(err instanceof UsageError || err instanceof Error ? err.message : String(err));
  }
}

class UsageError extends Error {}

function makeCtx(env: Record<string, string | undefined>, chain: Chain, account: string): Ctx {
  return ctxFromEnv(env, chain, account);
}

function parseFlags(args: string[]): Record<string, string> {
  const out: Record<string, string> = {};
  for (let i = 0; i < args.length; i++) {
    const a = args[i]!;
    if (!a.startsWith("--")) continue;
    const next = args[i + 1];
    if (next && !next.startsWith("--")) {
      out[a.slice(2)] = next;
      i++;
    } else out[a.slice(2)] = "true";
  }
  return out;
}
