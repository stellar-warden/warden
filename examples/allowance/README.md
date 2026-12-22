# Warden Allowance demo

Gives an AI agent a capped, revocable allowance as an extra signer on the owner's own smart account, and
shows what happens at each limit.

```bash
pnpm install
pnpm demo:allowance        # offline, deterministic, no network, exits 0
pnpm --filter @stellar-warden/examples test
```

It prints ten steps: grant, a permitted spend, a spend refused at the per-transaction maximum, a spend
refused at the rolling cap, the agent trying `approve` on the token, the agent trying an admin call on the
account, the owner raising the limits, a permitted spend again, revoke, and a spend refused as revoked. A
local webhook receiver verifies the HMAC signature on each callback the SDK sends.

## What is real and what is not

| Part | Status |
|---|---|
| SDK calls (`grant`, `raise`, `revoke`, `status`, `agent.pay`), callbacks, signed webhook, error mapping | real code, the same code a testnet run uses |
| The chain | **simulated** in `sim-chain.ts`. It applies the TypeScript reference evaluator |
| Reference evaluator vs the contracts | checked case by case by `contracts/allowance-guard/tests/differential.rs` against OZ's `spending_limit` and `allowance-guard` |
| Account-level checks (`revoked`, `expired`, `wrong_signer`) | **not** covered by the differential test; they need a real OZ account |
| Testnet run (`--testnet`, `testnet-run.json`) | **run once, 15 of 15 steps as expected** against a real OZ v0.8 account, OZ's Ed25519 verifier and `spending_limit`, and the built `allowance-guard`. Native XLM stands in for USDC. ML-DSA agent is **not** run. A passkey owner has its own run: `testnet-passkey-run.json` (software key) |

The offline demo's grant has no payee allowlist; the allowlist is exercised by the contract tests, the differential
test and the testnet run.

Offline mode proves the SDK behaves correctly against a chain that follows the evaluator. It does not
prove the contracts accept an OZ v0.8 account's signatures; only a testnet run does.

## Testnet run

`testnet-run.json` is the record of one real run (contract ids, every step, transaction hashes for the ones
that were submitted, the three signed webhooks the receiver verified). To reproduce it you need the `stellar`
CLI and OZ's example wasms built from `OpenZeppelin/stellar-contracts` v0.8.0
(`multisig_account_example`, `multisig_ed25519_verifier_example`, `multisig_spending_limit_policy_example`):

```bash
WARDEN_OZ_WASM_DIR=<oz>/target/wasm32v1-none/release pnpm demo:allowance -- --testnet
```

It funds a throwaway fee key with friendbot, deploys everything, runs the 15 steps, and exits 0 only if
every step behaved as expected. It uses new keys and contracts each time, so the ids and hashes differ from
the committed file. Refusals (steps 3, 4, 7, 8, 9, 10, 15) are caught in simulation, so they have no hash.
`check-events.ts` re-reads that run's events from testnet RPC and runs the watcher over them
(`pnpm tsx examples/allowance/check-events.ts`; read-only, but public RPC keeps events only for a short
window, so it works soon after a run, not weeks later).
Steps 9 and 10 come back from OZ as error 3002, which OZ uses for both "rule expired" and "no rule covers
this call", so the SDK reports it as `unknown` rather than guess.

## Known limits

- Callbacks come from the SDK seeing a refusal. A raw submission by the agent is still refused on-chain
  but fires no callback (step 5 and 6 show this).
- Warden never signs for the owner. The demo's `ownerSigns` stands in for the owner's wallet.
- The agent can only call `transfer` on the one token its rule names, and cannot widen its own limits.
