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
| 6 | Prompt-injected agent drains a naive wallet but not ClearGate | `cd offchain && node src/agent-demo.ts` | Naive: 50 USDT0 drained. Vault: `RECIPIENT_NOT_ALLOWED`, leak = 0 |
| 7 | HTTP 402 merchant, voucher signing, settler | `cd offchain && node --test test/offchain.test.ts` | 4 tests pass |
| 8 | MCP server/SDK refuses to sign when the card would refuse | `cd mcp && node --test test/mcp.test.ts` | 7 tests pass |
| 9 | Frontend fits DeWEB budget with zero external assets | `cd web && pnpm build` then `node scripts/e2e-check.mjs` | `web/dist` = 92,330 bytes (4 × 24 KB chunks), no external URLs |
| 10 | DeWEB upload path works byte-for-byte | `node scripts/publish-deweb.mjs --dry-run-fork` | 3 files uploaded to a **fork** of the real `SiteRegistry`; SHA-256 read back from chain matches |
| 11 | Testnet 1952 deployment is ready | `node scripts/deploy-testnet.mjs --dry-run` | Simulation succeeds, ~7.37 M gas (~0.000295 OKB) |

## Try it yourself without a wallet
Open the built site and go to `#/try`. The demo agent key is shown openly on that page on purpose: it can only sign vouchers for the demo card and has no owner or guardian rights. Each attack button signs a real EIP-712 voucher in the browser and shows the contract's refusal code.

## Honest limits (please read)
- **Nothing has been broadcast to a live network yet.** All results above are local, on Anvil, or on a *fork* of X Layer 196. No transaction hash from a public network exists yet, so there is nothing to verify on OKLink at this time.
- **Testnet 1952 uses mocks for TapeOut.** The official TapeOut contracts exist only on mainnet 196 (0 bytes at their addresses on 1952). The 1952 deployment uses interface-compatible mock processor/container/USDT0 contracts alongside the real `ClearGateVault`.
- **The agent demo is a deterministic injection harness**, not a live language model, unless `GEMINI_API_KEY` or `OPENAI_API_KEY` is set. The `live-llm` code path exists but has not been exercised.
- **The vault cannot stop an agent from spending inside its mandate**: valid vouchers to allowlisted merchants under the caps will pay. The owner can always withdraw the remainder after revocation and the grace period.
- **Not a professional audit**, and no formal verification. Tests and fuzzing only.
- The ~89% gas figure compares one batch against an estimate of individual settlements (single-voucher gas × count), not against 12 separately executed transactions.

## Lineage disclosure
The mandate/refusal-code design builds on the author's earlier NEAR prototype (Scrip). The X Layer contracts, TapeOut integration (circuit gate, container binding), batch settlement, DeWEB frontend, MCP server and tests in this repository were written during the hackathon period.
