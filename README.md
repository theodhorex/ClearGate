# ClearGate

**Corporate Mandate Vaults & Batched Micropayment Settlement for AI Agents on X Layer + TapeOut.**

ClearGate separates **collateral & spending authority** from an AI agent's hot signing key:
- The **Owner / Guardian** deposits collateral (such as `USDT0`), defines deterministic spending mandates (allowlisted merchants, per-payment cap, rolling 24-hour cap, total budget, expiry, high-value guardian approval threshold, and optional TapeOut circuit `LATCH` kill-switch), and retains recovery rights after a revocation grace period.
- The **AI Agent (`agentSigner`)** only holds an isolated key that signs off-chain EIP-712 `SpendingVoucher` messages — it can never sweep funds directly or pay unapproved recipients even under prompt injection.
- **Settlers / Merchants** condense dozens of agent micropayments into a single atomic `settleBatch()` settlement on X Layer (`Chain ID 196`) with a `0.20%` (`20 bps`) protocol fee.

---

> Reviewing this project? [JUDGES.md](JUDGES.md) maps every claim to a command and lists the honest limits (including that nothing has been broadcast to a live network yet).

## Repository Structure

```text
cleargate/
├── contracts/          # Foundry project (ClearGateVault, ClearGateNaive, TapeOut interfaces, tests)
├── shared/             # Locked contract ABIs, EIP-712 types, refusal codes, X Layer TapeOut config
├── scripts/            # Verification and E2E scripts (live X Layer read-only checks)
├── offchain/           # HTTP 402 demo merchant, batched settler, AI agent exploit comparison
├── web/                # Lightweight (< 150 KB) Vite + React UI for TapeOut DeWEB
├── mcp/                # Tier 2: Model Context Protocol (MCP) server & ClearGate SDK
└── results/            # Recorded verification outputs and test logs
```

---

## Verified Protocol Guarantees (`ClearGateVault`)

1. **7 Deterministic Refusal Codes:** `CARD_FROZEN`, `EXPIRED`, `INVALID_SIGNATURE`, `RECIPIENT_NOT_ALLOWED`, `STALE_NONCE`, `LIMIT_EXCEEDED`, `NEEDS_GUARDIAN_APPROVAL`.
2. **TapeOut Ecosystem Native Integration (X Layer `196`):**
   - Binds cards to TapeOut `ERC-6551` Circuit Containers and checks TapeOut logic circuits (`eval` / `LATCH`) on-chain (`CARD_FROZEN` fails closed if a circuit reverts).
   - Verifies circuit holder ownership (`ownerOf(circuitId)`) on `createCard()` when linking an active TapeOut processor.
3. **Invariant Suite (`I1–I5`):**
   - `I1`: Funds conservation (`totalSettled + totalProtocolFees + withdrawn <= deposited`)
   - `I2`: Rolling 24-hour cap, per-payment cap, and total budget ceilings
   - `I3`: Monotonic voucher cumulative amounts and strict nonce progression
   - `I4`: Single-use intent approvals bound to exact payment tuple & expiry
   - `I5`: Strict role separation and fail-closed freeze guarantees

---

## Quick Start (Contracts & X Layer Verification)

### Prerequisites
- [Foundry](https://book.getfoundry.sh/) (`forge`, `cast`, `anvil`)
- Node.js `>= 20`

### 1. Install Contract Dependencies
```bash
cd contracts
forge install foundry-rs/forge-std OpenZeppelin/openzeppelin-contracts --no-git
```

### 2. Run Unit & Invariant Tests
```bash
cd contracts
forge test --no-match-path "test/fork/*" -vv
```

### 3. Run Live X Layer Mainnet (`196`) Fork Integration Test
```bash
cd contracts
forge test --match-path "test/fork/*" -vv
```

### 4. Verify Live TapeOut & Stablecoin Contracts on X Layer
```bash
node scripts/check-tapeout.mjs
```

### 5. Run Off-chain 402 Merchant, Settler & Prompt-Injection Benchmark
```bash
cd offchain
pnpm install
node --test test/offchain.test.ts
node src/agent-demo.ts
```

### 6. Build DeWEB Static Frontend (`< 150 KB`) & Run Full Gate 2 E2E Check
```bash
cd web
pnpm install
pnpm build
cd ..
node scripts/e2e-check.mjs
```

### 7. Tier 2 MCP Server & ClearGate SDK
```bash
cd mcp
pnpm install
node --test test/mcp.test.ts
```

### 8. X Layer Testnet (`1952`) Deployment & DeWEB (`196` Fork) Publisher
> Official TapeOut contracts (`ProcessorFactory`, `SiteRegistry`) live only on X Layer Mainnet (`196`), so Testnet (`1952`) uses `DeployClearGateTestnet.s.sol` with interface-compatible TapeOut harnesses and free faucet `OKB` (`https://www.okx.com/xlayer/faucet`).

```bash
# Dry-run deployment simulation against live X Layer Testnet (1952)
node scripts/deploy-testnet.mjs --dry-run

# Live Testnet broadcast (requires free faucet OKB on 1952)
XLAYER_TESTNET_PRIVATE_KEY=0x... node scripts/deploy-testnet.mjs

# Verify chunked DeWEB SiteRegistry upload + byte-for-byte SHA-256 readback on forked X Layer 196
node scripts/publish-deweb.mjs --dry-run-fork
```

---

## Honest Scope & Current Status

- **Completed (Gate 0 & Gate 1):** Live TapeOut/X Layer verification, `ClearGateVault.sol` & `ClearGateNaive.sol`, EIP-712 voucher & batch settlement engine, 13 unit tests, 4 invariant/fuzz suites (`256` runs / `8,192` calls / `0` reverts), and X Layer mainnet fork test.
- **Completed (Phase 2 / Gate 2):** Off-chain HTTP 402 merchant (`offchain/`), 12-to-1 batched `VoucherSettler`, prompt-injection contrast harness (`ClearGateNaive` leak vs `ClearGateVault` `RECIPIENT_NOT_ALLOWED`), sub-`150 KB` DeWEB React frontend (`/`, `/try`, `/verify`) verified on live local Anvil + X Layer `196` fork. *(Agent demo runs deterministically offline or with live LLM when `GEMINI_API_KEY` / `OPENAI_API_KEY` is provided.)*
- **Completed (Phase 3 Testnet & Tier 2 Tooling):** Interactive `mcp/` server (`get_card_status`, `check_before_sign`, `prepare_signed_voucher`) & SDK (`7/7` `node --test` passing), X Layer Testnet (`1952`) deploy pipeline + web preset + `OKLink` explorer support (`DeployClearGateTestnet.s.sol` simulation verified at `~0.000295 OKB`), and DeWEB `SiteRegistry` chunked publisher verified byte-for-byte on forked X Layer `196`.
- **Pending On-Chain Broadcasts:** Live Testnet (`1952`) broadcast waiting for a wallet funded from OKX Testnet Faucet; live Mainnet (`196`) deployment + real DeWEB upload scheduled after Testnet verification.
