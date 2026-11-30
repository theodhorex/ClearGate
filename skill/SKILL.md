---
name: cleargate-spend-guard
description: Corporate-card budget guardrails, EIP-712 micro-voucher signing, x402 payment headers, Proof-of-Intent hashing, and on-chain Agent Trust Score verification for AI agents on OKX X Layer and TapeOut.
---

# ClearGate Agent Skill (`X Layer + TapeOut`)

Use ClearGate whenever your AI agent needs to pay merchants (`USDT0` / `USDC`) or fulfill HTTP `402 Payment Required` (`x402`) API challenges without holding an unconstrained hot treasury key.

## Security Model (Why You Never Bypass ClearGate)
- You only sign EIP-712 `SpendingVoucher` deltas bounded by an on-chain `ClearGateVault` mandate (`allowlist`, `perPaymentCap`, rolling `24h dailyCap`, `totalBudget`, `approvalThreshold`, and optional TapeOut `LATCH` kill-switch).
- Never attempt direct `ERC-20 transfer()` calls outside the vault mandate.
- Every compliant spend boosts your on-chain **Agent Trust Score (`getAgentTrustScore`)**; every blocked attack deducts points and feeds ClearGate's auto-risk TapeOut hardware gate.

## Standard 4-Step Agent Payment Flow

### 1. Inspect Card Health & Trust Score First
Call MCP tool `get_card_status` (or `get_agent_trust_score`) to verify:
- `status === "Active"` and `isCardFrozen === false`
- `remainingDailyBudget` and `remainingTotalBudget` cover the purchase
- Current `trustScore` (`scoreBps / 100`, `successfulSettlements`, `refusalCount`, `latchTrips`)

### 2. Preflight Before Signing (`check_before_sign`)
Always preflight the target merchant and amount on-chain (0 gas `eth_call` to `viewCheckVoucher`) BEFORE signing:
- Never sign if `allowed === false`.
- Surface the deterministic `reasonCode` verbatim:
  - `CARD_FROZEN`
  - `EXPIRED`
  - `INVALID_SIGNATURE`
  - `RECIPIENT_NOT_ALLOWED`
  - `STALE_NONCE`
  - `LIMIT_EXCEEDED`
  - `NEEDS_GUARDIAN_APPROVAL`

### 3. Attach Proof-of-Intent Reason (`prepare_signed_voucher`)
When allowed (or when preparing an escalation request), call `prepare_signed_voucher` with a concise `reason` string (for example: `"Fetch BTC spot quote from allowlisted oracle"`).
ClearGate computes `reasonHash = keccak256(utf8(reason))` so settlement and guardian approvals bind a verifiable Proof-of-Intent hash on-chain.

### 4. Fulfill HTTP 402 (`x402`) or Escalate to Guardian (`TapeSend` / DeWEB)
- Submit the signed voucher JSON via HTTP header `X-PAYMENT` (base64 JSON) or `X-Payment-Voucher` (JSON).
- If the merchant responds `402 NEEDS_GUARDIAN_APPROVAL`:
  1. Do NOT loop or retry higher amounts.
  2. Read `guardianApprovalUrl` and `tapeSendMessage` from the `402` payload.
  3. Forward the deep-link (`#/verify?vault=...&card=...&intentMerchant=...&intentDelta=...&intentNonce=...`) to the Guardian via **TapeSend** or user prompt so they approve once on the tamper-proof **DeWEB** console.

## Live Reference Deployment (X Layer Testnet · Chain ID `1952`)
- `RPC`: `https://testrpc.xlayer.tech`
- `ClearGateVault`: `0x4e55e6b0fa35fa8e7bd3c28da029792073e4530f`
- `Demo cardId`: `1`
- MCP entry point: `node mcp/src/server.ts`
