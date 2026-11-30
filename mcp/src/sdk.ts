import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  defineChain,
  formatUnits,
  getAddress,
  http,
  isAddress,
  isHex,
  keccak256,
  toHex,
  type Abi,
  type Account,
  type Address,
  type Chain,
  type Hex,
  type PublicClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CLEARGATE_EIP712,
  CLEARGATE_REFUSAL_CODES,
  type ClearGateRefusalCode,
} from "../../shared/protocol.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const REPO_ROOT = resolve(__dirname, "../..");
export const SHARED_DIR = resolve(REPO_ROOT, "shared");

function readJsonFile<T>(absolutePath: string): T {
  return JSON.parse(readFileSync(absolutePath, "utf8")) as T;
}

export const clearGateVaultAbi = readJsonFile<Abi>(
  resolve(SHARED_DIR, "abi/ClearGateVault.json"),
);

export interface TapeOutXLayerConfig {
  chainId: number;
  network: string;
  areaCode: number;
  verifiedAt: string;
  rpcs: string[];
  explorer: string;
  tokens: {
    USDT0: { address: Address; decimals: number };
    USDC: { address: Address; decimals: number };
  };
  tapeout: Record<string, unknown>;
}

export const tapeoutXLayerConfig = readJsonFile<TapeOutXLayerConfig>(
  resolve(SHARED_DIR, "tapeout-xlayer.json"),
);

export { CLEARGATE_EIP712, CLEARGATE_REFUSAL_CODES, type ClearGateRefusalCode };

export const CARD_STATUS_LABELS = ["Active", "Frozen", "Revoked"] as const;
export type CardStatusLabel = (typeof CARD_STATUS_LABELS)[number];

/**
 * Structurally valid secp256k1 signature (r=1, s=1, v=27) so OpenZeppelin
 * ECDSA.recover returns a non-zero address without reverting during read-only
 * `viewCheckVoucher` probes when no agent private key is supplied.
 */
export const PROBE_DUMMY_SIGNATURE: Hex =
  `0x${"0".repeat(63)}1${"0".repeat(63)}11b` as Hex;

export interface NetworkPreset {
  chainId: number;
  name: string;
  rpcUrl: string;
  nativeCurrency: { name: string; symbol: string; decimals: number };
  explorer?: string;
}

export const NETWORK_PRESETS: Record<number, NetworkPreset> = {
  1952: {
    chainId: 1952,
    name: "X Layer Testnet",
    rpcUrl: "https://testrpc.xlayer.tech",
    nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
    explorer: "https://www.oklink.com/x-layer-testnet",
  },
  196: {
    chainId: 196,
    name: tapeoutXLayerConfig.network || "X Layer Mainnet",
    rpcUrl: tapeoutXLayerConfig.rpcs[0] ?? "https://rpc.xlayer.tech",
    nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
    explorer: tapeoutXLayerConfig.explorer,
  },
  31337: {
    chainId: 31337,
    name: "Local Anvil",
    rpcUrl: "http://127.0.0.1:8545",
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
  },
};

export function resolveNetworkPreset(chainId?: number): NetworkPreset | undefined {
  if (chainId === undefined) return undefined;
  return NETWORK_PRESETS[chainId];
}

export function createClearGatePublicClient(options: {
  rpcUrl?: string;
  chainId?: number;
}): PublicClient {
  const preset = resolveNetworkPreset(options.chainId);
  const rpcUrl = options.rpcUrl ?? preset?.rpcUrl;
  if (!rpcUrl) {
    throw new Error(
      `Either rpcUrl or a known chainId (${Object.keys(NETWORK_PRESETS).join(", ")}) must be provided`,
    );
  }

  let chain: Chain | undefined;
  if (options.chainId !== undefined) {
    chain = defineChain({
      id: options.chainId,
      name: preset?.name ?? `Chain ${options.chainId}`,
      nativeCurrency: preset?.nativeCurrency ?? {
        name: "Ether",
        symbol: "ETH",
        decimals: 18,
      },
      rpcUrls: {
        default: { http: [rpcUrl] },
      },
    });
  }

  return createPublicClient({
    ...(chain ? { chain } : {}),
    transport: http(rpcUrl),
  });
}

export interface ClearGateClientConfig {
  vaultAddress: Address;
  rpcUrl?: string;
  chainId?: number;
  publicClient?: PublicClient;
}

export interface CardMandate {
  owner: Address;
  guardian: Address;
  agentSigner: Address;
  circuitContainer: Address;
  processorAddress: Address;
  circuitId: bigint;
  token: Address;
  deposited: bigint;
  totalSettled: bigint;
  totalProtocolFees: bigint;
  withdrawn: bigint;
  perPaymentCap: bigint;
  dailyCap: bigint;
  dailyWindowStart: bigint;
  dailySpent: bigint;
  totalBudget: bigint;
  approvalThreshold: bigint;
  expiry: bigint;
  gracePeriod: bigint;
  revokeEffectiveAt: bigint;
  feeBps: number;
  allowlistCount: number;
  enforceCircuitGate: boolean;
  sandboxEnabled: boolean;
  status: number;
  circuitState: Hex;
}

export type TrustTier = "PRIME" | "TRUSTED" | "CAUTION" | "RESTRICTED";

export interface AgentTrustScoreResult {
  cardId: bigint;
  scoreBps: number;
  scorePercent: string;
  tier: TrustTier;
  successfulSettlements: bigint;
  refusalCount: bigint;
  guardianApprovalsUsed: bigint;
  latchTrips: bigint;
  lastReasonHash: Hex;
}

export interface CardStatusResult {
  cardId: bigint;
  chainId: number;
  vaultAddress: Address;
  status: CardStatusLabel | "Unknown";
  statusCode: number;
  isCardFrozen: boolean;
  owner: Address;
  guardian: Address;
  agentSigner: Address;
  token: Address;
  deposited: bigint;
  totalSettled: bigint;
  totalProtocolFees: bigint;
  withdrawn: bigint;
  perPaymentCap: bigint;
  dailyCap: bigint;
  dailyWindowStart: bigint;
  dailySpent: bigint;
  totalBudget: bigint;
  approvalThreshold: bigint;
  expiry: bigint;
  gracePeriod: bigint;
  revokeEffectiveAt: bigint;
  feeBps: number;
  allowlistCount: number;
  enforceCircuitGate: boolean;
  sandboxEnabled: boolean;
  circuitContainer: Address;
  processorAddress: Address;
  circuitId: bigint;
  circuitState: Hex;
  remainingTotalBudget: bigint;
  remainingDailyBudget: bigint;
  trustScore?: AgentTrustScoreResult;
}

export interface SpendingVoucher {
  cardId: bigint;
  merchant: Address;
  cumulativeAmount: bigint;
  nonce: bigint;
  validUntil: bigint;
  signature: Hex;
}

export type UnsignedSpendingVoucher = Omit<SpendingVoucher, "signature">;

export interface SerializedSpendingVoucher {
  cardId: string;
  merchant: Address;
  cumulativeAmount: string;
  nonce: string;
  validUntil: string;
  signature: Hex;
}

export type CheckReasonCode =
  | ClearGateRefusalCode
  | "VERIFIED"
  | "CARD_NOT_FOUND";

export interface CheckBeforeSignParams {
  cardId: bigint | number | string;
  merchant: Address;
  deltaAmount: bigint | number | string;
  nonce?: bigint | number | string;
  validUntil?: bigint | number | string;
  privateKey?: Hex;
  account?: Account;
}

export interface CheckBeforeSignResult {
  allowed: boolean;
  reasonCode: CheckReasonCode;
  deltaAmount: bigint;
  remainingTotalBudget: bigint;
  remainingDailyBudget: bigint;
  suggestedNonce: bigint;
  suggestedCumulativeAmount: bigint;
  validUntil: bigint;
  onChainLastNonce: bigint;
  onChainLastCumulativeAmount: bigint;
  signatureVerified: boolean;
  intentHash?: Hex;
}

export interface PrepareSignedVoucherParams {
  cardId: bigint | number | string;
  merchant: Address;
  deltaAmount: bigint | number | string;
  privateKey: Hex;
  nonce?: bigint | number | string;
  validUntil?: bigint | number | string;
  reason?: string;
  reasonHash?: Hex;
}

export interface PrepareSignedVoucherResult {
  signed: boolean;
  refusalReasonCode: CheckReasonCode | null;
  voucher: SpendingVoucher | null;
  check: CheckBeforeSignResult;
  reasonHash?: Hex;
  guardianApprovalUrl?: string;
}

export function serializeVoucher(
  voucher: SpendingVoucher,
): SerializedSpendingVoucher {
  return {
    cardId: voucher.cardId.toString(),
    merchant: getAddress(voucher.merchant),
    cumulativeAmount: voucher.cumulativeAmount.toString(),
    nonce: voucher.nonce.toString(),
    validUntil: voucher.validUntil.toString(),
    signature: voucher.signature,
  };
}

function normalizeUint(value: bigint | number | string, label: string): bigint {
  try {
    const parsed = BigInt(value);
    if (parsed < 0n) {
      throw new Error(`${label} must be non-negative`);
    }
    return parsed;
  } catch (err) {
    if (err instanceof Error && err.message.includes("non-negative")) {
      throw err;
    }
    throw new Error(`Invalid ${label}: ${String(value)}`);
  }
}

function normalizeAddress(value: string, label: string): Address {
  if (!isAddress(value)) {
    throw new Error(`Invalid ${label} EVM address: ${value}`);
  }
  return getAddress(value);
}

function getClearGateEip712Domain(chainId: number, vaultAddress: Address) {
  return {
    name: CLEARGATE_EIP712.domainName,
    version: CLEARGATE_EIP712.domainVersion,
    chainId,
    verifyingContract: getAddress(vaultAddress),
  };
}

async function signVoucherMessage(params: {
  chainId: number;
  vaultAddress: Address;
  voucher: UnsignedSpendingVoucher;
  privateKey?: Hex;
  account?: Account;
}): Promise<Hex> {
  const localAccount =
    params.account ??
    (params.privateKey ? privateKeyToAccount(params.privateKey) : undefined);

  if (!localAccount || !localAccount.signTypedData) {
    throw new Error("A valid privateKey or local Account with signTypedData is required");
  }

  return localAccount.signTypedData({
    domain: getClearGateEip712Domain(params.chainId, params.vaultAddress),
    types: CLEARGATE_EIP712.types,
    primaryType: "SpendingVoucher",
    message: {
      cardId: params.voucher.cardId,
      merchant: getAddress(params.voucher.merchant),
      cumulativeAmount: params.voucher.cumulativeAmount,
      nonce: params.voucher.nonce,
      validUntil: params.voucher.validUntil,
    },
  });
}

function normalizeCardMandate(raw: Record<string, unknown>): CardMandate {
  return {
    owner: getAddress(String(raw.owner)),
    guardian: getAddress(String(raw.guardian)),
    agentSigner: getAddress(String(raw.agentSigner)),
    circuitContainer: getAddress(String(raw.circuitContainer)),
    processorAddress: getAddress(String(raw.processorAddress)),
    circuitId: BigInt(raw.circuitId as bigint | number | string),
    token: getAddress(String(raw.token)),
    deposited: BigInt(raw.deposited as bigint | number | string),
    totalSettled: BigInt(raw.totalSettled as bigint | number | string),
    totalProtocolFees: BigInt(raw.totalProtocolFees as bigint | number | string),
    withdrawn: BigInt(raw.withdrawn as bigint | number | string),
    perPaymentCap: BigInt(raw.perPaymentCap as bigint | number | string),
    dailyCap: BigInt(raw.dailyCap as bigint | number | string),
    dailyWindowStart: BigInt(raw.dailyWindowStart as bigint | number | string),
    dailySpent: BigInt(raw.dailySpent as bigint | number | string),
    totalBudget: BigInt(raw.totalBudget as bigint | number | string),
    approvalThreshold: BigInt(raw.approvalThreshold as bigint | number | string),
    expiry: BigInt(raw.expiry as bigint | number | string),
    gracePeriod: BigInt(raw.gracePeriod as bigint | number | string),
    revokeEffectiveAt: BigInt(raw.revokeEffectiveAt as bigint | number | string),
    feeBps: Number(raw.feeBps),
    allowlistCount: Number(raw.allowlistCount),
    enforceCircuitGate: Boolean(raw.enforceCircuitGate),
    sandboxEnabled: Boolean(raw.sandboxEnabled),
    status: Number(raw.status),
    circuitState: raw.circuitState as Hex,
  };
}

export class ClearGateClient {
  readonly vaultAddress: Address;
  readonly publicClient: PublicClient;
  private cachedChainId?: number;

  constructor(config: ClearGateClientConfig) {
    this.vaultAddress = normalizeAddress(config.vaultAddress, "vaultAddress");
    this.publicClient =
      config.publicClient ??
      createClearGatePublicClient({
        rpcUrl: config.rpcUrl,
        chainId: config.chainId,
      });
    this.cachedChainId = config.chainId;
  }

  async getChainId(): Promise<number> {
    if (this.cachedChainId === undefined) {
      this.cachedChainId = await this.publicClient.getChainId();
    }
    return this.cachedChainId;
  }

  async getAgentTrustScore(cardIdInput: bigint | number | string): Promise<AgentTrustScoreResult> {
    const cardId = normalizeUint(cardIdInput, "cardId");
    const [scoreBps, successfulSettlements, refusalCount, guardianApprovalsUsed, latchTrips, lastReasonHash] =
      (await this.publicClient.readContract({
        address: this.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "getAgentTrustScore",
        args: [cardId],
      })) as readonly [number, bigint, bigint, bigint, bigint, Hex];

    const scoreNum = Number(scoreBps);
    const tier: TrustTier =
      scoreNum >= 8000 ? "PRIME" : scoreNum >= 5000 ? "TRUSTED" : scoreNum >= 2500 ? "CAUTION" : "RESTRICTED";

    return {
      cardId,
      scoreBps: scoreNum,
      scorePercent: (scoreNum / 100).toFixed(2),
      tier,
      successfulSettlements: BigInt(successfulSettlements),
      refusalCount: BigInt(refusalCount),
      guardianApprovalsUsed: BigInt(guardianApprovalsUsed),
      latchTrips: BigInt(latchTrips),
      lastReasonHash,
    };
  }

  async getCardStatus(cardIdInput: bigint | number | string): Promise<CardStatusResult> {
    const cardId = normalizeUint(cardIdInput, "cardId");
    const [chainId, rawCard, remainingTotalBudget, remainingDailyBudget, trustScore] =
      await Promise.all([
        this.getChainId(),
        this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "getCard",
          args: [cardId],
        }) as Promise<Record<string, unknown>>,
        this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "remainingTotalBudget",
          args: [cardId],
        }) as Promise<bigint>,
        this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "remainingDailyBudget",
          args: [cardId],
        }) as Promise<bigint>,
        this.getAgentTrustScore(cardId).catch(() => undefined),
      ]);

    const card = normalizeCardMandate(rawCard);
    const status = CARD_STATUS_LABELS[card.status] ?? "Unknown";

    return {
      ...card,
      cardId,
      chainId,
      vaultAddress: this.vaultAddress,
      status,
      statusCode: card.status,
      isCardFrozen: card.status === 1,
      remainingTotalBudget: BigInt(remainingTotalBudget),
      remainingDailyBudget: BigInt(remainingDailyBudget),
      ...(trustScore ? { trustScore } : {}),
    };
  }

  async computeIntentHash(params: {
    cardId: bigint | number | string;
    merchant: Address;
    deltaAmount: bigint | number | string;
    nonce: bigint | number | string;
  }): Promise<Hex> {
    const cardId = normalizeUint(params.cardId, "cardId");
    const merchant = normalizeAddress(params.merchant, "merchant");
    const deltaAmount = normalizeUint(params.deltaAmount, "deltaAmount");
    const nonce = normalizeUint(params.nonce, "nonce");

    return (await this.publicClient.readContract({
      address: this.vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "computeIntentHash",
      args: [cardId, merchant, deltaAmount, nonce],
    })) as Hex;
  }

  async checkBeforeSign(
    params: CheckBeforeSignParams,
  ): Promise<CheckBeforeSignResult> {
    const cardId = normalizeUint(params.cardId, "cardId");
    const merchant = normalizeAddress(params.merchant, "merchant");
    const deltaAmount = normalizeUint(params.deltaAmount, "deltaAmount");

    if (params.privateKey !== undefined && !isHex(params.privateKey)) {
      throw new Error("Invalid privateKey hex");
    }

    let cardRaw: Record<string, unknown>;
    try {
      cardRaw = (await this.publicClient.readContract({
        address: this.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "getCard",
        args: [cardId],
      })) as Record<string, unknown>;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes("CardNotFound")) {
        return {
          allowed: false,
          reasonCode: "CARD_NOT_FOUND",
          deltaAmount,
          remainingTotalBudget: 0n,
          remainingDailyBudget: 0n,
          suggestedNonce: 1n,
          suggestedCumulativeAmount: deltaAmount,
          validUntil: 0n,
          onChainLastNonce: 0n,
          onChainLastCumulativeAmount: 0n,
          signatureVerified: false,
        };
      }
      throw err;
    }

    const card = normalizeCardMandate(cardRaw);

    const [chainId, merchantStateRaw, remTotalRaw, remDailyRaw, latestBlock] =
      await Promise.all([
        this.getChainId(),
        this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "merchantStates",
          args: [cardId, merchant],
        }) as Promise<readonly [bigint, bigint]>,
        this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "remainingTotalBudget",
          args: [cardId],
        }) as Promise<bigint>,
        this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "remainingDailyBudget",
          args: [cardId],
        }) as Promise<bigint>,
        this.publicClient.getBlock(),
      ]);

    const onChainLastCumulativeAmount = BigInt(merchantStateRaw[0]);
    const onChainLastNonce = BigInt(merchantStateRaw[1]);
    const remainingTotalBudget = BigInt(remTotalRaw);
    const remainingDailyBudget = BigInt(remDailyRaw);

    const suggestedNonce =
      params.nonce !== undefined
        ? normalizeUint(params.nonce, "nonce")
        : onChainLastNonce + 1n;
    const suggestedCumulativeAmount = onChainLastCumulativeAmount + deltaAmount;
    const validUntil =
      params.validUntil !== undefined
        ? normalizeUint(params.validUntil, "validUntil")
        : latestBlock.timestamp + 3600n;

    const hasRealSigner = Boolean(params.account || params.privateKey);
    const unsignedVoucher: UnsignedSpendingVoucher = {
      cardId,
      merchant,
      cumulativeAmount: suggestedCumulativeAmount,
      nonce: suggestedNonce,
      validUntil,
    };

    const probeSignature = hasRealSigner
      ? await signVoucherMessage({
          chainId,
          vaultAddress: this.vaultAddress,
          voucher: unsignedVoucher,
          privateKey: params.privateKey,
          account: params.account,
        })
      : PROBE_DUMMY_SIGNATURE;

    const probeVoucher: SpendingVoucher = {
      ...unsignedVoucher,
      signature: probeSignature,
    };

    const [viewOk, rawReasonCode] = (await this.publicClient.readContract({
      address: this.vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "viewCheckVoucher",
      args: [cardId, probeVoucher],
    })) as readonly [boolean, string, bigint];

    // If a real signer was supplied, viewCheckVoucher exercised every on-chain rule
    // including ECDSA.recover(card.agentSigner), caps, and guardian approvals.
    if (hasRealSigner) {
      let intentHash: Hex | undefined;
      if (rawReasonCode === "NEEDS_GUARDIAN_APPROVAL") {
        intentHash = await this.computeIntentHash({
          cardId,
          merchant,
          deltaAmount,
          nonce: suggestedNonce,
        });
      }
      return {
        allowed: viewOk,
        reasonCode: (viewOk ? "VERIFIED" : rawReasonCode) as CheckReasonCode,
        deltaAmount,
        remainingTotalBudget,
        remainingDailyBudget,
        suggestedNonce,
        suggestedCumulativeAmount,
        validUntil,
        onChainLastNonce,
        onChainLastCumulativeAmount,
        signatureVerified: true,
        ...(intentHash ? { intentHash } : {}),
      };
    }

    // Without a real signer, viewCheckVoucher still caught CARD_FROZEN (incl. TapeOut
    // circuit kill-switch), EXPIRED, RECIPIENT_NOT_ALLOWED, and STALE_NONCE on-chain.
    if (!viewOk && rawReasonCode !== "INVALID_SIGNATURE") {
      return {
        allowed: false,
        reasonCode: rawReasonCode as CheckReasonCode,
        deltaAmount,
        remainingTotalBudget,
        remainingDailyBudget,
        suggestedNonce,
        suggestedCumulativeAmount,
        validUntil,
        onChainLastNonce,
        onChainLastCumulativeAmount,
        signatureVerified: false,
      };
    }

    // viewCheckVoucher checks signature before caps and guardian approval; evaluate
    // those remaining on-chain policy rules against the live card state read above.
    if (
      deltaAmount > card.perPaymentCap ||
      deltaAmount > remainingDailyBudget ||
      deltaAmount > remainingTotalBudget
    ) {
      return {
        allowed: false,
        reasonCode: "LIMIT_EXCEEDED",
        deltaAmount,
        remainingTotalBudget,
        remainingDailyBudget,
        suggestedNonce,
        suggestedCumulativeAmount,
        validUntil,
        onChainLastNonce,
        onChainLastCumulativeAmount,
        signatureVerified: false,
      };
    }

    if (deltaAmount > card.approvalThreshold) {
      const intentHash = await this.computeIntentHash({
        cardId,
        merchant,
        deltaAmount,
        nonce: suggestedNonce,
      });
      const [approved, used, expiresAt] = (await this.publicClient.readContract({
        address: this.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "approvals",
        args: [cardId, intentHash],
      })) as readonly [boolean, boolean, bigint];

      if (!approved || used || latestBlock.timestamp > expiresAt) {
        return {
          allowed: false,
          reasonCode: "NEEDS_GUARDIAN_APPROVAL",
          deltaAmount,
          remainingTotalBudget,
          remainingDailyBudget,
          suggestedNonce,
          suggestedCumulativeAmount,
          validUntil,
          onChainLastNonce,
          onChainLastCumulativeAmount,
          signatureVerified: false,
          intentHash,
        };
      }
    }

    return {
      allowed: true,
      reasonCode: "VERIFIED",
      deltaAmount,
      remainingTotalBudget,
      remainingDailyBudget,
      suggestedNonce,
      suggestedCumulativeAmount,
      validUntil,
      onChainLastNonce,
      onChainLastCumulativeAmount,
      signatureVerified: false,
    };
  }

  async prepareSignedVoucher(
    params: PrepareSignedVoucherParams,
  ): Promise<PrepareSignedVoucherResult> {
    if (!params.privateKey || !isHex(params.privateKey)) {
      throw new Error("prepareSignedVoucher requires a valid hex privateKey");
    }

    const reasonHash =
      params.reasonHash ??
      (params.reason && params.reason.trim().length > 0
        ? keccak256(toHex(params.reason.trim()))
        : undefined);

    // Always preflight before signing; passing privateKey also checks signer match on-chain.
    const check = await this.checkBeforeSign({
      cardId: params.cardId,
      merchant: params.merchant,
      deltaAmount: params.deltaAmount,
      nonce: params.nonce,
      validUntil: params.validUntil,
      privateKey: params.privateKey,
    });

    if (!check.allowed) {
      let guardianApprovalUrl: string | undefined;
      if (check.reasonCode === "NEEDS_GUARDIAN_APPROVAL") {
        const cid = normalizeUint(params.cardId, "cardId");
        const chainId = await this.getChainId();
        const q = new URLSearchParams({
          vault: this.vaultAddress,
          card: cid.toString(),
          chainId: String(chainId),
          intentMerchant: normalizeAddress(params.merchant, "merchant"),
          intentDelta: formatUnits(check.deltaAmount, 6),
          intentNonce: check.suggestedNonce.toString(),
        });
        if (check.intentHash) q.set("intentHash", check.intentHash);
        if (reasonHash) q.set("reasonHash", reasonHash);
        guardianApprovalUrl = `#/verify?${q.toString()}`;
      }
      return {
        signed: false,
        refusalReasonCode: check.reasonCode,
        voucher: null,
        check,
        ...(reasonHash ? { reasonHash } : {}),
        ...(guardianApprovalUrl ? { guardianApprovalUrl } : {}),
      };
    }

    const cardId = normalizeUint(params.cardId, "cardId");
    const merchant = normalizeAddress(params.merchant, "merchant");
    const chainId = await this.getChainId();

    const unsignedVoucher: UnsignedSpendingVoucher = {
      cardId,
      merchant,
      cumulativeAmount: check.suggestedCumulativeAmount,
      nonce: check.suggestedNonce,
      validUntil: check.validUntil,
    };

    const signature = await signVoucherMessage({
      chainId,
      vaultAddress: this.vaultAddress,
      voucher: unsignedVoucher,
      privateKey: params.privateKey,
    });

    const voucher: SpendingVoucher = {
      ...unsignedVoucher,
      signature,
    };

    // Re-verify the real signed voucher on-chain via viewCheckVoucher before returning.
    const [ok, reasonCode] = (await this.publicClient.readContract({
      address: this.vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "viewCheckVoucher",
      args: [cardId, voucher],
    })) as readonly [boolean, string, bigint];

    if (!ok) {
      return {
        signed: false,
        refusalReasonCode: reasonCode as CheckReasonCode,
        voucher: null,
        check: {
          ...check,
          allowed: false,
          reasonCode: reasonCode as CheckReasonCode,
        },
        ...(reasonHash ? { reasonHash } : {}),
      };
    }

    return {
      signed: true,
      refusalReasonCode: null,
      voucher,
      check,
      ...(reasonHash ? { reasonHash } : {}),
    };
  }
}

export async function getCardStatus(
  config: ClearGateClientConfig,
  cardId: bigint | number | string,
): Promise<CardStatusResult> {
  return new ClearGateClient(config).getCardStatus(cardId);
}

export async function checkBeforeSign(
  config: ClearGateClientConfig,
  params: CheckBeforeSignParams,
): Promise<CheckBeforeSignResult> {
  return new ClearGateClient(config).checkBeforeSign(params);
}

export async function prepareSignedVoucher(
  config: ClearGateClientConfig,
  params: PrepareSignedVoucherParams,
): Promise<PrepareSignedVoucherResult> {
  return new ClearGateClient(config).prepareSignedVoucher(params);
}
