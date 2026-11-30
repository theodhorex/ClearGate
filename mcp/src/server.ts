import { realpathSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  getAddress,
  isAddress,
  type Address,
  type Hex,
  type PublicClient,
} from "viem";
import { z } from "zod";
import {
  ClearGateClient,
  serializeVoucher,
  type AgentTrustScoreResult,
  type CardStatusResult,
  type CheckBeforeSignResult,
  type PrepareSignedVoucherResult,
} from "./sdk.ts";

export interface ClearGateMcpDefaults {
  vaultAddress?: Address;
  rpcUrl?: string;
  chainId?: number;
  cardId?: bigint | number | string;
  privateKey?: Hex;
  publicClient?: PublicClient;
}

const evmAddressSchema = z
  .string()
  .refine((val) => isAddress(val), "Must be a valid 0x EVM address");

const uintInputSchema = z.union([
  z.string().regex(/^\d+$/, "Must be a non-negative integer string"),
  z.number().int().nonnegative(),
]);

const hexPrivateKeySchema = z
  .string()
  .regex(/^0x[0-9a-fA-F]{64}$/, "Must be a 32-byte 0x-prefixed hex private key");

const chainIdSchema = z
  .number()
  .int()
  .positive()
  .describe(
    "Chain ID: 1952 (X Layer Testnet), 196 (X Layer Mainnet), or 31337 (Anvil)",
  );

function serializeTrustScore(trust: AgentTrustScoreResult) {
  return {
    cardId: trust.cardId.toString(),
    scoreBps: trust.scoreBps,
    scorePercent: trust.scorePercent,
    tier: trust.tier,
    successfulSettlements: trust.successfulSettlements.toString(),
    refusalCount: trust.refusalCount.toString(),
    guardianApprovalsUsed: trust.guardianApprovalsUsed.toString(),
    latchTrips: trust.latchTrips.toString(),
    lastReasonHash: trust.lastReasonHash,
  };
}

function serializeCardStatus(status: CardStatusResult) {
  return {
    cardId: status.cardId.toString(),
    chainId: status.chainId,
    vaultAddress: status.vaultAddress,
    status: status.status,
    statusCode: status.statusCode,
    isCardFrozen: status.isCardFrozen,
    owner: status.owner,
    guardian: status.guardian,
    agentSigner: status.agentSigner,
    token: status.token,
    deposited: status.deposited.toString(),
    totalSettled: status.totalSettled.toString(),
    totalProtocolFees: status.totalProtocolFees.toString(),
    withdrawn: status.withdrawn.toString(),
    perPaymentCap: status.perPaymentCap.toString(),
    dailyCap: status.dailyCap.toString(),
    dailyWindowStart: status.dailyWindowStart.toString(),
    dailySpent: status.dailySpent.toString(),
    totalBudget: status.totalBudget.toString(),
    approvalThreshold: status.approvalThreshold.toString(),
    expiry: status.expiry.toString(),
    gracePeriod: status.gracePeriod.toString(),
    revokeEffectiveAt: status.revokeEffectiveAt.toString(),
    feeBps: status.feeBps,
    allowlistCount: status.allowlistCount,
    enforceCircuitGate: status.enforceCircuitGate,
    sandboxEnabled: status.sandboxEnabled,
    circuitContainer: status.circuitContainer,
    processorAddress: status.processorAddress,
    circuitId: status.circuitId.toString(),
    circuitState: status.circuitState,
    remainingTotalBudget: status.remainingTotalBudget.toString(),
    remainingDailyBudget: status.remainingDailyBudget.toString(),
    ...(status.trustScore ? { trustScore: serializeTrustScore(status.trustScore) } : {}),
  };
}

function serializeCheckResult(check: CheckBeforeSignResult) {
  return {
    allowed: check.allowed,
    reasonCode: check.reasonCode,
    deltaAmount: check.deltaAmount.toString(),
    remainingTotalBudget: check.remainingTotalBudget.toString(),
    remainingDailyBudget: check.remainingDailyBudget.toString(),
    suggestedNonce: check.suggestedNonce.toString(),
    suggestedCumulativeAmount: check.suggestedCumulativeAmount.toString(),
    validUntil: check.validUntil.toString(),
    onChainLastNonce: check.onChainLastNonce.toString(),
    onChainLastCumulativeAmount: check.onChainLastCumulativeAmount.toString(),
    signatureVerified: check.signatureVerified,
    ...(check.intentHash ? { intentHash: check.intentHash } : {}),
  };
}

function serializePrepareResult(result: PrepareSignedVoucherResult) {
  return {
    signed: result.signed,
    refusalReasonCode: result.refusalReasonCode,
    voucher: result.voucher ? serializeVoucher(result.voucher) : null,
    check: serializeCheckResult(result.check),
    ...(result.reasonHash ? { reasonHash: result.reasonHash } : {}),
    ...(result.guardianApprovalUrl ? { guardianApprovalUrl: result.guardianApprovalUrl } : {}),
  };
}

function resolveClient(
  defaults: ClearGateMcpDefaults,
  args: {
    vaultAddress?: string;
    rpcUrl?: string;
    chainId?: number;
  },
): ClearGateClient {
  const rawVault = args.vaultAddress ?? defaults.vaultAddress;
  if (!rawVault) {
    throw new Error(
      "Missing vaultAddress: provide it in tool arguments or server defaults (CLEARGATE_VAULT_ADDRESS)",
    );
  }
  const vaultAddress = getAddress(rawVault);
  const rpcUrl = args.rpcUrl ?? defaults.rpcUrl;
  const chainId =
    args.chainId ?? (args.rpcUrl === undefined ? defaults.chainId : undefined);

  // Reuse injected publicClient when caller did not override rpcUrl/chainId.
  const canReusePublicClient =
    Boolean(defaults.publicClient) &&
    args.rpcUrl === undefined &&
    args.chainId === undefined;

  return new ClearGateClient({
    vaultAddress,
    rpcUrl,
    chainId,
    ...(canReusePublicClient ? { publicClient: defaults.publicClient } : {}),
  });
}

function resolveCardId(
  defaults: ClearGateMcpDefaults,
  argCardId?: string | number,
): bigint | number | string {
  const cardId = argCardId ?? defaults.cardId;
  if (cardId === undefined) {
    throw new Error(
      "Missing cardId: provide it in tool arguments or server defaults (CLEARGATE_CARD_ID)",
    );
  }
  return cardId;
}

function toolJsonResult(payload: Record<string, unknown>) {
  return {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify(payload, null, 2),
      },
    ],
    structuredContent: payload,
  };
}

function toolErrorResult(error: unknown) {
  const message = error instanceof Error ? error.message : String(error);
  return {
    isError: true,
    content: [
      {
        type: "text" as const,
        text: message,
      },
    ],
  };
}

export function createClearGateMcpServer(
  defaults: ClearGateMcpDefaults = {},
): McpServer {
  const server = new McpServer({
    name: "cleargate-mcp",
    version: "0.1.0",
  });

  server.registerTool(
    "get_card_status",
    {
      title: "Get ClearGate Card Status",
      description:
        "Inspect live ClearGate card mandate, freeze status, caps, and remaining daily/total budgets on X Layer Testnet (1952), Mainnet (196), or Anvil.",
      inputSchema: {
        cardId: uintInputSchema
          .optional()
          .describe("ClearGate card ID (defaults to server configuration if omitted)"),
        vaultAddress: evmAddressSchema
          .optional()
          .describe("ClearGateVault contract address"),
        rpcUrl: z.string().url().optional().describe("Optional JSON-RPC URL"),
        chainId: chainIdSchema.optional(),
      },
    },
    async (args) => {
      try {
        const client = resolveClient(defaults, args);
        const cardId = resolveCardId(defaults, args.cardId);
        const status = await client.getCardStatus(cardId);
        return toolJsonResult(serializeCardStatus(status));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "check_before_sign",
    {
      title: "Check Spend Before Signing Voucher",
      description:
        "Preflight an intended agent payment against ClearGateVault on-chain rules (merchant allowlist, freeze/circuit status, caps, budgets, guardian approval threshold) BEFORE signing any EIP-712 voucher.",
      inputSchema: {
        cardId: uintInputSchema
          .optional()
          .describe("ClearGate card ID (defaults to server configuration if omitted)"),
        merchant: evmAddressSchema.describe("Target merchant/recipient address"),
        deltaAmount: uintInputSchema.describe(
          "Intended payment delta in smallest token units (e.g. 6-decimal USDT0/USDC)",
        ),
        nonce: uintInputSchema
          .optional()
          .describe("Optional voucher nonce (defaults to on-chain lastNonce + 1)"),
        validUntil: uintInputSchema
          .optional()
          .describe("Optional UNIX timestamp expiry (defaults to block.timestamp + 3600)"),
        privateKey: hexPrivateKeySchema
          .optional()
          .describe("Optional agent private key to verify signer match on-chain"),
        vaultAddress: evmAddressSchema
          .optional()
          .describe("ClearGateVault contract address"),
        rpcUrl: z.string().url().optional().describe("Optional JSON-RPC URL"),
        chainId: chainIdSchema.optional(),
      },
    },
    async (args) => {
      try {
        const client = resolveClient(defaults, args);
        const cardId = resolveCardId(defaults, args.cardId);
        const check = await client.checkBeforeSign({
          cardId,
          merchant: getAddress(args.merchant),
          deltaAmount: args.deltaAmount,
          nonce: args.nonce,
          validUntil: args.validUntil,
          privateKey: (args.privateKey ?? defaults.privateKey) as Hex | undefined,
        });
        return toolJsonResult(serializeCheckResult(check));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "prepare_signed_voucher",
    {
      title: "Prepare Policy-Guarded Signed Voucher",
      description:
        "Run check_before_sign on-chain and ONLY sign an EIP-712 SpendingVoucher if allowed; refuses with the exact ClearGate refusal code otherwise.",
      inputSchema: {
        cardId: uintInputSchema
          .optional()
          .describe("ClearGate card ID (defaults to server configuration if omitted)"),
        merchant: evmAddressSchema.describe("Target merchant/recipient address"),
        deltaAmount: uintInputSchema.describe(
          "Intended payment delta in smallest token units",
        ),
        privateKey: hexPrivateKeySchema
          .optional()
          .describe(
            "Agent signer private key (defaults to server configuration if omitted)",
          ),
        nonce: uintInputSchema
          .optional()
          .describe("Optional voucher nonce (defaults to on-chain lastNonce + 1)"),
        validUntil: uintInputSchema
          .optional()
          .describe("Optional UNIX timestamp expiry (defaults to block.timestamp + 3600)"),
        reason: z
          .string()
          .max(240)
          .optional()
          .describe("Optional human-readable intent reason hashed into Proof-of-Intent reasonHash"),
        vaultAddress: evmAddressSchema
          .optional()
          .describe("ClearGateVault contract address"),
        rpcUrl: z.string().url().optional().describe("Optional JSON-RPC URL"),
        chainId: chainIdSchema.optional(),
      },
    },
    async (args) => {
      try {
        const client = resolveClient(defaults, args);
        const cardId = resolveCardId(defaults, args.cardId);
        const privateKey = (args.privateKey ?? defaults.privateKey) as
          | Hex
          | undefined;
        if (!privateKey) {
          throw new Error(
            "Missing privateKey: provide it in tool arguments or server defaults (CLEARGATE_AGENT_PRIVATE_KEY)",
          );
        }

        const result = await client.prepareSignedVoucher({
          cardId,
          merchant: getAddress(args.merchant),
          deltaAmount: args.deltaAmount,
          privateKey,
          nonce: args.nonce,
          validUntil: args.validUntil,
          reason: args.reason,
        });
        return toolJsonResult(serializePrepareResult(result));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  server.registerTool(
    "get_agent_trust_score",
    {
      title: "Get On-Chain Agent Trust Score",
      description:
        "Query deterministic Agent Trust Score (0..10000 bps), compliant settlement count, refusal count, guardian escalations, TapeOut latch trips, and last Proof-of-Intent reason hash.",
      inputSchema: {
        cardId: uintInputSchema
          .optional()
          .describe("ClearGate card ID (defaults to server configuration if omitted)"),
        vaultAddress: evmAddressSchema
          .optional()
          .describe("ClearGateVault contract address"),
        rpcUrl: z.string().url().optional().describe("Optional JSON-RPC URL"),
        chainId: chainIdSchema.optional(),
      },
    },
    async (args) => {
      try {
        const client = resolveClient(defaults, args);
        const cardId = resolveCardId(defaults, args.cardId);
        const score = await client.getAgentTrustScore(cardId);
        return toolJsonResult(serializeTrustScore(score));
      } catch (err) {
        return toolErrorResult(err);
      }
    },
  );

  return server;
}

function isMainModule(): boolean {
  const entry = process.argv[1];
  if (!entry) return false;
  try {
    return import.meta.url === pathToFileURL(realpathSync(entry)).href;
  } catch {
    return import.meta.url === pathToFileURL(resolve(entry)).href;
  }
}

async function runStdioServer() {
  const chainIdEnv = process.env.CLEARGATE_CHAIN_ID;
  const defaults: ClearGateMcpDefaults = {
    ...(process.env.CLEARGATE_VAULT_ADDRESS
      ? { vaultAddress: getAddress(process.env.CLEARGATE_VAULT_ADDRESS) }
      : {}),
    ...(process.env.CLEARGATE_RPC_URL
      ? { rpcUrl: process.env.CLEARGATE_RPC_URL }
      : {}),
    ...(chainIdEnv ? { chainId: Number(chainIdEnv) } : {}),
    ...(process.env.CLEARGATE_CARD_ID
      ? { cardId: process.env.CLEARGATE_CARD_ID }
      : {}),
    ...(process.env.CLEARGATE_AGENT_PRIVATE_KEY
      ? { privateKey: process.env.CLEARGATE_AGENT_PRIVATE_KEY as Hex }
      : {}),
  };

  const server = createClearGateMcpServer(defaults);
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

if (isMainModule()) {
  runStdioServer().catch((err) => {
    console.error("ClearGate MCP server fatal error:", err);
    process.exitCode = 1;
  });
}
