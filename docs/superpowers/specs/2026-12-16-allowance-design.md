# Warden Allowance — design (Stellar Hacks: Full Orbit)

Status: DRAFT for owner approval. Written 2026-12-16. Nothing in this document has been built.
Deadline: submit by 2026-12-28, hard stop 2026-12-29 20:00 UTC. Only work done Dec 14–29 is scored; tag `full-orbit-start` on `abd7f7b` before new work lands.

## 1. Intent

Give a developer one SDK call that lets a user hand an AI agent a bounded, revocable allowance **on the user's own smart account**. No separate agent wallet, no vault the funds move into. The agent gets its own key as an extra signer under a capped rule; the caps are enforced by the account's `__check_auth` on-chain, so a leaked or misbehaving agent key cannot exceed them. When the agent hits a limit, or the owner revokes, the developer's code is told through SDK callbacks and can alert the owner and offer a one-signature increase.

This ships as infrastructure for developers, not a consumer app. It merges into Warden: an allowance is a new policy template that flows through the existing IR, evaluator, deny-case generator and harness, and Warden's record-a-flow path can suggest the limits.

## 2. Goals, non-goals, anti-goals

Goals
- One call to grant, raise, revoke and inspect an allowance on an OZ v0.8 smart account.
- Required limits: max per transaction, access duration. Optional: rolling cap (e.g. daily), balance floor, start time.
- On-chain enforcement that the owner can change or drop in one signature.
- SDK callbacks: `onLimitReached`, `onRevoked`, `onExpired`, `onSoftLimit`, each carrying what a developer needs to alert the owner and a ready-to-sign raise proposal.
- Works with any signer type the OZ account supports: Ed25519, passkey (P-256), and ML-DSA (post-quantum) via a verifier contract.
- A judge can clone the repo and run one command that shows grant, permitted spend, refused spend with callback, raise, revoke.

Non-goals
- No consumer UI. A tiny CLI and a demo agent script only.
- No Stellar Intel, anchors, SEP-6/24/45 or fiat flows.
- No mainnet funds. Testnet only, labeled.
- No plain G-account mode in the first cut (stretch, see section 8).
- No hosted service. The notifier is self-hosted by the developer.

Anti-goals (would make this a failure even if it technically works)
- The agent ever holding the owner's key or being able to widen its own limits.
- Callbacks presented as the enforcement. Enforcement is on-chain; callbacks are developer experience.
- Claiming "quantum-proof". The claim is quantum-safe authorization of spending (the transaction envelope is still signed the old way).

## 3. Constraints (checked against current docs)

- A rejected call's contract events are discarded, so a denial leaves nothing on-chain to listen for. Callbacks must come from the SDK seeing the refusal (simulation or failed submit), not from events.
- OZ v0.8 `spending_limit` only counts `transfer(from,to,amount)` on one token per rule (`CallContract(token)`), keeps up to 815 history entries per window, and returns `SpendingLimitExceeded = 3221`. It has `set_spending_limit`, which needs the smart account's auth, so the owner raises it with one signature. On success it publishes `SpendingLimitEnforced` including `total_spent_in_period`.
- A context rule holds at most 5 policies and 15 signers, and has an optional `valid_until` ledger (no start time).
- OZ ships no ML-DSA verifier; Manatee's is MIT, deployed on mainnet and testnet, unaudited. ML-DSA signatures add roughly 5 KB per authorization and about 1.6–2.4x the fee of a P-256 passkey (Manatee's own measurements).
- RPC keeps under a week of events, so any watcher must persist what it reads.
- The agent signer needs a fee payer: a small funded account or a sponsoring relayer. That is a fees concern, not a funds concern.
- Post-quantum signers on classic G accounts are planned for Q1 2027, so quantum-safe mode is contract-account only.

## 4. Approaches considered

A. **Compose OZ + one small Warden policy (recommended).** Reuse the audited `spending_limit` for the rolling cap. Add one Warden policy contract, `allowance_guard`, implementing the OZ `Policy` trait for what OZ lacks: max per transaction, start time, balance floor. Attach both to one context rule alongside the agent's signer. Least new on-chain code, standard shapes, works with Smart Account Kit and any OZ v0.8 account including passkey and ML-DSA wallets.

B. Extend `smart-account-lite` with allowance rules. Fastest to test, but non-standard: no passkey or ML-DSA for free, and judges cannot point existing OZ wallets at it.

C. A new self-contained allowance contract that holds the rules. Most control, but duplicates audited code and is closest to what rivals already ship as vaults.

Chosen: A. B stays as Warden's existing reference account and a fixture.

## 5. Design (approach A)

On-chain
- `contracts/allowance-guard`: OZ `Policy` (`install`, `enforce`, `uninstall`) plus owner-authorized `set_params`. Params: `max_per_tx`, `valid_from_ledger`, `min_balance_after`. `enforce` allows only `transfer` on the rule's token, rejects amount > `max_per_tx`, rejects before `valid_from`, rejects if the account's token balance after the transfer would fall below the floor. Typed errors in a Warden-owned range.
- Grant = one `add_context_rule` on the owner's account: type `CallContract(token)`, `valid_until` = duration, signer = agent's `External(verifier, key)`, policies = `[spending_limit, allowance_guard]`.
- Revoke = `remove_context_rule` (policies uninstall). Raise = `set_spending_limit` and/or `set_params`, both authorized by the owner's account.

Off-chain (`packages/allowance`)
- `grant`, `raise`, `revoke`, `status` build unsigned XDR for the owner to sign (passkey, hybrid or Ed25519). Warden never signs for the owner.
- `agent.pay(...)` simulates first. It maps typed refusals to callbacks and returns a structured result, so the agent can self-correct instead of guessing. Callbacks: `onLimitReached({ rule, limit, spent, attempted, resetsAtLedger, raiseProposal })`, `onRevoked`, `onExpired`, `onSoftLimit(percent)`.
- Watcher (optional, self-hosted): reads `SpendingLimitEnforced`, `SpendingLimitChanged` and rule removal events, persists them, derives soft-limit alerts, and fires the same callbacks. Sinks are pluggable (webhook, Slack, Telegram, email); the demo ships a webhook receiver.
- Known limit: refusals are only reported for attempts that go through the SDK. A raw submission by the agent is still refused on-chain but fires no callback.

Warden integration
- `packages/core`: `AllowanceSpec` in the IR, rendered to plain English by `explain.ts`.
- `packages/synthesizer`: reference evaluator, deny-case generator (over per-tx, over rolling cap, before start, after expiry, below floor, wrong function, wrong signer, revoked) and a differential test against the Rust. `infer` proposes limits from a recorded flow plus headroom.
- `packages/harness`: runs the matrix against `allowance_guard`.
- `packages/cli` and `packages/mcp-server`: `warden allow ...` and matching tools.

Quantum-safe and passkey
- Signers are data on the rule, so the same allowance works for Ed25519, passkey and ML-DSA signers. The demo shows an ML-DSA agent signer under the rule, using Manatee's verifier, with measured fee and resources. If that check fails, the README says so and ML-DSA is documented as untested rather than claimed.

## 6. Test and proof plan
- Rust: unit tests per refusal reason, a property test on window arithmetic.
- Differential: TS evaluator and generated cases agree on 1,000 random scenarios.
- Testnet run committed as `examples/allowance/testnet-run.json`: grant, permitted spend, spend refused at the per-tx limit, spend refused at the rolling cap, owner raise, permitted spend again, revoke, spend refused as revoked.
- One command: `pnpm demo:allowance` (offline mode for CI, testnet mode for judges), plus `AGENTS.md` and a `FULL_ORBIT.md` listing exactly what is new since `full-orbit-start`.

## 7. Plan (13 days)
- Dec 16–17: tag `full-orbit-start`; go/no-go on testnet: OZ v0.8 account + Smart Account Kit signing; ML-DSA agent signer + `spending_limit` in one rule, with measured cost.
- Dec 18–21: `allowance_guard`, tests, IR, evaluator, deny generator, differential test.
- Dec 20–24: SDK, callbacks, watcher, CLI, MCP, demo agent, testnet run.
- Dec 25–26: security pass on all new contract code, docs, AGENTS.md, CI.
- Dec 27–28: record demo, final testnet run, submit.

## 8. Stretch (only if the above is done by Dec 24)
- Plain G-account mode using SEP-41 `approve`/`transfer_from`, same SDK surface, weaker caps (no per-tx max or rolling window), clearly labeled.
- Per-merchant caps via a second guard rule.

## 9. Risks
- Smart Account Kit and OZ v0.8 signing digest support: the OZ walkthrough says clients may need custom signing; the go/no-go test decides.
- Stock `spending_limit` only meters `transfer`. Other call types (swaps, `transfer_from`) need their own rules; out of scope for the first cut.
- The community ML-DSA verifier is unaudited; label it.
- `smart-account-lite` and the existing blend example must keep passing unchanged.

## 10. Calls I made (for the owner to check)
- Chose approach A over B and C (section 4).
- Treated "balance cap" as a floor on the account's remaining balance.
- Dropped an on-chain "request more" function; the callback carries a ready-to-sign raise proposal instead.
- Put the new code in a new package and a new contract crate rather than editing `smart-account-lite`.
- Left `todos.md` untouched; it describes the dropped anchor entry and should be replaced once this is approved.
