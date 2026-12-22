/**
 * AllowanceSpec: a capped, revocable grant to an agent signer on the owner's
 * own smart account. Parsed with zod `.strict()`, so unknown keys fail.
 *
 * Enforcement is on-chain (OZ `spending_limit` for the rolling cap, Warden's
 * `allowance-guard` for the rest). This type only describes the grant.
 */
import { z } from "zod";
import { StrKey } from "./policyspec.js";

/** Contract strkey only (C...). */
const ContractKey = z
  .string()
  .regex(/^C[A-Z2-7]{55}$/, "expected a contract strkey (C...)");

/** Positive i128 as a decimal string. */
const PositiveI128 = z.string().regex(/^[1-9]\d{0,38}$/, "expected a positive i128 as decimal string");

const Ledgers = z.number().int().positive();

export const AllowanceSpecSchema = z
  .object({
    account: ContractKey,
    agentSigner: z
      .object({
        kind: z.enum(["ed25519", "passkey", "mldsa"]),
        keyId: z.string().min(1),
      })
      .strict(),
    token: StrKey,
    maxPerTx: PositiveI128,
    durationLedgers: Ledgers,
    rollingCap: z.object({ amount: PositiveI128, periodLedgers: Ledgers }).strict().optional(),
    startLedger: z.number().int().nonnegative().optional(),
    /** If set and not empty, the agent may only pay these addresses. At most MAX_PAYEES, no duplicates. */
    payees: z
      .array(StrKey)
      .min(1)
      .max(20)
      .refine((a) => new Set(a).size === a.length, "payees must not repeat")
      .optional(),
  })
  .strict();

export type AllowanceSpec = z.infer<typeof AllowanceSpecSchema>;

export const LEDGERS_PER_DAY = 17280;
/** Mirrors `MAX_PAYEES` in the allowance-guard contract. */
export const MAX_PAYEES = 20;
