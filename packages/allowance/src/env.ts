import type { Chain, Ctx } from "./chain.js";

const REQUIRED = {
  source: ["WARDEN_FEE_ADDRESS", "a funded G... address; pays simulation fees, holds no authority"],
  guard: ["WARDEN_GUARD", "deployed allowance-guard contract"],
  spendingLimit: ["WARDEN_SPENDING_LIMIT", "deployed OZ spending_limit policy contract"],
} as const;

/** Build a `Ctx` from environment variables. Reports every missing variable at once. */
export function ctxFromEnv(env: Record<string, string | undefined>, chain: Chain, account: string): Ctx {
  const keys = Object.keys(REQUIRED) as (keyof typeof REQUIRED)[];
  const missing = keys.filter((k) => !env[REQUIRED[k][0]]?.trim());
  if (missing.length > 0) {
    throw new Error(`missing env: ${missing.map((k) => `${REQUIRED[k][0]} (${REQUIRED[k][1]})`).join("; ")}`);
  }
  const verifiers: Ctx["verifiers"] = {};
  if (env.WARDEN_ED25519_VERIFIER) verifiers.ed25519 = env.WARDEN_ED25519_VERIFIER.trim();
  if (env.WARDEN_PASSKEY_VERIFIER) verifiers.passkey = env.WARDEN_PASSKEY_VERIFIER.trim();
  if (env.WARDEN_MLDSA_VERIFIER) verifiers.mldsa = env.WARDEN_MLDSA_VERIFIER.trim();
  return {
    chain,
    account,
    source: env.WARDEN_FEE_ADDRESS!.trim(),
    guard: env.WARDEN_GUARD!.trim(),
    spendingLimit: env.WARDEN_SPENDING_LIMIT!.trim(),
    verifiers,
  };
}
