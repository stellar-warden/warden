# Warden Allowance: what is new in Full Orbit

Everything since tag `full-orbit-start` (`git diff full-orbit-start`). Work on Warden's earlier policy
builder (record a flow, synthesize a policy) predates it and is not part of this entry.

**What it is.** Give an AI agent an allowance from the wallet you already have. For a classic `G...` account there
is `wallet-allowance`, a contract the owner approves with one signature. The money stays in the wallet; the agent
pays through the contract with `transfer_from`, inside a per-payment cap, a rolling cap, a total, an expiry and an
optional payee list. The rolling cap counts back from the current ledger, so it has no reset an agent could spend
on both sides of.

**Second mode: smart accounts.** A developer gives an AI agent a capped, revocable allowance as an extra signer on the
user's own OpenZeppelin v0.8 smart account. No separate agent wallet. The caps are enforced by the account
on-chain; SDK callbacks tell the developer when the agent hits a limit, the grant ends or the owner revokes,
with a ready-to-sign raise proposal.

## Claims and how to check each

| Claim | Check |
|---|---|
| A new contract adds max per transaction, start ledger and an optional payee allowlist (at most 20), and refuses `approve`, `transfer_from` and anything but `transfer` on the rule's token | `contracts/allowance-guard/src/test.rs`: `permits_transfer_at_max_per_tx`, `refuses_one_over_max_per_tx`, `refuses_approve_on_same_token`, `refuses_transfer_from`, `refuses_before_valid_from`, `allowlist_refuses_an_unlisted_payee`, `allowlist_permits_a_listed_payee`, `empty_allowlist_permits_any_payee`, `allowlist_at_the_cap_is_accepted_and_one_over_is_refused` (a mutation that disabled the payee check made three of them fail) |
| Only the owner's account can change the limits; the agent cannot widen them | `set_params_requires_account_auth`, `enforce_requires_account_auth` (a mutation that removed the check made the first one fail) |
| No arithmetic overflow on huge amounts | `huge_amount_is_refused_not_overflowed` |
| A TypeScript reference evaluator agrees with the real contracts (OZ `spending_limit` + `allowance-guard`) | `contracts/allowance-guard/tests/differential.rs`; a mutation of `>` to `>=` on the max check made `permit_at_limit` fail |
| `cases.json` is generated, not hand-written | `pnpm gen:allowance-cases`; test `cases_file_is_current` |
| On a real OZ v0.8 account on testnet, the agent's Ed25519 key pays inside its limits, is refused when paying an address that is not on the allowlist (4308), above the per-transaction max (4303) and above the rolling cap (3221), cannot `approve` on the token (4306), cannot call `remove_context_rule` with its own rule or the owner's Default rule (3002), the owner raises the limits and adds a payee in one signed change and the agent can then pay more and pay the new payee, and after the owner revokes the agent is refused (3000) | `examples/allowance/testnet-run.json` (15 steps, `ok: true`, contract ids and transaction hashes inside); `pnpm demo:allowance -- --testnet` repeats it |
| The SDK maps contract errors to typed refusals and callbacks; a throwing, rejecting or hanging callback never breaks `pay` | `packages/allowance/src/__tests__/allowance.test.ts`: `mapContractError_table`, `callback_that_throws_does_not_break_pay`, `callback_that_hangs_is_abandoned_after_5s` |
| Grant builds one rule scoped to the token with the agent as an External signer and both policies | `grant_builds_add_context_rule_with_both_policies` |
| Limits come from a recorded flow plus headroom | `infer_adds_headroom_and_requires_duration` |
| Webhook callbacks are HMAC-signed and a failed delivery never throws | `webhook_sink_signs_body`, `webhook_sink_failure_is_swallowed_and_logged`; the demo's receiver verifies each signature |
| The CLI and MCP tools never sign for the owner or accept a secret | `cli_refuses_submit_because_it_never_signs_for_the_owner`, `mcp_build_grant_never_returns_a_secret` |
| A passkey can own the account: on testnet, grant and revoke signed by a passkey were accepted by OZ's `webauthn` verifier, and the agent was paid, refused over its limit and refused after revoke | `examples/allowance/testnet-passkey-run.json`; encoding tests in `packages/allowance/src/__tests__/webauthn.test.ts`; `pnpm dev:demo` to try it in a browser |
| From a classic wallet: one owner signature stores the rules and approves the contract on the token; only the named agent can pay; per-payment, rolling, total, expiry and payee rules refuse and move nothing; revoke sets the approval to zero | `contracts/wallet-allowance/src/test.rs` (13 tests, including `one_owner_signature_covers_both_the_rules_and_the_token_approval`) |
| The rolling cap cannot be spent twice around a reset | `spending_the_limit_twice_around_a_reset_is_refused`; `examples/wallet-allowance/reset-trick.test.ts` runs the same steps against a cap that does reset and shows they catch it |
| The same on testnet with Circle's test USDC: payments leave the owner's own account; over the per-payment limit (104), a stranger (106), over the window (105), the whole limit again just after a reset (105) and after revoke (101) are refused, each with a failed transaction on the network | `examples/wallet-allowance/testnet-run.json` (16 steps); `pnpm demo:wallet` repeats it |

## Honest limits

- **Only one real wallet was tried.** The page ran end to end with the Varial (formerly Freighter) 5.55.0
  extension, in an automated browser with a new test account (`examples/wallet-allowance/varial-run.json`).
  The testnet script signs with a plain keypair. LOBSTR has not been tried: phone connection (WalletConnect)
  is off until a project id is set in `examples/allowance/web/testnet.json`.
- **The wallet contract is new and unaudited.** Testnet only. One allowance per wallet and
  token; at most 64 payments inside one period. It has no admin and no upgrade path.
- **A wallet allowance is a token approval.** While it lasts, the contract may move up to the remaining total
  from the wallet, only as the stored rules say.
- **Windows are counted in ledgers.** "24 hours" is 17280 ledgers, which is a day at 5 seconds each. The reset
  trick is shown on testnet with a 24-ledger window (about 2 minutes), because nobody wants to wait a day.
- **It cannot pay an x402 website directly.** The x402 `exact` scheme accepts only a plain token `transfer` signed
  by the payer, and this contract makes the transfer for the agent.

- **Two recorded smart-account runs.** `examples/allowance/testnet-run.json` uses Ed25519 `External` signers for owner and agent.
  `testnet-passkey-run.json` uses a passkey (P-256) owner and an Ed25519 agent. Native XLM stands in for USDC
  in both. An ML-DSA agent signer was **not** run.
- **What the passkey run covers.** The script signs with a software P-256 key, and the web page was driven in
  Chrome with a virtual authenticator. No hardware key or phone has been tried. The verifier contract is OZ's
  example `webauthn` verifier; it does not check the passkey's origin or relying-party id.
- **The web demo is a demo.** The agent key and the fee key live in the page, so it shows what the account
  enforces, not how to store an agent's key. Its contract ids are on testnet, which is reset from time to time.
- **No balance floor.** An earlier design had the guard refuse a transfer that would leave the account below a
  minimum balance. On testnet that failed: the guard runs inside the token's own `transfer`, and reading the
  token's balance from there is a contract re-entry, which Soroban refuses (`Contract re-entry is not
  allowed`). The floor was removed from the contract, SDK, CLI and evaluator rather than shipped broken. A
  floor would need to live in the account or be checked by the SDK before submitting (advisory only).
- **The watcher was checked once, after the fact.** The three webhooks in the run came from the SDK seeing
  refusals in simulation, not from the watcher. Afterwards `examples/allowance/check-events.ts` read the run's
  events from testnet RPC: `rpcEventSource` decoded all 7 (five `spending_limit_enforced`, one
  `spending_limit_changed`, one `context_rule_removed`, with the right totals) and `createWatcher` raised
  one soft-limit and one revoke callback, as expected. It has not run as a long-lived poller, and public RPC
  keeps events only for a short window, so that script works only soon after a run.
- **No ML-DSA claim.** The signer kind exists in the types and the grant builds an `External` signer for any
  verifier you configure, but nothing here has been run with a post-quantum signer. No "quantum" claim is made.
  If it is later demonstrated, the accurate wording is quantum-safe authorization of spending, and the
  community ML-DSA verifier is unaudited.
- **The offline demo's chain is simulated.** `pnpm demo:allowance` applies the reference evaluator. The
  differential test checks that evaluator against the contracts for the policy-level reasons only; `revoked`,
  `expired` and `wrong_signer` are decided by the account. The testnet run covers `revoked` and the two
  admin-call refusals; `expired` and `wrong_signer` are covered only by the evaluator's own tests.
- **3002 is ambiguous.** OZ returns it both for an expired rule and for a call no rule covers (including the
  agent calling an admin function). The SDK reports it as `unknown` and does not guess.
- **Callbacks are developer experience, not enforcement.** Enforcement is on-chain. A raw submission by the
  agent is refused on-chain but fires no callback, because a rejected call's events are discarded.
- **Security review was manual.** I read `allowance-guard` line by line, again after the balance floor was
  removed, and added tests for what I found missing (above). The Trail of Bits `rust-review` workflow was not
  run: it is a many-agent pass built for application Rust, and its own scope note sends smart contracts
  elsewhere. There is no external audit.
- **The payee allowlist is optional.** With no list the guard caps amounts and the function, not who gets paid,
  so an agent inside its limits can send to any address. With a list (at most 20; set by `payees` on the grant)
  any other payee is refused (4308), except a zero-amount transfer, which moves nothing. The list is replaced as
  a whole by `raise`; an empty list removes the restriction. When the agent is refused for a payee the SDK
  fires `onLimitReached` but offers no raise proposal, so the agent cannot nominate its own payee. The
  allowlist is tested on testnet with a Stellar account as payee; a contract-address payee is only unit tested.
- **Revoke depends on `uninstall` succeeding.** Removing the rule calls the guard's `uninstall`, which
  refuses if the guard has no params for that rule. Params are written at install and their TTL is extended on
  every use, but a long-idle grant could need its storage restored before the owner can revoke.
- `warden allow --submit` is intentionally not implemented: the CLI never signs for the owner. It prints
  unsigned XDR. The testnet script signs as a throwaway owner key to prove the flow.
- `rpcChain` ran live in the testnet run (reads, simulation, submit). `rpcEventSource` was checked against its events afterwards (above).
- Soroban allows one contract call per transaction, so a `raise` that changes both the per-transaction max and
  the rolling cap is two transactions the owner signs one after the other.
- The guard's own contract instance TTL is not extended by the guard; on a long-lived deployment someone
  must extend it.
- OZ `spending_limit` cannot change its period, only its amount, so `raise` changes the cap amount only.
