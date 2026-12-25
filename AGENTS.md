# Running and checking Warden Allowance

For a judge or an agent cloning this repo. Everything below runs offline; nothing needs a key or a network
call except `pnpm install` and the first `cargo` build. Node 22+, pnpm 10, a stable Rust toolchain with the
`wasm32v1-none` target (only needed to build the wasm), and `stellar` CLI 25+ (only for the wasm build).

```bash
pnpm install --frozen-lockfile
pnpm build
pnpm test
```
Expected: every package passes. The allowance-related counts: core 10, synthesizer 25, allowance 58, cli 8,
mcp-server 6, examples 5 tests.

```bash
cargo test --manifest-path contracts/allowance-guard/Cargo.toml
```
Expected: `29 passed` (unit tests in `src/test.rs`) and `1 passed` (`tests/differential.rs`, which replays
`tests/cases.json` against OZ's `spending_limit` and `allowance-guard`; 16 cases replayed, 3 account-level
cases skipped on purpose).

```bash
cargo test --manifest-path contracts/wallet-allowance/Cargo.toml
```
Expected: `13 passed`. `pnpm demo:wallet` repeats the testnet run with test USDC and throwaway keys (needs the
network, takes about five minutes, ends with `all 16 steps as expected`).

```bash
pnpm demo:allowance
```
Expected: exit code 0 and ten numbered steps `[01]` to `[10]`, then a line
`webhook receiver got 3 signed events: limit_reached (signature ok), limit_reached (signature ok), revoked (signature ok)`.

```bash
pnpm test:contracts
```
Expected: the pre-existing `contracts/` workspace (policy-core, smart-account-lite) still passes unchanged.

```bash
cd contracts/allowance-guard && stellar contract build
```
Expected: `Build Complete`, `target/wasm32v1-none/release/allowance_guard.wasm` of 14430 bytes.

```bash
pnpm build && pnpm dev:demo
```
Expected: Vite prints a `localhost` URL. In Chrome, "Create account with passkey", approve a budget, then the
payment buttons: inside the limit is paid, over it or to a stranger is refused, revoke stops the agent. At
`/wallet/` the same works from an ordinary Stellar wallet set to testnet. This one needs the network (testnet and friendbot) and a passkey or Chrome's virtual authenticator.

## What each command does and does not prove

- `pnpm demo:allowance` runs the real SDK against an **in-memory chain** that applies the TypeScript
  reference evaluator. It shows behaviour, not on-chain enforcement.
- The differential test is what ties that evaluator to the real contracts.
- `examples/allowance/testnet-run.json` is the record of one real testnet run (15 steps, all as expected).
  `pnpm demo:allowance -- --testnet` repeats it with fresh contracts and keys; it needs the `stellar` CLI
  and OZ v0.8.0's example wasms in `WARDEN_OZ_WASM_DIR` (see `examples/allowance/README.md`), so a judge
  can read the committed record without rebuilding OZ. It does not cover a passkey owner or an ML-DSA agent.
- `examples/allowance/testnet-passkey-run.json` records a passkey-owner run (5 steps), signed by a software key.

See [FULL_ORBIT.md](FULL_ORBIT.md) for the claim list and the honest limits.
