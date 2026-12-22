# Warden Allowance Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Let a developer grant an AI agent a capped, revocable allowance as an extra signer on the user's own OZ v0.8 smart account, with SDK callbacks when a spend is refused, a limit is reached, or the grant ends.

**Architecture:** Reuse OZ's audited `spending_limit` policy for the rolling cap. Add one Warden policy contract, `allowance-guard`, for what OZ lacks (per-transaction max, start ledger, balance floor). Both attach to one context rule next to the agent's signer. A new `@stellar-warden/allowance` package builds unsigned grant/raise/revoke transactions for the owner to sign, and wraps agent payments so a simulated refusal becomes a typed result plus a callback. A self-hosted watcher turns on-chain events into soft-limit and revoke callbacks. The allowance shape also enters Warden's IR, evaluator, deny-case generator and harness.

**Tech Stack:** Rust + soroban-sdk 28 + `stellar-accounts` 0.8.0 (contracts); TypeScript, zod, vitest, `@stellar/stellar-sdk` 17.x (packages); OZ Smart Account Kit if the Task 0 check passes.

**Spec:** `docs/superpowers/specs/2026-12-16-allowance-design.md`

## Global Constraints

- Deadline: submit by 2026-12-28; hard stop 2026-12-29 20:00 UTC. Tag `full-orbit-start` already points at `abd7f7b`.
- `allowance-guard` pins `soroban-sdk = "28.0.0"` and `stellar-accounts = "0.8.0"` (the version OZ 0.8.0 depends on). The existing `contracts/` workspace stays on soroban-sdk 27; `allowance-guard` is NOT a member of it and carries its own `[workspace]` table, like the generated crates.
- Caps are enforced on-chain only. Callbacks never enforce anything. The agent can never widen its own limits.
- Testnet only, throwaway keys, nothing on mainnet. Label the community ML-DSA verifier unaudited.
- Say "quantum-safe authorization of spending", never "quantum-proof".
- `smart-account-lite` and `examples/blend-yield-claim` must keep passing unchanged: `pnpm test` and `pnpm test:contracts` stay green after every task.
- Error codes for `allowance-guard` live in 4300–4309. OZ `spending_limit` uses 3220–3227 (`SpendingLimitExceeded = 3221`).
- Commit messages: plain, no `Co-Authored-By` or any AI trailer. PR text: no "Generated with" line. Never add a `Stellar Wave` label.
- New contract code gets a security pass (Task 8) before the testnet run is committed.

## Review Focus

- Amount exactly equal to `max_per_tx` is permitted; one stroop more is refused; zero and negative amounts behave as in OZ (zero allowed, negative refused). Pinned in Task 1.
- Agent calls `approve` or `transfer_from` on the same token, trying to grant itself spending power: must be refused. Pinned in Task 1.
- Agent signer tries an admin call on the account (`add_context_rule`, `add_signer`, `remove_context_rule`): refused, because its rule is scoped to `CallContract(token)`. Pinned in Task 7 (offline demo and testnet run).
- Owner lowers the cap below what is already spent in the window, then the agent sends a zero or small transfer: no lockup, typed refusal. Pinned in Task 3 (raise/lower) and Task 1.
- Callback throws, rejects, or hangs: `agent.pay` still returns its structured result and never throws because of a callback. Pinned in Task 4.
- Rolling history reaches OZ's 815-entry cap: SDK maps `HistoryCapacityExceeded (3224)` to a limit callback instead of an unknown error. Pinned in Task 4.
- Expiry at exactly `valid_until` and a rule revoked between simulate and submit: both end as `onExpired` / `onRevoked`, not a generic failure. Pinned in Task 4.

## File structure

- `contracts/allowance-guard/` — new crate: `Cargo.toml` (own `[workspace]`), `src/lib.rs` (policy), `src/test.rs`, `tests/cases.json` (shared case matrix).
- `packages/core/src/allowance.ts` — `AllowanceSpec` zod schema; `explain.ts` gains `explainAllowance`.
- `packages/synthesizer/src/allowance-eval.ts`, `allowance-denygen.ts`, `allowance-infer.ts` — reference evaluator, case matrix, limit inference from a recording.
- `packages/allowance/` — new package `@stellar-warden/allowance`: `src/grant.ts` (unsigned XDR builders), `src/agent.ts` (`pay`, callbacks), `src/errors.ts` (typed refusals), `src/watcher.ts`, `src/sinks.ts`.
- `packages/cli/src/allow.ts`, `packages/mcp-server/src/allow-tools.ts` — thin surfaces.
- `examples/allowance/` — demo agent, webhook receiver, `testnet-run.json`.
- `docs/superpowers/notes/2026-12-go-no-go.md` — Task 0 result.
- `AGENTS.md`, `FULL_ORBIT.md` — judge-facing run instructions.

---

### Task 0: Go/no-go on testnet (Dec 16–17)

Decides what the rest of the plan may claim. No product code.

**Files:**
- Create: `docs/superpowers/notes/2026-12-go-no-go.md`; throwaway scripts under the session scratchpad, not the repo.

**Interfaces:**
- Produces: three verdicts (A, B, C below) recorded in the note, each with tx hashes or the exact failure text. Tasks 4 and 7 read them.

- [ ] **Step 1: Check A — OZ v0.8 account signs a capped agent spend.** Deploy an OZ v0.8 `SmartAccount` on testnet with an Ed25519 owner in its Default rule; add a rule `CallContract(<testnet USDC SAC>)` with the agent as a `Delegated` signer and the stock `spending_limit` policy; send one in-limit `transfer` and one over-limit `transfer`. Expect: first succeeds; second fails with `Error(Contract, #3221)`. Record the CLI version used (installed `stellar` 25.2.0, or 30.0.1 built at `/tmp/claude-1000/s/118423273487/scratchpad/stellar30/bin/stellar` when its install log ends `exit=0`).
- [ ] **Step 2: Check B — passkey owner.** Repeat A with a passkey (P-256 `External` signer via a secp256r1 verifier) as owner, using `smart-account-kit` 0.11.1 (npm). Record whether the kit produces a valid auth digest for v0.8; if not, record the exact error and whether custom signing is needed.
- [ ] **Step 3: Check C — ML-DSA agent signer.** Add an `External` ML-DSA-65 signer through the Manatee `mldsa-verifier` (testnet deployment; look up its testnet ID in its repo, do not guess) to the same rule as the stock policy; send one in-limit transfer. Record the fee and the instruction/footprint numbers from simulation.
- [ ] **Step 4: Write the note.** Each check gets `PASS`, `FAIL` or `PARTIAL`, evidence, and the effect on scope. A `FAIL` on C means the README says "ML-DSA untested" and Task 7 drops the ML-DSA demo; a `FAIL` on B means passkey owners are documented but not demoed; a `FAIL` on A stops the plan and returns to design.
- [ ] **Step 5: Commit** the note: `git add docs/superpowers/notes/2026-12-go-no-go.md && git commit -m "docs: allowance go/no-go results"`.

### Task 1: `allowance-guard` policy contract (Dec 18–19)

**Files:**
- Create: `contracts/allowance-guard/Cargo.toml`, `src/lib.rs`, `src/test.rs`

**Interfaces:**
- Produces (contract, implements OZ `Policy` with `type AccountParams = GuardParams`):
  - `struct GuardParams { max_per_tx: i128, valid_from_ledger: u32, min_balance_after: i128 }` (`#[contracttype]`)
  - `fn install(e: &Env, install_params: GuardParams, context_rule: ContextRule, smart_account: Address)`
  - `fn enforce(e: &Env, context: Context, authenticated_signers: Vec<Signer>, context_rule: ContextRule, smart_account: Address)`
  - `fn uninstall(e: &Env, context_rule: ContextRule, smart_account: Address)`
  - `fn set_params(e: &Env, params: GuardParams, context_rule: ContextRule, smart_account: Address)` (requires `smart_account.require_auth()`)
  - `fn get_params(e: &Env, context_rule_id: u32, smart_account: Address) -> GuardParams`
  - `#[contracterror] enum GuardError { NotInstalled = 4300, AlreadyInstalled = 4301, InvalidParams = 4302, OverMaxPerTx = 4303, NotYetValid = 4304, BelowBalanceFloor = 4305, NotAllowed = 4306, NegativeAmount = 4307 }`
  - Events: `GuardInstalled`, `GuardChanged`, `GuardUninstalled`, each with topic `smart_account` and the `context_rule_id`.
- Behavior (from the spec, section 5): `enforce` allows only `transfer(from, to, amount)` on the rule's token; refuses `amount > max_per_tx` (`OverMaxPerTx`), ledger sequence below `valid_from_ledger` (`NotYetValid`), and a post-transfer token balance of `smart_account` below `min_balance_after` (`BelowBalanceFloor`); any other function or context type is `NotAllowed`; amount 0 returns without effect; negative is `NegativeAmount`. `install` requires a `CallContract` rule and `max_per_tx > 0`.

- [ ] **Step 1: Write failing tests in `src/test.rs`** using `mock_all_auths` and a stellar-asset test token. One test per behavior, named exactly: `permits_transfer_at_max_per_tx`, `refuses_one_over_max_per_tx` (asserts `Error(Contract, #4303)`), `refuses_before_valid_from`, `refuses_below_balance_floor`, `permits_exactly_at_balance_floor`, `refuses_approve_on_same_token`, `refuses_transfer_from`, `zero_amount_is_a_noop`, `negative_amount_refused`, `refuses_non_call_contract_rule_on_install`, `set_params_requires_account_auth`, `lowering_max_does_not_block_zero_transfer`.
- [ ] **Step 2: Run** `cargo test --manifest-path contracts/allowance-guard/Cargo.toml`. Expected: FAIL (crate does not compile or tests fail).
- [ ] **Step 3: Implement the contract** in `src/lib.rs`. Store `GuardParams` under a persistent key `(smart_account, context_rule_id)`, extend TTL on read like OZ's `get_spending_limit_data`; read the balance with the token client (`balance(&smart_account)`) and refuse when `balance - amount < min_balance_after`.
- [ ] **Step 4: Run** the same command. Expected: PASS, all twelve tests.
- [ ] **Step 5: Build the wasm** `cargo build --manifest-path contracts/allowance-guard/Cargo.toml --target wasm32v1-none --release`. Expected: builds; note the wasm size in the commit body.
- [ ] **Step 6: Commit** `git add contracts/allowance-guard && git commit -m "contracts: allowance-guard policy"`.

### Task 2: `AllowanceSpec` in the IR (Dec 19)

**Files:**
- Create: `packages/core/src/allowance.ts`, `packages/core/src/__tests__/allowance.test.ts`
- Modify: `packages/core/src/index.ts` (export), `packages/core/src/explain.ts` (add `explainAllowance`)

**Interfaces:**
- Consumes: `StrKey`, `I128String` from `packages/core/src/policyspec.ts`.
- Produces: `AllowanceSpecSchema` / `type AllowanceSpec` with fields `account: StrKey (C…)`, `agentSigner: { kind: "ed25519" | "passkey" | "mldsa"; keyId: string }`, `token: StrKey`, `maxPerTx: I128String`, `durationLedgers: number` (int, > 0, required), `rollingCap?: { amount: I128String; periodLedgers: number }`, `balanceFloor?: I128String`, `startLedger?: number`; and `explainAllowance(spec: AllowanceSpec): string`.

- [ ] **Step 1: Write failing tests**: `rejects_missing_duration`, `rejects_missing_max_per_tx`, `rejects_non_contract_account`, `accepts_minimal_spec`, `explain_mentions_every_limit_set` (asserts the English text contains the max, the duration in ledgers and approximate days, the cap and period when set, and the floor when set), `explain_omits_unset_optional_limits`.
- [ ] **Step 2: Run** `pnpm --filter @stellar-warden/core test`. Expected: FAIL.
- [ ] **Step 3: Implement** the schema and `explainAllowance` (zod `.strict()` so unknown keys fail; 17280 ledgers per day for the days figure).
- [ ] **Step 4: Run** the same command. Expected: PASS; also `pnpm typecheck`.
- [ ] **Step 5: Commit** `git commit -m "core: AllowanceSpec and explain"`.

### Task 3: Evaluator, case matrix, and the differential test (Dec 19–21)

**Files:**
- Create: `packages/synthesizer/src/allowance-eval.ts`, `allowance-denygen.ts`, `allowance-infer.ts`, `src/__tests__/allowance.test.ts`; `contracts/allowance-guard/tests/cases.json` (generated, committed); `contracts/allowance-guard/tests/differential.rs`
- Modify: `packages/synthesizer/src/index.ts` (export), root `package.json` (script `gen:allowance-cases`)

**Interfaces:**
- Consumes: `AllowanceSpec` (Task 2); contract behavior (Task 1).
- Produces:
  - `type AllowanceAttempt = { ledger: number; fn: string; amount: string; balance: string; signer: string }`
  - `type AllowanceState = { spent: { ledger: number; amount: string }[]; revoked: boolean }`
  - `evalAllowance(spec: AllowanceSpec, attempt: AllowanceAttempt, state: AllowanceState): { ok: true } | { ok: false; reason: AllowanceReason }` where `AllowanceReason` is one of `"over_max_per_tx" | "over_rolling_cap" | "not_yet_valid" | "expired" | "below_floor" | "wrong_function" | "wrong_signer" | "revoked" | "negative_amount"`
  - `generateAllowanceCases(spec: AllowanceSpec): { name: string; attempt: AllowanceAttempt; state: AllowanceState; expect: "permit" | AllowanceReason }[]`
  - `inferAllowance(recording: Recording, opts: { headroomPct: number; durationLedgers: number }): AllowanceSpec` — max per tx = largest recorded transfer plus headroom; rolling cap = recorded total per day plus headroom.

- [ ] **Step 1: Write failing tests**: `eval_permits_at_max_per_tx`; `eval_refuses_each_reason` (one assertion per `AllowanceReason`); `rolling_window_evicts_after_period` (spend, advance past `periodLedgers`, permitted again); `generate_cases_covers_every_reason` (the case list contains each reason at least once plus a `permit` case); `cases_file_is_current` (regenerating produces byte-identical `contracts/allowance-guard/tests/cases.json`); `infer_adds_headroom_and_requires_duration`.
- [ ] **Step 2: Run** `pnpm --filter @stellar-warden/synthesizer test`. Expected: FAIL.
- [ ] **Step 3: Implement** the three modules. The window logic mirrors OZ: an entry is evicted when `entry.ledger <= attempt.ledger - periodLedgers`.
- [ ] **Step 4: Run** the same command. Expected: PASS.
- [ ] **Step 5: Write `tests/differential.rs`**: for each case in `cases.json`, build an env, install `allowance-guard` and OZ's `spending_limit` through a minimal test account harness, replay `state.spent`, and assert the contract outcome equals `expect`. Run `cargo test --manifest-path contracts/allowance-guard/Cargo.toml --test differential`. Expected: PASS, every case. A mismatch is a bug in the evaluator or contract, fixed before moving on.
- [ ] **Step 6: Commit** `git commit -m "synthesizer: allowance evaluator, cases, differential test"`.

### Task 4: `@stellar-warden/allowance` package (Dec 20–23)

**Files:**
- Create: `packages/allowance/package.json` (name `@stellar-warden/allowance`, same shape as `packages/sdk/package.json`), `tsconfig.json`, `src/index.ts`, `src/errors.ts`, `src/grant.ts`, `src/agent.ts`, `src/__tests__/*.test.ts`

**Interfaces:**
- Consumes: `AllowanceSpec` (Task 2); `buildAddSignerTx`-style XDR helpers in `packages/sdk/src/index.ts` (`submitTx`, `signSmartAccountAuthEntry`) where they fit; Task 0 verdicts for the signing path.
- Produces:
  - `type Refusal = { reason: AllowanceReason | "history_full" | "unknown"; code?: number; limit?: string; spent?: string; attempted?: string; resetsAtLedger?: number }`
  - `mapContractError(code: number): Refusal["reason"]` — 3221 → `over_rolling_cap`, 3224 → `history_full`, 4303 → `over_max_per_tx`, 4304 → `not_yet_valid`, 4305 → `below_floor`, 4306 → `wrong_function`, anything else `unknown`
  - `type RaiseProposal = { xdr: string; summary: string }` (unsigned, for the owner)
  - `type Callbacks = { onLimitReached?(e: { refusal: Refusal; raise: RaiseProposal }): void | Promise<void>; onSoftLimit?(e: { percent: number; spent: string; limit: string }): …; onRevoked?(e: { ruleId: number }): …; onExpired?(e: { ruleId: number; validUntil: number }): … }`
  - `grant(spec: AllowanceSpec, ctx: Ctx): Promise<{ xdr: string; ruleName: string }>`; `raise(ruleId: number, patch: Partial<Pick<AllowanceSpec, "maxPerTx" | "rollingCap" | "balanceFloor">>, ctx: Ctx): Promise<RaiseProposal>`; `revoke(ruleId: number, ctx: Ctx): Promise<{ xdr: string }>`; `status(ruleId: number, ctx: Ctx): Promise<{ spent: string; limit: string; expiresAtLedger?: number; active: boolean }>`
  - `createAgent(opts: { spec: AllowanceSpec; ctx: Ctx; signer: AgentSigner; callbacks?: Callbacks }): { pay(to: string, amount: string): Promise<{ ok: true; hash: string } | { ok: false; refusal: Refusal }> }`
  - All builders return unsigned XDR; nothing in this package signs for the owner.

- [ ] **Step 1: Write failing tests** (against a stubbed RPC): `mapContractError_table`; `grant_builds_add_context_rule_with_both_policies` (decode XDR, assert `CallContract(token)`, agent signer, `valid_until` = current ledger + duration, policies include the spending-limit and guard addresses); `grant_requires_duration_and_max_per_tx`; `pay_simulates_first_and_fires_onLimitReached_on_3221`; `pay_returns_refusal_for_each_mapped_code`; `callback_that_throws_does_not_break_pay`; `callback_that_hangs_is_abandoned_after_5s` (fake timers); `history_full_fires_onLimitReached`; `revoked_between_simulate_and_submit_fires_onRevoked`; `expiry_at_valid_until_fires_onExpired`; `raise_builds_set_spending_limit_and_set_params`; `revoke_builds_remove_context_rule`.
- [ ] **Step 2: Run** `pnpm --filter @stellar-warden/allowance test`. Expected: FAIL.
- [ ] **Step 3: Implement** `errors.ts` (table plus parsing of the simulation error string), `grant.ts` (`scValToNative`/XDR builders from `@stellar/stellar-sdk`), `agent.ts` (simulate → map refusal → run callback with a 5-second guard and a try/catch → return; submit only when simulation passes).
- [ ] **Step 4: Run** the same command; then `pnpm typecheck`. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "allowance: grant, raise, revoke, agent pay with callbacks"`.

### Task 5: Watcher and sinks (Dec 22–23)

**Files:**
- Create: `packages/allowance/src/watcher.ts`, `src/sinks.ts`, `src/__tests__/watcher.test.ts`

**Interfaces:**
- Consumes: `Callbacks` (Task 4); RPC `getEvents` on `SpendingLimitEnforced`, `SpendingLimitChanged`, `GuardChanged`, and the account's rule-removed event.
- Produces:
  - `createWatcher(opts: { rpcUrl: string; account: string; ruleId: number; softPercents?: number[]; store: EventStore; callbacks: Callbacks }): { poll(): Promise<void>; start(everyMs: number): () => void }`
  - `interface EventStore { getCursor(): Promise<string | undefined>; setCursor(c: string): Promise<void>; seen(id: string): Promise<boolean>; mark(id: string): Promise<void> }` plus `fileStore(path: string): EventStore`
  - Sinks: `webhookSink(url: string, opts?: { secret?: string }): Callbacks` (HMAC-SHA256 signature header when `secret` is set; JSON body `{ type, ... }`), `consoleSink(): Callbacks`

- [ ] **Step 1: Write failing tests**: `soft_limit_fires_once_per_threshold` (80% crossed on one event, not refired on the next); `restart_does_not_duplicate_callbacks` (same store, replayed events); `rule_removed_event_fires_onRevoked`; `expiry_fires_onExpired_when_ledger_passes_valid_until`; `webhook_sink_signs_body`; `webhook_sink_failure_is_swallowed_and_logged`.
- [ ] **Step 2: Run** `pnpm --filter @stellar-warden/allowance test`. Expected: FAIL.
- [ ] **Step 3: Implement** polling with persisted cursor and event ids, so a gap larger than the RPC retention is reported as a warning, not silently skipped.
- [ ] **Step 4: Run** same command. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "allowance: watcher and sinks"`.

### Task 6: CLI and MCP surfaces (Dec 23–24)

**Files:**
- Create: `packages/cli/src/allow.ts`, `packages/mcp-server/src/allow-tools.ts`, tests beside each
- Modify: `packages/cli/src/index.ts`, `packages/mcp-server/src/index.ts` (register)

**Interfaces:**
- Consumes: `grant`, `raise`, `revoke`, `status`, `explainAllowance`.
- Produces: CLI `warden allow grant|raise|revoke|status` (flags `--max-per-tx`, `--duration`, `--daily-cap`, `--floor`, `--start`; prints the English explanation and unsigned XDR; `--submit` signs with the owner key from the owner's own environment as `warden install --submit` does); MCP tools `allow_explain`, `allow_build_grant`, `allow_build_raise`, `allow_build_revoke`, `allow_status`. The MCP server never signs.

- [ ] **Step 1: Write failing tests**: `cli_grant_requires_duration_and_max` (exit code 1, message names the missing flag); `cli_grant_prints_explanation_and_xdr`; `mcp_tools_listed`; `mcp_build_grant_never_returns_a_secret`.
- [ ] **Step 2: Run** `pnpm --filter @stellar-warden/cli test && pnpm --filter @stellar-warden/mcp-server test`. Expected: FAIL.
- [ ] **Step 3: Implement** the thin wrappers.
- [ ] **Step 4: Run** same commands. Expected: PASS.
- [ ] **Step 5: Commit** `git commit -m "cli, mcp: allowance commands and tools"`.

### Task 7: Demo, offline mode, and the testnet run (Dec 24–26)

**Files:**
- Create: `examples/allowance/demo.ts`, `receiver.ts`, `README.md`, `testnet-run.json`
- Modify: root `package.json` (script `demo:allowance`)

**Interfaces:**
- Consumes: everything above; Task 0 verdicts decide whether the ML-DSA and passkey variants run.
- Produces: `pnpm demo:allowance` (offline, deterministic, no network) and `pnpm demo:allowance -- --testnet` writing `examples/allowance/testnet-run.json` with contract IDs and tx hashes for these steps, in order: grant; permitted spend; spend refused at `max_per_tx` (callback fires, webhook received); spend refused at the rolling cap (callback fires); agent attempts `approve` on the token (refused); agent attempts `add_context_rule` on the account (refused); owner raise; permitted spend; revoke; spend refused as revoked (`onRevoked` fires).

- [ ] **Step 1: Write the offline script and its test** `demo_offline_exits_zero_and_prints_every_step`. Expected before implementation: FAIL.
- [ ] **Step 2: Implement** `demo.ts` and `receiver.ts` (a local HTTP server that logs the signed webhook body).
- [ ] **Step 3: Run** `pnpm demo:allowance`. Expected: exit 0 and all ten steps printed.
- [ ] **Step 4: Run** `pnpm demo:allowance -- --testnet` with throwaway funded keys; commit `testnet-run.json`. If Task 0 C passed, add an ML-DSA agent signer run and record fee and resources.
- [ ] **Step 5: Commit** `git commit -m "examples: allowance demo and testnet run"`.

### Task 8: Security pass, docs, CI, submission (Dec 25–28)

**Files:**
- Create: `AGENTS.md`, `FULL_ORBIT.md`
- Modify: `README.md` (allowance section; fix the stale "new category" claim for synthesis), `.github/workflows/ci.yml`

**Interfaces:**
- Consumes: all tasks.
- Produces: judge-ready repo.

- [ ] **Step 1: Security pass** on `contracts/allowance-guard`: run the `tob-rust-review` and `tob-sharp-edges` skills; check overflow in balance arithmetic, TTL on storage, `set_params` auth, and that `enforce` cannot be called to mutate state without the account's auth. Fix findings test-first; each fix gets a named test in `src/test.rs`.
- [ ] **Step 2: Write `AGENTS.md`**: exact commands (`pnpm install`, `pnpm test`, `pnpm test:contracts`, `cargo test --manifest-path contracts/allowance-guard/Cargo.toml`, `pnpm demo:allowance`), expected output of each, and where `testnet-run.json` is.
- [ ] **Step 3: Write `FULL_ORBIT.md`**: what is new since tag `full-orbit-start`, the claim list with a verifiable pointer for each (test name or tx hash), and the honest limits (refusals only reported through the SDK; ML-DSA verifier unaudited; quantum-safe authorization only on contract accounts).
- [ ] **Step 4: Add CI jobs** for the `allowance-guard` crate and the new package. Run `pnpm test && pnpm test:contracts && cargo test --manifest-path contracts/allowance-guard/Cargo.toml` locally. Expected: all pass.
- [ ] **Step 5: Verify before claiming done**: fresh clone into a scratch directory, follow `AGENTS.md` literally, confirm every command and output. Fix the doc where it differs.
- [ ] **Step 6: Commit and tag** `git commit -m "docs: AGENTS.md and FULL_ORBIT.md"`; submit on DoraHacks by Dec 28.

## Self-review notes

- Spec coverage: grant/raise/revoke/status (Task 4), guard policy and the four limits (Tasks 1–2), callbacks (Tasks 4–5), passkey and ML-DSA (Tasks 0, 7), IR/evaluator/deny cases/harness (Tasks 2–3), CLI/MCP (Task 6), demo and one command (Task 7), docs and CI (Task 8). Stretch items in spec section 8 (G-account mode, per-merchant caps) have no task by design.
- Weakest spot: Task 3 Step 5 needs a minimal account harness around OZ's `spending_limit` inside the guard crate's tests; if wiring a real OZ account into the test proves heavy, replay against the two policies directly with a stub account address.
