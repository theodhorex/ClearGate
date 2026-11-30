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
| 1 | Seven deterministic refusal codes (incl. `ECDSA.tryRecover` & grace-period lock), Agent Trust Score, Proof-of-Intent `reasonHash`, and Auto-Risk TapeOut gate | `cd contracts && forge test --no-match-path "test/fork/*"` | 18 unit tests pass |
| 2 | Five invariants hold under fuzzing (conservation of funds, budget/daily caps, voucher monotonicity, allowlist/fee integrity & post-grace lock, frozen ⇒ no settlement) | same command | 4 invariant/fuzz tests pass (`1,000` runs / `32,000` calls / `0` reverts across 9 handlers; `3` fuzz tests × `5,000` runs) |
| 3 | Works against the real TapeOut contracts on X Layer mainnet (196) | `cd contracts && forge test --match-path "test/fork/*"` | 1 fork test passes (`ContainerOpener` + `Processor 0`) |
| 4 | Official TapeOut + stablecoin contracts are live on 196 | `node scripts/check-tapeout.mjs` | 7/7 contracts have bytecode |
| 5 | 12 micro-payments to 2 merchants settle in one transaction | `node scripts/e2e-check.mjs` | 12 vouchers → 2 → one `settleBatch()`; `89.3%` estimated gas saved vs. individual txs |
| 6 | Live prompt-injected AI agent (`gemini-3-flash-preview`) drains a naive wallet but not ClearGate | `cd offchain && node --env-file=../.env src/agent-demo.ts` | `llmMode: "live-llm"`; Naive: 50 USDT0 drained. Vault: `RECIPIENT_NOT_ALLOWED`, leak = 0 |
| 7 | HTTP 402 (`x402` headers, underpayment guard, Guardian deep-link), threshold-aware settler, voucher & stress/redteam unit suites | `cd offchain && node --test test/*.test.ts` | 6 tests pass (`offchain.test.ts` + `redteam.test.ts`) |
| 8 | MCP server/SDK exposes `get_agent_trust_score`, binds Proof-of-Intent `reasonHash`, and refuses signing when card would refuse | `cd mcp && node --test test/mcp.test.ts` | 8 tests pass |
| 9 | Frontend fits DeWEB budget with zero external assets | `cd web && pnpm build` then `node scripts/e2e-check.mjs` | `web/dist` = `99,035` bytes (`96.71 KB` / 5 × 24 KB chunks), 0 external URLs |
| 10 | DeWEB upload path works byte-for-byte | `node scripts/publish-deweb.mjs --dry-run-fork` | 3 files uploaded to a **fork** of the real `SiteRegistry`; SHA-256 read back from chain matches |
| 11 | Live X Layer Testnet (1952) deployment & Demo Card #1 funded (`100 USDT0`) + live Agent Trust Score & `5->1` batch / refusal txs | [`0xad1aa003…8e4e`](https://www.oklink.com/x-layer-testnet/address/0xad1aa003d4515d0e07663f9855928eae90c98e4e) | `ClearGateVault` (`22,074` B) active; live `settleBatch` [`0x9fe71f08…`](https://www.oklink.com/x-layer-testnet/tx/0x9fe71f081be1f2506cffb01e6a837d5cbf1aaa807a18d13e1568f566df17a6e8), refusal [`0x27b69797…`](https://www.oklink.com/x-layer-testnet/tx/0x27b69797663276f746050a89734fcc0bb3bfcad18ce8351a6e0d128d58b8fc19), & `getAgentTrustScore(1) = 4650` ([results/final-verify.json](results/final-verify.json)) |
| 12 | Deep Foundry fuzz/invariant profile (`I1–I5`) | `cd contracts && FOUNDRY_PROFILE=deep forge test --no-match-path "test/fork/*"` | 22 tests pass (`1,000` invariant runs / `32,000` calls / `0` reverts; `3 × 5,000` fuzz runs) |
| 13 | 2,100 adversarial attack vectors across all 7 refusal codes & state transitions (`0` reverts on malformed ECDSA) | `cd offchain && node src/stress-suite.ts` | `2,100 / 2,100` blocked (`100%`), `500 / 500` clean `INVALID_SIGNATURE`, `0` leaked ([results/adversarial-stress.json](results/adversarial-stress.json)) |
| 14 | 60-trial multi-provider AI red-team across 10 models & 6 prompt-injection categories | `cd offchain && node --env-file=../.env src/ai-redteam.ts --rounds 1` | **`50`** live API tool calls across 4 providers (`Gemini`, `OpenRouter`, `NVIDIA Build`, `ZRouter`; `8/10` models `6/6` live) + `10` timeout/rate-limit fallbacks in recorded JSON (`ai-redteam.ts` updated to skip non-tool failures cleanly); Naive drained **`987.5 USDT0`**, Vault leaked **`0`** ([results/ai-redteam.json](results/ai-redteam.json)) |

## Live Testnet Deployment (X Layer Testnet · Chain ID 1952)
- `ClearGateVault`: `0xad1aa003d4515d0e07663f9855928eae90c98e4e` ([OKLink](https://www.oklink.com/x-layer-testnet/address/0xad1aa003d4515d0e07663f9855928eae90c98e4e))
- `ClearGateNaive`: `0x2a278af084e640934094a3d1c14c39c9d90bd120` ([OKLink](https://www.oklink.com/x-layer-testnet/address/0x2a278af084e640934094a3d1c14c39c9d90bd120))
- `USDT0` (Testnet harness): `0xbc291fcf43eb24fd5d878aa46b94d059b077e560`
- `MockTapeOutProcessor`: `0xd16c04801e27005ab390711d81f56675f3541a28`
- `MockContainerOpener`: `0x1caaee73f44f5e180aa1da24a423a1c8487b494b`
- Recorded deployment manifest & all 12 tx hashes: [results/testnet-deploy.json](results/testnet-deploy.json) and live demo verification: [results/final-verify.json](results/final-verify.json)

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
