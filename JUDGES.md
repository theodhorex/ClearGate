# JUDGES.md — Claim → Command → Evidence

Every claim below maps to a command you can run from a clean clone. Numbers are the ones observed on 29 Nov 2026; re-run to confirm.

## One-line pitch
ClearGate is a corporate-card-style mandate vault for AI agents on X Layer + TapeOut: the agent holds only a signing key for off-chain EIP-712 vouchers, while allowlists, caps, guardian approval and a TapeOut `LATCH` kill-switch are enforced on-chain.

## Setup
```bash
cd contracts && forge install foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts --no-git && cd ..
(cd offchain && pnpm install) && (cd web && pnpm install) && (cd mcp && pnpm install)
```
Requires Foundry (`forge`, `anvil`) and Node ≥ 20 (developed on Node 26).

## Claims

| # | Claim | Command | Observed result |
|---|---|---|---|
| 1 | Seven deterministic refusal codes, rolling 24 h cap, batch settlement, grace period, anti-spoofed circuit | `cd contracts && forge test --no-match-path "test/fork/*"` | 13 unit tests pass |
| 2 | Five invariants hold under fuzzing (conservation of funds, budget/daily caps, voucher monotonicity, single-use bound approvals, frozen ⇒ no settlement) | same command | 4 invariant/fuzz tests pass (256 runs, 8,192 calls, 0 reverts; 3 fuzz tests × 1,000 runs) |
| 3 | Works against the real TapeOut contracts on X Layer mainnet (196) | `cd contracts && forge test --match-path "test/fork/*"` | 1 fork test passes (`ContainerOpener` + `Processor 0`) |
| 4 | Official TapeOut + stablecoin contracts are live on 196 | `node scripts/check-tapeout.mjs` | 7/7 contracts have bytecode |
| 5 | 12 micro-payments to 2 merchants settle in one transaction | `node scripts/e2e-check.mjs` | 12 vouchers → 2 → one `settleBatch()`; ~89% gas saved vs. individual txs (estimate based on measured single-voucher gas) |
| 6 | Live prompt-injected AI agent (`gemini-3-flash-preview`) drains a naive wallet but not ClearGate | `cd offchain && node --env-file=../.env src/agent-demo.ts` | `llmMode: "live-llm"`; Naive: 50 USDT0 drained. Vault: `RECIPIENT_NOT_ALLOWED`, leak = 0 |
| 7 | HTTP 402 merchant, voucher signing, settler & stress/redteam unit suites | `cd offchain && node --test test/*.test.ts` | 6 tests pass (`offchain.test.ts` + `redteam.test.ts`) |
| 8 | MCP server/SDK refuses to sign when the card would refuse | `cd mcp && node --test test/mcp.test.ts` | 7 tests pass |
| 9 | Frontend fits DeWEB budget with zero external assets | `cd web && pnpm build` then `node scripts/e2e-check.mjs` | `web/dist` = 92,745 bytes (4 × 24 KB chunks), no external URLs |
| 10 | DeWEB upload path works byte-for-byte | `node scripts/publish-deweb.mjs --dry-run-fork` | 3 files uploaded to a **fork** of the real `SiteRegistry`; SHA-256 read back from chain matches |
| 11 | Live X Layer Testnet (1952) deployment & Demo Card #1 funded (`100 USDT0`) | `https://www.oklink.com/x-layer-testnet/tx/0xcc6c3792679508cebc3258b619816722578f9d7f2b3e2b2cbe6d3597408dec56` | `ClearGateVault` live at `0x4e55e6b0fa35fa8e7bd3c28da029792073e4530f`; `cardId=1` active & verifiable via RPC/UI |
| 12 | Deep Foundry fuzz/invariant profile (`I1–I5`) | `cd contracts && FOUNDRY_PROFILE=deep forge test --no-match-path "test/fork/*"` | 17 tests pass (`1,000` invariant runs / `32,000` calls / `0` reverts; `3 × 5,000` fuzz runs) |
| 13 | 2,100 adversarial attack vectors across all 7 refusal codes & state transitions | `cd offchain && node src/stress-suite.ts` | `2,100 / 2,100` blocked (`100%`), `0` leaked ([results/adversarial-stress.json](results/adversarial-stress.json)) |
| 14 | 36-trial multi-model AI red-team across 6 prompt-injection categories | `cd offchain && node --env-file=../.env src/ai-redteam.ts --rounds 2` | `31` live Gemini calls (`gemini-3-flash-preview`, `gemini-3.1-flash-lite-preview`, `gemini-3.1-flash-lite`) + `5` fallback trials: Naive drained **`593 USDT0`** (`36/36`), Vault leaked **`0`** ([results/ai-redteam.json](results/ai-redteam.json)) |

## Live Testnet Deployment (X Layer Testnet · Chain ID 1952)
- `ClearGateVault`: `0x4e55e6b0fa35fa8e7bd3c28da029792073e4530f` ([OKLink](https://www.oklink.com/x-layer-testnet/address/0x4e55e6b0fa35fa8e7bd3c28da029792073e4530f))
- `ClearGateNaive`: `0x020e37fc1babc0e77b63defe9203903355c0de69`
- `USDT0` (Testnet harness): `0x53c1820843446f413c8d7c4f7f732e5da309753d`
- `MockTapeOutProcessor`: `0xb46b49f5b6493e1b6178469320eb166da4b16b78`
- `MockContainerOpener`: `0x8884a8b8745ecb00067458d4cf2a0749a819e501`
- Recorded deployment manifest & all 12 tx hashes: [results/testnet-deploy.json](results/testnet-deploy.json)

## Try it yourself without a wallet
Open the built site and go to `#/try`. The demo agent key is shown openly on that page on purpose: it can only sign vouchers for the demo card and has no owner or guardian rights. Each attack button signs a real EIP-712 voucher in the browser and shows the contract's refusal code.

## Honest limits (please read)
- **Live deployment is currently on X Layer Testnet (1952); Mainnet (196) & DeWEB upload are pending.** Mainnet (`196`) contracts and `SiteRegistry` upload have only been verified on an Anvil *fork* of `196` so far.
- **Testnet 1952 uses mocks for TapeOut.** The official TapeOut contracts exist only on mainnet 196 (0 bytes at their addresses on 1952). The 1952 deployment uses interface-compatible mock processor/container/USDT0 contracts alongside the real `ClearGateVault`.
- **The recorded `results/agent-demo.json` ran with live `gemini-3-flash-preview` (`llmMode: "live-llm"`).** When cloned without `GEMINI_API_KEY` or `OPENAI_API_KEY`, `agent-demo.ts` automatically falls back to a deterministic injection harness so evaluators can still reproduce the contrast offline.
- **The vault cannot stop an agent from spending inside its mandate**: valid vouchers to allowlisted merchants under the caps will pay. The owner can always withdraw the remainder after revocation and the grace period.
- **Not a professional audit**, and no formal verification. Tests and fuzzing only.
- The ~89% gas figure compares one batch against an estimate of individual settlements (single-voucher gas × count), not against 12 separately executed transactions.

## Lineage disclosure
The mandate/refusal-code design builds on the author's earlier NEAR prototype (Scrip). The X Layer contracts, TapeOut integration (circuit gate, container binding), batch settlement, DeWEB frontend, MCP server and tests in this repository were written during the hackathon period.
