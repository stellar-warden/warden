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
| Testnet run (`--testnet`, `testnet-run.json`) | **not run yet**. `pnpm demo:allowance -- --testnet` exits 2 with an explanation. No `testnet-run.json` exists until it has run |

Offline mode proves the SDK behaves correctly against a chain that follows the evaluator. It does not
prove the contracts accept an OZ v0.8 account's signatures; only a testnet run does.

## Known limits

- Callbacks come from the SDK seeing a refusal. A raw submission by the agent is still refused on-chain
  but fires no callback (step 5 and 6 show this).
- Warden never signs for the owner. The demo's `ownerSigns` stands in for the owner's wallet.
- The agent can only call `transfer` on the one token its rule names, and cannot widen its own limits.
