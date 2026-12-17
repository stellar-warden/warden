# Warden Allowance: what is new in Full Orbit

Everything since tag `full-orbit-start` (`git diff full-orbit-start`). Work on Warden's earlier policy
builder (record a flow, synthesize a policy) predates it and is not part of this entry.

**What it is.** A developer gives an AI agent a capped, revocable allowance as an extra signer on the
user's own OpenZeppelin v0.8 smart account. No separate agent wallet. The caps are enforced by the account
on-chain; SDK callbacks tell the developer when the agent hits a limit, the grant ends or the owner revokes,
with a ready-to-sign raise proposal.

## Claims and how to check each

| Claim | Check |
|---|---|
| A new contract adds max per transaction, start ledger and balance floor, and refuses `approve`, `transfer_from` and anything but `transfer` on the rule's token | `contracts/allowance-guard/src/test.rs`: `permits_transfer_at_max_per_tx`, `refuses_one_over_max_per_tx`, `refuses_approve_on_same_token`, `refuses_transfer_from`, `refuses_before_valid_from`, `refuses_below_balance_floor`, `permits_exactly_at_balance_floor` |
| Only the owner's account can change the limits; the agent cannot widen them | `set_params_requires_account_auth`, `enforce_requires_account_auth` (a mutation that removed the check made the first one fail) |
| No arithmetic overflow on huge amounts | `huge_amount_is_refused_not_overflowed` |
| A TypeScript reference evaluator agrees with the real contracts (OZ `spending_limit` + `allowance-guard`) | `contracts/allowance-guard/tests/differential.rs`; a mutation of `>` to `>=` on the max check made `permit_at_limit` fail |
| `cases.json` is generated, not hand-written | `pnpm gen:allowance-cases`; test `cases_file_is_current` |
| The SDK maps contract errors to typed refusals and callbacks; a throwing, rejecting or hanging callback never breaks `pay` | `packages/allowance/src/__tests__/allowance.test.ts`: `mapContractError_table`, `callback_that_throws_does_not_break_pay`, `callback_that_hangs_is_abandoned_after_5s` |
| Grant builds one rule scoped to the token with the agent as an External signer and both policies | `grant_builds_add_context_rule_with_both_policies` |
| Limits come from a recorded flow plus headroom | `infer_adds_headroom_and_requires_duration` |
| Webhook callbacks are HMAC-signed and a failed delivery never throws | `webhook_sink_signs_body`, `webhook_sink_failure_is_swallowed_and_logged`; the demo's receiver verifies each signature |
| The CLI and MCP tools never sign for the owner or accept a secret | `cli_refuses_submit_because_it_never_signs_for_the_owner`, `mcp_build_grant_never_returns_a_secret` |

## Honest limits

- **No testnet evidence yet.** The go/no-go (plan Task 0) and the testnet run (Task 7, step 4) were not done:
  building and deploying OZ's account and verifier contracts was blocked in this session. So none of these are
  demonstrated on a real network: an OZ v0.8 account signing a capped agent spend, a passkey owner, an
  ML-DSA agent signer, the real error codes coming back from `__check_auth`, the watcher decoding live events.
- **No ML-DSA or passkey claim.** The signer kinds exist in the types and the grant builds an `External`
  signer for any verifier you configure, but nothing here has been run with a post-quantum or passkey
  signer. No "quantum" claim is made. If it is later demonstrated, the accurate wording is quantum-safe
  authorization of spending, and the community ML-DSA verifier is unaudited.
- **The demo's chain is simulated.** `pnpm demo:allowance` applies the reference evaluator. The differential
  test checks that evaluator against the contracts for the policy-level reasons only; `revoked`, `expired` and
  `wrong_signer` are decided by the account and are covered only by the evaluator's own tests.
- **Callbacks are developer experience, not enforcement.** Enforcement is on-chain. A raw submission by the
  agent is refused on-chain but fires no callback, because a rejected call's events are discarded.
- **Security review was manual.** I read `allowance-guard` line by line and added tests for what I found
  missing (above). The planned pass with the Trail of Bits review skills was not run, and there is no
  external audit.
- `warden allow --submit` is intentionally not implemented: signing as the owner on an OZ v0.8 account needs
  the auth-digest path that the go/no-go was meant to verify. The command prints unsigned XDR instead.
- `rpcChain` and `rpcEventSource` follow OZ v0.8's event and call layout but have only run against stubs.
- The guard's own contract instance TTL is not extended by the guard; on a long-lived deployment someone
  must extend it.
- OZ `spending_limit` cannot change its period, only its amount, so `raise` changes the cap amount only.
