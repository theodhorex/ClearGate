import {
  parseEventLogs,
  type Account,
  type Address,
  type Hex,
  type PublicClient,
  type TransactionReceipt,
  type WalletClient,
} from "viem";
import { clearGateVaultAbi, type SpendingVoucher } from "./contracts.ts";

export interface CompressionDropRecord {
  voucher: SpendingVoucher;
  reason: string;
}

export interface CompressionResult {
  cardId: bigint;
  totalInputCount: number;
  compressed: SpendingVoucher[];
  supersededCount: number;
  dropped: CompressionDropRecord[];
}

export interface ValidationFilterResult {
  valid: SpendingVoucher[];
  rejected: Array<{
    voucher: SpendingVoucher;
    reasonCode: string;
    delta: bigint;
  }>;
}

export interface BatchSettledEventStats {
  cardId: bigint;
  voucherCount: bigint;
  totalMerchantPayout: bigint;
  totalProtocolFee: bigint;
}

export interface MerchantPaidEventStats {
  cardId: bigint;
  merchant: Address;
  netAmount: bigint;
  feeAmount: bigint;
}

export interface SettlementResult {
  cardId: bigint;
  txHash: Hex;
  receipt: TransactionReceipt;
  inputVoucherCount: number;
  compressedVoucherCount: number;
  supersededCount: number;
  rejectedCount: number;
  rejected: ValidationFilterResult["rejected"];
  batchSettled: BatchSettledEventStats | null;
  merchantPayments: MerchantPaidEventStats[];
  batchGasUsed: bigint;
  singleVoucherEstimatedGas: bigint;
  estimatedIndividualTotalGas: bigint;
  gasSaved: bigint;
  gasSavingsPercent: number;
}

export function compressVouchersByMerchant(
  cardId: bigint,
  vouchers: readonly SpendingVoucher[],
  onChainBaselines?: ReadonlyMap<string, { lastNonce: bigint; lastCumulativeAmount: bigint }>,
  options?: { maxChunkDelta?: bigint },
): CompressionResult {
  const matching = vouchers.filter((v) => v.cardId === cardId);
  const byMerchant = new Map<string, SpendingVoucher[]>();

  for (const v of matching) {
    const key = v.merchant.toLowerCase();
    const list = byMerchant.get(key);
    if (list) list.push(v);
    else byMerchant.set(key, [v]);
  }

  const compressed: SpendingVoucher[] = [];
  const dropped: CompressionDropRecord[] = [];
  let supersededCount = 0;
  const maxChunkDelta = options?.maxChunkDelta;

  for (const [merchantKey, list] of byMerchant.entries()) {
    const sorted = [...list].sort((a, b) => {
      if (a.nonce !== b.nonce) return a.nonce < b.nonce ? -1 : 1;
      if (a.cumulativeAmount !== b.cumulativeAmount) {
        return a.cumulativeAmount < b.cumulativeAmount ? -1 : 1;
      }
      return 0;
    });

    const baseline = onChainBaselines?.get(merchantKey) ?? {
      lastNonce: 0n,
      lastCumulativeAmount: 0n,
    };

    let currentBest: SpendingVoucher | null = null;
    let tipNonce = baseline.lastNonce;
    let tipCumulative = baseline.lastCumulativeAmount;
    let lastFlushedCumulative = baseline.lastCumulativeAmount;

    for (const candidate of sorted) {
      if (candidate.nonce > tipNonce && candidate.cumulativeAmount > tipCumulative) {
        if (
          maxChunkDelta !== undefined &&
          currentBest !== null &&
          candidate.cumulativeAmount - lastFlushedCumulative > maxChunkDelta
        ) {
          // Flush checkpoint so step delta stays <= threshold/cap
          compressed.push(currentBest);
          lastFlushedCumulative = currentBest.cumulativeAmount;
          currentBest = candidate;
        } else {
          if (currentBest !== null) {
            supersededCount += 1;
          }
          currentBest = candidate;
        }
        tipNonce = candidate.nonce;
        tipCumulative = candidate.cumulativeAmount;
      } else {
        dropped.push({
          voucher: candidate,
          reason: "NON_MONOTONIC_OR_STALE",
        });
      }
    }

    if (currentBest !== null) {
      compressed.push(currentBest);
    }
  }

  return {
    cardId,
    totalInputCount: matching.length,
    compressed,
    supersededCount,
    dropped,
  };
}

export interface VoucherSettlerOptions {
  publicClient: PublicClient;
  walletClient: WalletClient;
  vaultAddress: Address;
  account?: Account;
}

export class VoucherSettler {
  private readonly publicClient: PublicClient;
  private readonly walletClient: WalletClient;
  private readonly vaultAddress: Address;
  private readonly account?: Account;
  private queue: SpendingVoucher[] = [];

  constructor(options: VoucherSettlerOptions) {
    this.publicClient = options.publicClient;
    this.walletClient = options.walletClient;
    this.vaultAddress = options.vaultAddress;
    this.account = options.account ?? options.walletClient.account;
  }

  enqueue(voucher: SpendingVoucher): void {
    this.queue.push(voucher);
  }

  enqueueMany(vouchers: readonly SpendingVoucher[]): void {
    this.queue.push(...vouchers);
  }

  getQueued(cardId?: bigint): SpendingVoucher[] {
    if (cardId === undefined) return [...this.queue];
    return this.queue.filter((v) => v.cardId === cardId);
  }

  clear(cardId?: bigint): void {
    if (cardId === undefined) {
      this.queue = [];
      return;
    }
    this.queue = this.queue.filter((v) => v.cardId !== cardId);
  }

  async fetchOnChainBaselines(
    cardId: bigint,
    vouchers: readonly SpendingVoucher[],
  ): Promise<Map<string, { lastNonce: bigint; lastCumulativeAmount: bigint }>> {
    const uniqueMerchants = Array.from(
      new Set(
        vouchers
          .filter((v) => v.cardId === cardId)
          .map((v) => v.merchant),
      ),
    );

    const baselines = new Map<
      string,
      { lastNonce: bigint; lastCumulativeAmount: bigint }
    >();

    await Promise.all(
      uniqueMerchants.map(async (merchant) => {
        const [lastCumulativeAmount, lastNonce] = (await this.publicClient.readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "merchantStates",
          args: [cardId, merchant],
        })) as readonly [bigint, bigint];
        baselines.set(merchant.toLowerCase(), {
          lastNonce,
          lastCumulativeAmount,
        });
      }),
    );

    return baselines;
  }

  async filterValidVouchers(
    cardId: bigint,
    candidates: readonly SpendingVoucher[],
    maxBatchAggregateDelta?: bigint,
  ): Promise<ValidationFilterResult> {
    const valid: SpendingVoucher[] = [];
    const rejected: ValidationFilterResult["rejected"] = [];
    const merchantTip = new Map<string, bigint>();
    let aggregateDelta = 0n;

    for (const voucher of candidates) {
      const [ok, reasonCode, delta] = (await this.publicClient.readContract({
        address: this.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "viewCheckVoucher",
        args: [cardId, voucher],
      })) as readonly [boolean, string, bigint];

      if (!ok) {
        rejected.push({ voucher, reasonCode, delta });
        continue;
      }

      const key = voucher.merchant.toLowerCase();
      const onChainBase = voucher.cumulativeAmount - delta;
      const prevTip = merchantTip.get(key) ?? onChainBase;
      const incrementalDelta = voucher.cumulativeAmount - prevTip;

      if (incrementalDelta <= 0n) {
        rejected.push({ voucher, reasonCode: "STALE_NONCE", delta: 0n });
        continue;
      }
      if (
        maxBatchAggregateDelta !== undefined &&
        aggregateDelta + incrementalDelta > maxBatchAggregateDelta
      ) {
        rejected.push({
          voucher,
          reasonCode: "LIMIT_EXCEEDED",
          delta: incrementalDelta,
        });
        continue;
      }

      merchantTip.set(key, voucher.cumulativeAmount);
      aggregateDelta += incrementalDelta;
      valid.push(voucher);
    }

    return { valid, rejected };
  }

  async settle(
    cardId: bigint,
    externalVouchers?: readonly SpendingVoucher[],
  ): Promise<SettlementResult> {
    const sourceVouchers = externalVouchers ?? this.queue;
    const [baselines, rawCard, remDaily, remTotal] = await Promise.all([
      this.fetchOnChainBaselines(cardId, sourceVouchers),
      this.publicClient
        .readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "getCard",
          args: [cardId],
        })
        .catch(() => undefined) as Promise<{ perPaymentCap: bigint; approvalThreshold: bigint } | undefined>,
      this.publicClient
        .readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "remainingDailyBudget",
          args: [cardId],
        })
        .catch(() => undefined) as Promise<bigint | undefined>,
      this.publicClient
        .readContract({
          address: this.vaultAddress,
          abi: clearGateVaultAbi,
          functionName: "remainingTotalBudget",
          args: [cardId],
        })
        .catch(() => undefined) as Promise<bigint | undefined>,
    ]);

    const maxChunkDelta =
      rawCard !== undefined
        ? rawCard.approvalThreshold < rawCard.perPaymentCap
          ? rawCard.approvalThreshold
          : rawCard.perPaymentCap
        : undefined;
    const maxBatchAggregate =
      remDaily !== undefined && remTotal !== undefined
        ? remDaily < remTotal
          ? remDaily
          : remTotal
        : undefined;

    const compression = compressVouchersByMerchant(
      cardId,
      sourceVouchers,
      baselines,
      { maxChunkDelta },
    );

    if (compression.compressed.length === 0) {
      throw new Error(`No compressible vouchers found for cardId ${cardId.toString()}`);
    }

    const filtered = await this.filterValidVouchers(
      cardId,
      compression.compressed,
      maxBatchAggregate,
    );
    if (filtered.valid.length === 0) {
      const reasons = filtered.rejected.map((r) => r.reasonCode).join(", ");
      throw new Error(
        `All compressed vouchers failed viewCheckVoucher for cardId ${cardId.toString()}: ${reasons}`,
      );
    }

    const settlerAccount = this.account ?? this.walletClient.account;
    if (!settlerAccount) {
      throw new Error("VoucherSettler requires an account on walletClient or options.account");
    }

    let singleVoucherEstimatedGas = 0n;
    try {
      singleVoucherEstimatedGas = await this.publicClient.estimateContractGas({
        address: this.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "settleBatch",
        args: [cardId, [filtered.valid[0]]],
        account: settlerAccount,
      });
    } catch {
      singleVoucherEstimatedGas = 0n;
    }

    const txHash = await this.walletClient.writeContract({
      address: this.vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "settleBatch",
      args: [cardId, filtered.valid],
      account: settlerAccount,
      chain: this.walletClient.chain ?? null,
    });

    const receipt = await this.publicClient.waitForTransactionReceipt({
      hash: txHash,
    });

    if (receipt.status !== "success") {
      throw new Error(`settleBatch transaction failed: ${txHash}`);
    }

    const parsedLogs = parseEventLogs({
      abi: clearGateVaultAbi,
      logs: receipt.logs,
    });

    let batchSettled: BatchSettledEventStats | null = null;
    const merchantPayments: MerchantPaidEventStats[] = [];

    for (const log of parsedLogs) {
      const typedLog = log as unknown as {
        eventName: string;
        args: Record<string, unknown>;
      };
      if (typedLog.eventName === "BatchSettled") {
        batchSettled = {
          cardId: typedLog.args.cardId as bigint,
          voucherCount: typedLog.args.voucherCount as bigint,
          totalMerchantPayout: typedLog.args.totalMerchantPayout as bigint,
          totalProtocolFee: typedLog.args.totalProtocolFee as bigint,
        };
      } else if (typedLog.eventName === "MerchantPaid") {
        merchantPayments.push({
          cardId: typedLog.args.cardId as bigint,
          merchant: typedLog.args.merchant as Address,
          netAmount: typedLog.args.netAmount as bigint,
          feeAmount: typedLog.args.feeAmount as bigint,
        });
      }
    }

    if (!externalVouchers) {
      this.clear(cardId);
    }

    const batchGasUsed = receipt.gasUsed;
    const estimatedIndividualTotalGas =
      singleVoucherEstimatedGas * BigInt(compression.totalInputCount);
    const gasSaved =
      estimatedIndividualTotalGas > batchGasUsed
        ? estimatedIndividualTotalGas - batchGasUsed
        : 0n;
    const gasSavingsPercent =
      estimatedIndividualTotalGas > 0n
        ? Number((gasSaved * 10_000n) / estimatedIndividualTotalGas) / 100
        : 0;

    return {
      cardId,
      txHash,
      receipt,
      inputVoucherCount: compression.totalInputCount,
      compressedVoucherCount: filtered.valid.length,
      supersededCount: compression.supersededCount,
      rejectedCount: filtered.rejected.length,
      rejected: filtered.rejected,
      batchSettled,
      merchantPayments,
      batchGasUsed,
      singleVoucherEstimatedGas,
      estimatedIndividualTotalGas,
      gasSaved,
      gasSavingsPercent,
    };
  }
}
