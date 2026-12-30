# warden

**Give your AI agent an allowance from the wallet you already have. No new wallet, no deposit. Cancel any time.**

You sign once and set the rules: how much per payment, how much in any 24 hours, how much in total, and who may be paid. The money stays in your own Stellar wallet. The agent pays with its own key, and a contract on Stellar refuses anything outside your rules, even if the agent is tricked or its key leaks.

It is for anyone who runs an AI agent that needs to pay for things and does not want to hand it a wallet to empty.

**Entry for Stellar Hacks: Full Orbit.** Stellar testnet only, not audited. Everything new since the event opened is listed in [FULL_ORBIT.md](FULL_ORBIT.md), with a check for each claim and the honest limits.

## Try it

**In your browser, nothing to clone:**

- [Use your own wallet](https://stellar-warden.github.io/warden/demo/wallet/): needs the Varial (formerly Freighter) extension set to testnet.
- [Use a passkey](https://stellar-warden.github.io/warden/demo/): no wallet needed. This is the second mode, a smart account.

Both run on Stellar testnet with free test money. Overview: [stellar-warden.github.io/warden](https://stellar-warden.github.io/warden/).

**From the code:**

```bash
pnpm install && pnpm build && pnpm dev:demo
```

Open `http://localhost:5173/wallet/` with a Stellar wallet set to testnet. The page gives you test money, you sign the rules, and then you try to make the agent overspend. Needs Node 22+ and pnpm, and no keys or accounts.

No wallet at hand? This does the same from a script, with test USDC and throwaway keys, in about five minutes:

```bash
pnpm demo:wallet
```

## What makes it different

**Your own wallet, not a new one.** Most agent spending limits need you to fill a vault or move into a new account first. Here nothing moves until the agent pays someone.

**The limit cannot be spent twice.** A daily limit that resets at midnight can be spent at 23:59 and again at 00:01. This one counts back from now, so there is no reset to wait for. The demo tries the trick on testnet and is refused.

## Check it on the network

Contract: [`CBDKRHSPAE2VZ5SZLEGI45CQ4WOPKSTBLNK6H776YTMRBHBQYKSSLFIT`](https://stellar.expert/explorer/testnet/contract/CBDKRHSPAE2VZ5SZLEGI45CQ4WOPKSTBLNK6H776YTMRBHBQYKSSLFIT) (source: [`contracts/wallet-allowance`](contracts/wallet-allowance/src/lib.rs)). From the recorded run in [`examples/wallet-allowance/testnet-run.json`](examples/wallet-allowance/testnet-run.json):

| Step | Result | Transaction |
|---|---|---|
| Owner signs the rules once | Agent may spend: 1 USDC per payment, 3 per day, one shop, 10 in total | [`1650a301`](https://stellar.expert/explorer/testnet/tx/1650a3011a5decef87c934a729565be2a069011562b4eb1e8b3321972622ae94) |
| Agent pays the shop 1 USDC | Paid from the owner's wallet | [`fd25cb68`](https://stellar.expert/explorer/testnet/tx/fd25cb6865dfd3cf527e7844348ad9c148eb05a78f5d3f05b9333baed9aac7db) |
| Agent tries 5 USDC | Refused, over the per-payment limit | [`c0ac7315`](https://stellar.expert/explorer/testnet/tx/c0ac7315c6c479b39e898bdea48590c51fc1484b1d26a87dff36fe9f7c223d88) |
| Agent tries to pay a stranger | Refused, not on the list | [`fbd86b95`](https://stellar.expert/explorer/testnet/tx/fbd86b95a3a373a6e28c7f8eb18cb02be90a4bcab8b18d76bf692e96a1c75bfa) |
| Agent tries to pass the daily limit | Refused | [`bae5fd26`](https://stellar.expert/explorer/testnet/tx/bae5fd26dc98e6227a7607d6f3f60c12ad9eddd42947c126b4393175cb456020) |
| Agent spends a whole 2-minute limit just before a reset | Paid | [`717c1461`](https://stellar.expert/explorer/testnet/tx/717c1461c753af37afc744b2dedd3bc850bb5966a809f9ee314c4309f432e743) |
| Agent tries it again just after the reset | Refused: there is no reset | [`f066889c`](https://stellar.expert/explorer/testnet/tx/f066889cf538df52654a74d1da5e0fe162113a0aaa3e7f69f99fc4210f602831) |
| Owner cancels with one signature | Agent switched off | [`372c4624`](https://stellar.expert/explorer/testnet/tx/372c46241e766912c5c2b93c5c877b2aca326f3a0d3eea438dabec0e035d7c8a) |
| Agent tries once more | Refused | [`ce05672c`](https://stellar.expert/explorer/testnet/tx/ce05672cae492886a38fc68f35fb51f85fbb2822818ee8b0ea69376998e99094) |

Refused payments were sent to the network anyway, so each has a failed transaction carrying the contract's own error code.

## What is real and what is not

- **Real:** the contract, its rules and every transaction above, on Stellar testnet with Circle's test USDC.
- **Stand-in:** the "agent" is a key that pays when you press a button. No AI model decides anything here.
- **Tried with a real wallet:** the whole page, from connecting to revoking, ran with the Varial (formerly Freighter) extension on testnet, in an automated browser with a new test account ([the run](examples/wallet-allowance/varial-run.json)).
- **Not done:** no audit and no mainnet. LOBSTR on a phone has not been tried.
- **Not possible yet:** paying an x402 website straight from the wallet allowance. x402 accepts only a plain token transfer signed by the payer, and this contract makes the transfer for the agent.

## Second mode: smart accounts

Let a user hand an AI agent a **capped, revocable allowance on their own smart account** — no separate agent wallet, no vault the funds move into. The agent gets its own key as an extra signer under a rule scoped to one token. The caps are checked by the account on-chain, so a leaked or misbehaving agent key cannot exceed them. When the agent hits a limit, or the owner revokes, the developer's code is told through SDK callbacks.

```bash
pnpm demo:allowance                                            # offline, ten steps, exits 0
cargo test --manifest-path contracts/allowance-guard/Cargo.toml  # contract tests + differential test
```

- `contracts/allowance-guard` — an OpenZeppelin v0.8 policy for max per transaction, start ledger and an optional payee allowlist. The rolling cap reuses OZ's own `spending_limit`.
- `packages/allowance` — `grant`, `raise`, `revoke`, `status` build unsigned transactions for the owner; `createAgent().pay()` simulates first and turns a refusal into a typed result plus a callback; a watcher and webhook/console sinks turn on-chain events into soft-limit and revoke callbacks.
- `warden allow grant|raise|revoke|status` and the `allow_*` MCP tools. Nothing here signs for the owner.

What is and is not proven is listed in [FULL_ORBIT.md](FULL_ORBIT.md); how to run and verify it is in [AGENTS.md](AGENTS.md). Testnet only. One real run against an OZ v0.8 account is recorded in [examples/allowance/testnet-run.json](examples/allowance/testnet-run.json), and a passkey-owner run in [testnet-passkey-run.json](examples/allowance/testnet-passkey-run.json). An ML-DSA agent has not been run.

Try it [in your browser](https://stellar-warden.github.io/warden/demo/), or at `http://localhost:5173/` from the code: create an account with a passkey, give the agent a budget and try to make it overspend.

## Earlier work: the policy builder

Built before Full Orbit and not part of the entry.

**Record a transaction once. Get an on-chain policy that permits exactly that — proven by tests, enforced by consensus.**

warden is an AI-assisted policy builder for Stellar smart accounts (Soroban C-addresses). It watches you demonstrate a flow (claim yield, pay contributors, make a bounded swap), synthesizes the minimal authorization rules that permit that flow and nothing else, proves the rules with a generated permit/deny test suite, and produces the unsigned transaction that installs them — so an AI agent (or any session key) can act under provably scoped authority.

Built toward the SCF **OZ Accounts Policy Builder** RFP — see [docs/RFP-MAPPING.md](docs/RFP-MAPPING.md).

### Why

Giving an agent your secret key gives it *everything*. Soroban's custom accounts invert that: the protocol invokes your account contract's `__check_auth` for every authorization, so authority can be code. The hard part is *writing* that code — deny-by-default Rust with argument decoding, rolling counters, and edge cases is audit-grade work per policy. warden makes it: demonstrate → review in plain English → verify → install.

The model never holds authority. It proposes; zod schemas, a reference evaluator, generated Rust tests, and finally the chain dispose. See [docs/ARCHITECTURE.md](docs/ARCHITECTURE.md) for the trust model and the differential guarantee.

### Quickstart (offline, 2 minutes)

```bash
pnpm install && pnpm build && pnpm test          # TS pipeline + unit tests
cargo test --manifest-path contracts/Cargo.toml  # policy-core + smart-account-lite
pnpm tsx examples/blend-yield-claim/make-recording.ts
cargo test --manifest-path contracts/generated/warden_policy_blend/Cargo.toml
```

That last command compiles a policy that was *synthesized from a recording* and runs its generated permit/deny matrix under the real soroban-sdk.

### Live on testnet

The full loop — record → synthesize → verify → install → **enforced by consensus** — runs
against deployed contracts. A committed run
([examples/blend-yield-claim/testnet-run.json](examples/blend-yield-claim/testnet-run.json)):
the owner installs a synthesized policy on a deployed
[smart-account-lite](https://stellar.expert/explorer/testnet/contract/CBNJFZ5IYUFKZHNBPH6HECBLGXGBKSTQV3WLNLGO4RVOPB2PWLSYT2YT)
instance, a session key claims yield and makes a payroll transfer within its cap
(both permitted), and a second transfer that busts the weekly cap is
[**rejected on-chain**](https://stellar.expert/explorer/testnet/tx/f320d7111ae4e96a85fd17cfa4c86778edf6eeb4321ef3b876dd97c67c9bb984)
by `__check_auth`. Reproduce with `scripts/deploy-testnet.sh` +
`pnpm tsx examples/blend-yield-claim/run-testnet.ts` — see the
[example README](examples/blend-yield-claim/README.md) for all four transaction hashes.

### Talk to it (MCP)

Copy `.mcp.json.example` into your Claude configuration (adjust paths), then:

> "Record a transfer of 150 USDC from my account to Alice, propose a policy for my payroll agent's key, explain it, run the harness, and build the install transaction."

Tools: `record_flow` · `propose_policy` · `refine_policy` · `explain_policy` · `synthesize_rust` · `run_harness` · `build_install_tx`. Installation always returns **unsigned** XDR for the owner's key — warden never signs, never holds keys.

Headless equivalents: `warden record|propose|refine|explain|synth|test|install` (see `packages/cli`). The CLI also closes the loop the MCP server deliberately leaves open: `warden install --submit` signs the install as the owner and submits it, and `warden invoke` makes a call as the session key — printing `PERMITTED: tx <hash>` or `DENIED: <reason>`. Keys come from `WARDEN_OWNER_SECRET` / `WARDEN_SESSION_SECRET` / `WARDEN_FEE_SECRET` in the environment, never from flags.

## Layout

```
packages/core         PolicySpec IR (zod) + Recording model + deterministic explain
packages/recorder     raw Soroban RPC, auth-entry extraction (only pkg touching XDR-in)
packages/synthesizer  infer · reference evaluator · deny-case generator · Rust codegen · verify-gated LLM advisor
packages/harness      writes generated crates, runs cargo test, parses results
packages/mcp-server   the conversational front door (stdio MCP)
packages/sdk          PolicySpec → compact on-chain rules + unsigned add_signer tx
packages/cli          same pipeline, headless (plus `warden allow ...`)
packages/allowance    agent allowance: grant/raise/revoke, agent.pay with callbacks, watcher, sinks
contracts/policy-core         audited-once primitives: rolling counters, typed arg accessors
contracts/smart-account-lite  reference custom account: __check_auth over compact rules (arg matches + rolling cap)
contracts/fixtures            mock SEP-41 token + Blend-shaped pool for walkthroughs
contracts/wallet-allowance    allowance from a classic wallet (own cargo workspace, soroban-sdk 28)
contracts/allowance-guard     OZ v0.8 policy: max per tx, start ledger, optional payee allowlist (own cargo workspace, soroban-sdk 28)
examples/allowance            offline demo of the allowance flow
examples/allowance/web        the browser demo: `/wallet/` for your own wallet, `/` for a passkey account
examples/wallet-allowance     the same wallet demo as a script, with its recorded testnet run
examples/blend-yield-claim    full offline pipeline run (CI: `differential` job)
```

## Environment

`WARDEN_RPC_URL` (default testnet) · `WARDEN_NETWORK_PASSPHRASE` · `WARDEN_HOME` (state dir, default `.warden`) · `WARDEN_GENERATED_DIR` · `WARDEN_POLICY_CORE` (cargo path dep for generated crates) · `ANTHROPIC_API_KEY` + `WARDEN_MODEL` (only for `--model` advisor refinement; the pipeline is fully functional without any model).

## Status & roadmap

The full record→propose→synthesize→verify→install loop runs end-to-end on testnet against the bundled `smart-account-lite` account (see **Live on testnet** above). Tranche work (tracked in RFP-MAPPING.md): OpenZeppelin smart-accounts codegen backend, Claude Skill packaging, wallet-embedded UX with a C-Address-cohort wallet, the SEP-41 subscription and bounded-Soroswap walkthroughs on testnet, fee-sponsored installs, and an external audit of the synthesizer.

Apache-2.0. Built in the open.
