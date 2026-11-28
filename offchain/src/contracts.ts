import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import type { Abi, Address, Hex } from "viem";
import {
  CLEARGATE_EIP712,
  CLEARGATE_REFUSAL_CODES,
  type ClearGateRefusalCode,
} from "../../shared/protocol.ts";

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);

export const REPO_ROOT = resolve(__dirname, "../..");
export const SHARED_DIR = resolve(REPO_ROOT, "shared");
export const CONTRACTS_OUT_DIR = resolve(REPO_ROOT, "contracts/out");

function readJsonFile<T>(absolutePath: string): T {
  return JSON.parse(readFileSync(absolutePath, "utf8")) as T;
}

export const clearGateVaultAbi = readJsonFile<Abi>(
  resolve(SHARED_DIR, "abi/ClearGateVault.json"),
);

export const clearGateNaiveAbi = readJsonFile<Abi>(
  resolve(SHARED_DIR, "abi/ClearGateNaive.json"),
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

export interface FoundryArtifact {
  abi: Abi;
  bytecode: {
    object: Hex;
  };
}

export function loadFoundryArtifact(relativeOutPath: string): FoundryArtifact {
  const fullPath = resolve(CONTRACTS_OUT_DIR, relativeOutPath);
  const parsed = readJsonFile<{ abi: Abi; bytecode: { object: Hex } }>(fullPath);
  const bytecodeObject = parsed.bytecode?.object;
  if (!bytecodeObject || bytecodeObject === "0x") {
    throw new Error(`Missing deployable bytecode in artifact: ${fullPath}`);
  }
  return {
    abi: parsed.abi,
    bytecode: {
      object: bytecodeObject.startsWith("0x")
        ? bytecodeObject
        : (`0x${bytecodeObject}` as Hex),
    },
  };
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

export interface CardMandateView {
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
