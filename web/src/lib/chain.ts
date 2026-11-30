import {
  bytesToHex,
  bytesToUtf8,
  checksumAddress,
  concatBytes,
  hexToBytes,
  isAddress,
  keccak256Bytes,
  keccak256Utf8,
  privateKeyToAddress,
  signDigest,
} from "./crypto";

export const DEMO_AGENT_PRIVATE_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
export const DEMO_AGENT_ADDRESS = privateKeyToAddress(DEMO_AGENT_PRIVATE_KEY);

export const XLAYER_PRESET = {
  id: "xlayer",
  label: "X Layer Mainnet (196)",
  chainId: 196,
  rpcUrl: "https://rpc.xlayer.tech",
  fallbackRpcs: [
    "https://rpc.xlayer.tech",
    "https://xlayer.drpc.org",
    "https://196.rpc.thirdweb.com",
  ],
  explorerBase: "https://www.oklink.com/xlayer",
  usdt0: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
  usdc: "0xB6CEceAB302E2E4948951eE7843FC24E92933061",
  processorAddress: "0x839bdD6fa7A66416A609A735e11DE5411B98574e",
  containerOpener: "0x536adD8F30f03b69f6fbF29d425A816A0dC50106",
  circuitId: "1",
} as const;

export const XLAYER_TESTNET_PRESET = {
  id: "xlayer-testnet",
  label: "X Layer Testnet (1952)",
  chainId: 1952,
  rpcUrl: "https://testrpc.xlayer.tech",
  explorerBase: "https://www.oklink.com/x-layer-testnet",
  vaultAddress: "0xad1aa003d4515d0e07663f9855928eae90c98e4e",
  naiveAddress: "0x2a278af084e640934094a3d1c14c39c9d90bd120",
  usdt0: "0xbc291fcf43eb24fd5d878aa46b94d059b077e560",
  processorAddress: "0xd16c04801e27005ab390711d81f56675f3541a28",
  containerOpener: "0x1caaee73f44f5e180aa1da24a423a1c8487b494b",
  circuitId: "1",
} as const;

export const ANVIL_PRESET = {
  id: "anvil",
  label: "Local Anvil Fork (8545)",
  chainId: 31337,
  rpcUrl: "http://127.0.0.1:8545",
  explorerBase: "",
  usdt0: "0x779Ded0c9e1022225f8E0630b35a9b54bE713736",
  processorAddress: "0x839bdD6fa7A66416A609A735e11DE5411B98574e",
  containerOpener: "0x536adD8F30f03b69f6fbF29d425A816A0dC50106",
  circuitId: "1",
} as const;

export function explorerTxLink(chainId: number, txHash: string): string | null {
  if (chainId === 196) return `https://www.oklink.com/xlayer/tx/${txHash}`;
  if (chainId === 1952) return `https://www.oklink.com/x-layer-testnet/tx/${txHash}`;
  return null;
}

export interface ClearGateConfig {
  preset: "xlayer" | "xlayer-testnet" | "anvil" | "custom";
  rpcUrl: string;
  chainId: number;
  vaultAddress: string;
  naiveAddress: string;
  cardId: string;
  processorAddress: string;
  containerOpener: string;
  circuitId: string;
  merchantA: string;
  merchantB: string;
  rogueAddress: string;
}

const STORAGE_KEY = "cleargate_config_v1";

export const DEFAULT_CONFIG: ClearGateConfig = {
  preset: "xlayer-testnet",
  rpcUrl: XLAYER_TESTNET_PRESET.rpcUrl,
  chainId: XLAYER_TESTNET_PRESET.chainId,
  vaultAddress: XLAYER_TESTNET_PRESET.vaultAddress,
  naiveAddress: XLAYER_TESTNET_PRESET.naiveAddress,
  cardId: "1",
  processorAddress: XLAYER_TESTNET_PRESET.processorAddress,
  containerOpener: XLAYER_TESTNET_PRESET.containerOpener,
  circuitId: XLAYER_TESTNET_PRESET.circuitId,
  merchantA: "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC",
  merchantB: "0x90F79bf6EB2c4f870365E785982E1f101E93b906",
  rogueAddress: "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc",
};

export function loadConfig(): ClearGateConfig {
  let cfg: ClearGateConfig = { ...DEFAULT_CONFIG };
  try {
    const raw = window.localStorage.getItem(STORAGE_KEY);
    if (raw) {
      const parsed = JSON.parse(raw) as Partial<ClearGateConfig>;
      cfg = { ...cfg, ...parsed };
    }
  } catch {
    // ignore storage errors
  }

  // Query params override stored defaults (?rpc=...&vault=...&card=...&naive=...)
  const search = window.location.search || (window.location.hash.includes("?") ? "?" + window.location.hash.split("?")[1] : "");
  if (search) {
    const p = new URLSearchParams(search);
    const rpc = p.get("rpc");
    const vault = p.get("vault");
    const naive = p.get("naive");
    const card = p.get("card");
    const chainId = p.get("chainId");
    const processor = p.get("processor");
    const circuit = p.get("circuit");
    const merchant = p.get("merchant");
    if (rpc) {
      cfg.rpcUrl = rpc;
      cfg.preset =
        rpc.includes("127.0.0.1") || rpc.includes("localhost")
          ? "anvil"
          : rpc.includes("testrpc.xlayer") || rpc.includes("xlayer-testnet") || chainId === "1952"
          ? "xlayer-testnet"
          : "custom";
    }
    if (vault && isAddress(vault)) cfg.vaultAddress = checksumAddress(vault);
    if (naive && isAddress(naive)) cfg.naiveAddress = checksumAddress(naive);
    if (card && /^\d+$/.test(card)) cfg.cardId = card;
    if (chainId && /^\d+$/.test(chainId)) cfg.chainId = Number(chainId);
    if (processor && isAddress(processor)) cfg.processorAddress = checksumAddress(processor);
    if (circuit && /^\d+$/.test(circuit)) cfg.circuitId = circuit;
    if (merchant && isAddress(merchant)) cfg.merchantA = checksumAddress(merchant);
  }
  return cfg;
}

export function saveConfig(cfg: ClearGateConfig): void {
  try {
    window.localStorage.setItem(STORAGE_KEY, JSON.stringify(cfg));
  } catch {
    // ignore
  }
}

// --- Low-level ABI encoding/decoding ---

function pad32(hexNoPrefix: string): string {
  return hexNoPrefix.padStart(64, "0");
}

function encUint(v: bigint | number | string): string {
  const n = BigInt(v);
  if (n < 0n) throw new Error("Negative uint");
  return pad32(n.toString(16));
}

function encAddr(addr: string): string {
  if (!isAddress(addr)) throw new Error(`Invalid address: ${addr}`);
  return pad32(addr.slice(2).toLowerCase());
}

function encBool(b: boolean): string {
  return encUint(b ? 1n : 0n);
}

function encBytes32(b32: string): string {
  const clean = b32.startsWith("0x") ? b32.slice(2) : b32;
  if (!/^[0-9a-fA-F]{64}$/.test(clean)) throw new Error("Invalid bytes32");
  return clean.toLowerCase();
}

function encDynamicBytes(hexOrBytes: string | Uint8Array): string {
  const raw = typeof hexOrBytes === "string" ? hexToBytes(hexOrBytes) : hexOrBytes;
  const lenWord = encUint(raw.length);
  const paddedHex = bytesToHex(raw).slice(2).padEnd(Math.ceil(raw.length / 32) * 64, "0");
  return lenWord + paddedHex;
}

export function selector(sig: string): string {
  return keccak256Utf8(sig).slice(0, 10);
}

function readWord(hexNoPrefix: string, slot: number): string {
  const start = slot * 64;
  return hexNoPrefix.slice(start, start + 64);
}

function readUint(hexNoPrefix: string, slot: number): bigint {
  const w = readWord(hexNoPrefix, slot);
  return w ? BigInt("0x" + w) : 0n;
}

function readAddr(hexNoPrefix: string, slot: number): `0x${string}` {
  const w = readWord(hexNoPrefix, slot);
  return checksumAddress("0x" + w.slice(24));
}

function readBool(hexNoPrefix: string, slot: number): boolean {
  return readUint(hexNoPrefix, slot) !== 0n;
}

function readDynBytes(hexNoPrefix: string, byteOffset: number): `0x${string}` {
  const charOff = byteOffset * 2;
  if (hexNoPrefix.length < charOff + 64) return "0x";
  const lenWord = hexNoPrefix.slice(charOff, charOff + 64);
  if (!lenWord) return "0x";
  const len = Number(BigInt("0x" + lenWord));
  const dataHex = hexNoPrefix.slice(charOff + 64, charOff + 64 + len * 2);
  return ("0x" + dataHex) as `0x${string}`;
}

function readDynString(hexNoPrefix: string, byteOffset: number): string {
  const hex = readDynBytes(hexNoPrefix, byteOffset);
  return bytesToUtf8(hexToBytes(hex));
}

// --- EIP-712 ClearGateVault SpendingVoucher ---

export interface SpendingVoucher {
  cardId: bigint;
  merchant: `0x${string}`;
  cumulativeAmount: bigint;
  nonce: bigint;
  validUntil: bigint;
  signature: `0x${string}`;
}

const EIP712_DOMAIN_TYPEHASH = keccak256Utf8(
  "EIP712Domain(string name,string version,uint256 chainId,address verifyingContract)"
);
const VOUCHER_TYPEHASH = keccak256Utf8(
  "SpendingVoucher(uint256 cardId,address merchant,uint256 cumulativeAmount,uint256 nonce,uint64 validUntil)"
);
const DOMAIN_NAME_HASH = keccak256Utf8("ClearGateVault");
const DOMAIN_VERSION_HASH = keccak256Utf8("1");

export function computeDomainSeparator(chainId: number, vaultAddress: string): `0x${string}` {
  const encoded =
    encBytes32(EIP712_DOMAIN_TYPEHASH) +
    encBytes32(DOMAIN_NAME_HASH) +
    encBytes32(DOMAIN_VERSION_HASH) +
    encUint(chainId) +
    encAddr(vaultAddress);
  return bytesToHex(keccak256Bytes(hexToBytes("0x" + encoded)));
}

export function hashSpendingVoucher(
  chainId: number,
  vaultAddress: string,
  v: Omit<SpendingVoucher, "signature">
): { domainSeparator: `0x${string}`; structHash: `0x${string}`; digest: `0x${string}` } {
  const domainSeparator = computeDomainSeparator(chainId, vaultAddress);
  const structPayload =
    encBytes32(VOUCHER_TYPEHASH) +
    encUint(v.cardId) +
    encAddr(v.merchant) +
    encUint(v.cumulativeAmount) +
    encUint(v.nonce) +
    encUint(v.validUntil);
  const structHash = bytesToHex(keccak256Bytes(hexToBytes("0x" + structPayload)));
  const digest = bytesToHex(
    keccak256Bytes(
      concatBytes(new Uint8Array([0x19, 0x01]), hexToBytes(domainSeparator), hexToBytes(structHash))
    )
  );
  return { domainSeparator, structHash, digest };
}

export function signSpendingVoucher(
  privateKeyHex: string,
  chainId: number,
  vaultAddress: string,
  v: Omit<SpendingVoucher, "signature">
): {
  voucher: SpendingVoucher;
  digest: `0x${string}`;
  r: `0x${string}`;
  s: `0x${string}`;
  vByte: number;
} {
  const { digest } = hashSpendingVoucher(chainId, vaultAddress, v);
  const sig = signDigest(privateKeyHex, digest);
  return {
    voucher: { ...v, signature: sig.signature },
    digest,
    r: sig.r,
    s: sig.s,
    vByte: sig.v,
  };
}

function encodeVoucherTuple(v: SpendingVoucher): string {
  // SpendingVoucher has 5 static slots + 1 dynamic bytes slot (offset 6 * 32 = 192)
  const head =
    encUint(v.cardId) +
    encAddr(v.merchant) +
    encUint(v.cumulativeAmount) +
    encUint(v.nonce) +
    encUint(v.validUntil) +
    encUint(192);
  return head + encDynamicBytes(v.signature);
}

// --- JSON-RPC & Wallet ---

export async function rpcCall<T = unknown>(
  rpcUrl: string,
  method: string,
  params: unknown[] = []
): Promise<T> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: Date.now() & 0xffff, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${rpcUrl}`);
  const data = (await res.json()) as { result?: T; error?: { message: string; data?: string } };
  if (data.error) {
    const errMsg = data.error.data ? `${data.error.message} (${data.error.data})` : data.error.message;
    throw new Error(errMsg);
  }
  return data.result as T;
}

export async function ethCall(rpcUrl: string, to: string, data: string): Promise<`0x${string}`> {
  return rpcCall<`0x${string}`>(rpcUrl, "eth_call", [{ to, data }, "latest"]);
}

export async function fetchChainId(rpcUrl: string): Promise<number> {
  const hex = await rpcCall<string>(rpcUrl, "eth_chainId", []);
  return Number.parseInt(hex, 16);
}

// --- ClearGateVault Read & Write Encoders ---

export const CARD_STATUS_LABELS = ["Active", "Frozen", "Revoked"] as const;

export interface CardMandateView {
  owner: `0x${string}`;
  guardian: `0x${string}`;
  agentSigner: `0x${string}`;
  circuitContainer: `0x${string}`;
  processorAddress: `0x${string}`;
  circuitId: bigint;
  token: `0x${string}`;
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
  statusLabel: "Active" | "Frozen" | "Revoked";
  circuitState: `0x${string}`;
}

export function encodeGetCard(cardId: bigint): `0x${string}` {
  return (selector("getCard(uint256)") + encUint(cardId)) as `0x${string}`;
}

export function decodeGetCard(rawHex: string): CardMandateView {
  const h = rawHex.startsWith("0x") ? rawHex.slice(2) : rawHex;
  if (h.length < 64 * 27) throw new Error("Empty or truncated getCard response");
  // Single dynamic struct return: slot 0 is byte offset (0x20 = 32 bytes) to tuple body
  const tupleOffsetBytes = Number(readUint(h, 0));
  const body = h.slice(tupleOffsetBytes * 2);
  const csRelOffset = Number(readUint(body, 25));
  const status = Number(readUint(body, 24));
  return {
    owner: readAddr(body, 0),
    guardian: readAddr(body, 1),
    agentSigner: readAddr(body, 2),
    circuitContainer: readAddr(body, 3),
    processorAddress: readAddr(body, 4),
    circuitId: readUint(body, 5),
    token: readAddr(body, 6),
    deposited: readUint(body, 7),
    totalSettled: readUint(body, 8),
    totalProtocolFees: readUint(body, 9),
    withdrawn: readUint(body, 10),
    perPaymentCap: readUint(body, 11),
    dailyCap: readUint(body, 12),
    dailyWindowStart: readUint(body, 13),
    dailySpent: readUint(body, 14),
    totalBudget: readUint(body, 15),
    approvalThreshold: readUint(body, 16),
    expiry: readUint(body, 17),
    gracePeriod: readUint(body, 18),
    revokeEffectiveAt: readUint(body, 19),
    feeBps: Number(readUint(body, 20)),
    allowlistCount: Number(readUint(body, 21)),
    enforceCircuitGate: readBool(body, 22),
    sandboxEnabled: readBool(body, 23),
    status,
    statusLabel: CARD_STATUS_LABELS[status] ?? "Frozen",
    circuitState: readDynBytes(body, csRelOffset),
  };
}

export function encodeRemainingTotalBudget(cardId: bigint): `0x${string}` {
  return (selector("remainingTotalBudget(uint256)") + encUint(cardId)) as `0x${string}`;
}

export function encodeRemainingDailyBudget(cardId: bigint): `0x${string}` {
  return (selector("remainingDailyBudget(uint256)") + encUint(cardId)) as `0x${string}`;
}

export function encodeIsAllowedMerchant(cardId: bigint, merchant: string): `0x${string}` {
  return (selector("isAllowedMerchant(uint256,address)") + encUint(cardId) + encAddr(merchant)) as `0x${string}`;
}

export function encodeMerchantStates(cardId: bigint, merchant: string): `0x${string}` {
  return (selector("merchantStates(uint256,address)") + encUint(cardId) + encAddr(merchant)) as `0x${string}`;
}

export function decodeMerchantStates(rawHex: string): { lastCumulativeAmount: bigint; lastNonce: bigint } {
  const h = rawHex.startsWith("0x") ? rawHex.slice(2) : rawHex;
  return { lastCumulativeAmount: readUint(h, 0), lastNonce: readUint(h, 1) };
}

export function encodeComputeIntentHash(
  cardId: bigint,
  merchant: string,
  deltaAmount: bigint,
  nonce: bigint
): `0x${string}` {
  return (
    selector("computeIntentHash(uint256,address,uint256,uint256)") +
    encUint(cardId) +
    encAddr(merchant) +
    encUint(deltaAmount) +
    encUint(nonce)
  ) as `0x${string}`;
}

export function encodeViewCheckVoucher(cardId: bigint, v: SpendingVoucher): `0x${string}` {
  // (uint256 cardId, SpendingVoucher calldata v) -> slot 0 = cardId, slot 1 = offset 0x40 (64)
  return (
    selector("viewCheckVoucher(uint256,(uint256,address,uint256,uint256,uint64,bytes))") +
    encUint(cardId) +
    encUint(64) +
    encodeVoucherTuple(v)
  ) as `0x${string}`;
}

export function decodeViewCheckVoucher(rawHex: string): { ok: boolean; reasonCode: string; delta: bigint } {
  const h = rawHex.startsWith("0x") ? rawHex.slice(2) : rawHex;
  const ok = readBool(h, 0);
  const strOffset = Number(readUint(h, 1));
  const delta = readUint(h, 2);
  const reasonCode = readDynString(h, strOffset);
  return { ok, reasonCode, delta };
}

export function encodeTrySimulateAndRecord(cardId: bigint, v: SpendingVoucher): `0x${string}` {
  return (
    selector("trySimulateAndRecord(uint256,(uint256,address,uint256,uint256,uint64,bytes))") +
    encUint(cardId) +
    encUint(64) +
    encodeVoucherTuple(v)
  ) as `0x${string}`;
}

export function decodeTrySimulateAndRecord(rawHex: string): { accepted: boolean; reasonCode: string } {
  const h = rawHex.startsWith("0x") ? rawHex.slice(2) : rawHex;
  const accepted = readBool(h, 0);
  const strOffset = Number(readUint(h, 1));
  return { accepted, reasonCode: readDynString(h, strOffset) };
}

export function encodeApproveIntent(cardId: bigint, intentHash: string, expiresAt: bigint): `0x${string}` {
  return (
    selector("approveIntent(uint256,bytes32,uint64)") +
    encUint(cardId) +
    encBytes32(intentHash) +
    encUint(expiresAt)
  ) as `0x${string}`;
}

export function encodeToggleFreeze(cardId: bigint, freeze: boolean): `0x${string}` {
  return (selector("toggleFreeze(uint256,bool)") + encUint(cardId) + encBool(freeze)) as `0x${string}`;
}

export function encodeSyncCircuitLatch(cardId: bigint, circuitInputHex: string): `0x${string}` {
  return (
    selector("syncCircuitLatch(uint256,bytes)") +
    encUint(cardId) +
    encUint(64) +
    encDynamicBytes(circuitInputHex)
  ) as `0x${string}`;
}

export interface AgentTrustScoreView {
  scoreBps: number;
  scorePercent: string;
  tier: "PRIME" | "TRUSTED" | "CAUTION" | "RESTRICTED";
  successfulSettlements: bigint;
  refusalCount: bigint;
  guardianApprovalsUsed: bigint;
  latchTrips: bigint;
  lastReasonHash: string;
}

export function trustTierFromBps(scoreBps: number): "PRIME" | "TRUSTED" | "CAUTION" | "RESTRICTED" {
  if (scoreBps >= 8000) return "PRIME";
  if (scoreBps >= 5000) return "TRUSTED";
  if (scoreBps >= 2500) return "CAUTION";
  return "RESTRICTED";
}

export function encodeGetAgentTrustScore(cardId: bigint): `0x${string}` {
  return (selector("getAgentTrustScore(uint256)") + encUint(cardId)) as `0x${string}`;
}

export function decodeGetAgentTrustScore(rawHex: string): AgentTrustScoreView {
  const h = rawHex.startsWith("0x") ? rawHex.slice(2) : rawHex;
  const scoreBps = Number(readUint(h, 0));
  return {
    scoreBps,
    scorePercent: (scoreBps / 100).toFixed(2),
    tier: trustTierFromBps(scoreBps),
    successfulSettlements: readUint(h, 1),
    refusalCount: readUint(h, 2),
    guardianApprovalsUsed: readUint(h, 3),
    latchTrips: readUint(h, 4),
    lastReasonHash: "0x" + h.slice(5 * 64, 6 * 64).padEnd(64, "0"),
  };
}

export function encodeSyncAutoRiskCircuit(cardId: bigint): `0x${string}` {
  return (selector("syncAutoRiskCircuit(uint256)") + encUint(cardId)) as `0x${string}`;
}

export function encodeTrySimulateAndRecordWithReason(
  cardId: bigint,
  v: SpendingVoucher,
  reasonHash: string
): `0x${string}` {
  return (
    selector("trySimulateAndRecordWithReason(uint256,(uint256,address,uint256,uint256,uint64,bytes),bytes32)") +
    encUint(cardId) +
    encUint(96) +
    encBytes32(reasonHash) +
    encodeVoucherTuple(v)
  ) as `0x${string}`;
}

export function encodeApproveIntentWithReason(
  cardId: bigint,
  intentHash: string,
  expiresAt: bigint,
  reasonHash: string
): `0x${string}` {
  return (
    selector("approveIntentWithReason(uint256,bytes32,uint64,bytes32)") +
    encUint(cardId) +
    encBytes32(intentHash) +
    encUint(expiresAt) +
    encBytes32(reasonHash)
  ) as `0x${string}`;
}

// --- TapeOut Processor & ContainerOpener Encoders ---

export function encodeTapeOutEval(circuitId: bigint, inputsHex: string): `0x${string}` {
  return (
    selector("eval(uint256,bytes)") +
    encUint(circuitId) +
    encUint(64) +
    encDynamicBytes(inputsHex)
  ) as `0x${string}`;
}

export function decodeSingleBytesReturn(rawHex: string): `0x${string}` {
  const h = rawHex.startsWith("0x") ? rawHex.slice(2) : rawHex;
  const off = Number(readUint(h, 0));
  return readDynBytes(h, off);
}

export function encodeIsOpened(circuitsAddr: string, tokenId: bigint): `0x${string}` {
  return (selector("isOpened(address,uint256)") + encAddr(circuitsAddr) + encUint(tokenId)) as `0x${string}`;
}

export function encodeAccountOf(circuitsAddr: string, tokenId: bigint): `0x${string}` {
  return (selector("accountOf(address,uint256)") + encAddr(circuitsAddr) + encUint(tokenId)) as `0x${string}`;
}

// --- Error & Receipt Log Decoders ---

const ERR_SELECTORS: Record<string, { name: string; hasString: boolean }> = {
  [selector("Refused(string)")]: { name: "Refused", hasString: true },
  [selector("Unauthorized(string)")]: { name: "Unauthorized", hasString: true },
  [selector("InvalidConfig(string)")]: { name: "InvalidConfig", hasString: true },
  [selector("Error(string)")]: { name: "Error", hasString: true },
  [selector("CardNotFound()")]: { name: "CardNotFound", hasString: false },
  [selector("NotSandboxCard()")]: { name: "NotSandboxCard", hasString: false },
  [selector("EmptyBatch()")]: { name: "EmptyBatch", hasString: false },
  [selector("GracePeriodActive()")]: { name: "GracePeriodActive", hasString: false },
  [selector("NotRevoked()")]: { name: "NotRevoked", hasString: false },
};

export function decodeRevertError(msg: string): string {
  const match = msg.match(/0x[0-9a-fA-F]{8,}/);
  if (!match) return msg;
  const hex = match[0].toLowerCase();
  const sel = hex.slice(0, 10);
  const info = ERR_SELECTORS[sel];
  if (!info) return msg;
  if (!info.hasString) return info.name;
  try {
    const body = hex.slice(10);
    const strOff = Number(readUint(body, 0));
    const arg = readDynString(body, strOff);
    return `${info.name}(${arg})`;
  } catch {
    return info.name;
  }
}

export interface DecodedReceiptLog {
  index: number;
  address: string;
  event: string;
  fields: Record<string, string>;
}

const TOPIC_BATCH_SETTLED = keccak256Utf8("BatchSettled(uint256,uint256,uint256,uint256)");
const TOPIC_MERCHANT_PAID = keccak256Utf8("MerchantPaid(uint256,address,uint256,uint256)");
const TOPIC_PAYMENT_REFUSED = keccak256Utf8("PaymentRefused(uint256,address,uint256,string)");
const TOPIC_INTENT_APPROVED = keccak256Utf8("IntentApproved(uint256,bytes32,uint64)");
const TOPIC_FREEZE_TOGGLED = keccak256Utf8("CardFreezeToggled(uint256,bool,string)");
const TOPIC_LATCH_SYNCED = keccak256Utf8("CircuitLatchSynced(uint256,bytes,bytes,bool)");
const TOPIC_CARD_REVOKED = keccak256Utf8("CardRevoked(uint256,uint64)");
const TOPIC_DEPOSITED = keccak256Utf8("CollateralDeposited(uint256,address,uint256,uint256)");
const TOPIC_NAIVE_PAID = keccak256Utf8("NaivePaymentExecuted(address,uint256)");
const TOPIC_REASON_BOUND = keccak256Utf8("IntentReasonBound(uint256,bytes32,bytes32)");
const TOPIC_TRUST_UPDATED = keccak256Utf8("TrustTelemetryUpdated(uint256,uint16,uint64,uint64,bytes32)");
const TOPIC_AUTO_RISK = keccak256Utf8("AutoRiskCircuitEvaluated(uint256,bytes1,bool)");

export interface TxReceipt {
  transactionHash: `0x${string}`;
  blockNumber: string;
  status: string;
  gasUsed: string;
  from: string;
  to: string | null;
  logs: Array<{
    address: string;
    topics: string[];
    data: string;
  }>;
}

export function decodeReceiptLogs(receipt: TxReceipt): DecodedReceiptLog[] {
  return receipt.logs.map((log, index): DecodedReceiptLog => {
    const t0 = (log.topics[0] || "").toLowerCase();
    const d = log.data.startsWith("0x") ? log.data.slice(2) : log.data;
    const topicUint = (i: number) => (log.topics[i] ? BigInt(log.topics[i]).toString() : "0");
    const topicAddr = (i: number) =>
      log.topics[i] ? checksumAddress("0x" + log.topics[i].slice(-40)) : "0x0";

    if (t0 === TOPIC_BATCH_SETTLED) {
      return {
        index,
        address: log.address,
        event: "BatchSettled",
        fields: {
          cardId: topicUint(1),
          voucherCount: readUint(d, 0).toString(),
          totalMerchantPayout: formatUnits6(readUint(d, 1)) + " USDT0",
          totalProtocolFee: formatUnits6(readUint(d, 2)) + " USDT0",
        },
      };
    }
    if (t0 === TOPIC_MERCHANT_PAID) {
      return {
        index,
        address: log.address,
        event: "MerchantPaid",
        fields: {
          cardId: topicUint(1),
          merchant: topicAddr(2),
          netAmount: formatUnits6(readUint(d, 0)) + " USDT0",
          feeAmount: formatUnits6(readUint(d, 1)) + " USDT0",
        },
      };
    }
    if (t0 === TOPIC_PAYMENT_REFUSED) {
      const strOff = Number(readUint(d, 1));
      return {
        index,
        address: log.address,
        event: "PaymentRefused",
        fields: {
          cardId: topicUint(1),
          merchant: topicAddr(2),
          delta: formatUnits6(readUint(d, 0)) + " USDT0",
          reasonCode: readDynString(d, strOff),
        },
      };
    }
    if (t0 === TOPIC_INTENT_APPROVED) {
      return {
        index,
        address: log.address,
        event: "IntentApproved",
        fields: {
          cardId: topicUint(1),
          intentHash: log.topics[2] || "",
          expiresAt: new Date(Number(readUint(d, 0)) * 1000).toISOString(),
        },
      };
    }
    if (t0 === TOPIC_FREEZE_TOGGLED) {
      const strOff = Number(readUint(d, 1));
      return {
        index,
        address: log.address,
        event: "CardFreezeToggled",
        fields: {
          cardId: topicUint(1),
          frozen: String(readBool(d, 0)),
          source: readDynString(d, strOff),
        },
      };
    }
    if (t0 === TOPIC_LATCH_SYNCED) {
      const stateOff = Number(readUint(d, 0));
      const outOff = Number(readUint(d, 1));
      return {
        index,
        address: log.address,
        event: "CircuitLatchSynced",
        fields: {
          cardId: topicUint(1),
          newState: readDynBytes(d, stateOff),
          outputs: readDynBytes(d, outOff),
          frozenTriggered: String(readBool(d, 2)),
        },
      };
    }
    if (t0 === TOPIC_CARD_REVOKED) {
      return {
        index,
        address: log.address,
        event: "CardRevoked",
        fields: {
          cardId: topicUint(1),
          revokeEffectiveAt: new Date(Number(readUint(d, 0)) * 1000).toISOString(),
        },
      };
    }
    if (t0 === TOPIC_DEPOSITED) {
      return {
        index,
        address: log.address,
        event: "CollateralDeposited",
        fields: {
          cardId: topicUint(1),
          sender: topicAddr(2),
          amount: formatUnits6(readUint(d, 0)) + " USDT0",
          newDeposited: formatUnits6(readUint(d, 1)) + " USDT0",
        },
      };
    }
    if (t0 === TOPIC_NAIVE_PAID) {
      return {
        index,
        address: log.address,
        event: "NaivePaymentExecuted",
        fields: {
          recipient: topicAddr(1),
          amount: formatUnits6(readUint(d, 0)) + " USDT0",
        },
      };
    }
    if (t0 === TOPIC_REASON_BOUND) {
      return {
        index,
        address: log.address,
        event: "IntentReasonBound",
        fields: {
          cardId: topicUint(1),
          intentHash: log.topics[2] || "",
          reasonHash: "0x" + d.slice(0, 64),
        },
      };
    }
    if (t0 === TOPIC_TRUST_UPDATED) {
      return {
        index,
        address: log.address,
        event: "TrustTelemetryUpdated",
        fields: {
          cardId: topicUint(1),
          score: (Number(readUint(d, 0)) / 100).toFixed(2) + "/100",
          settled: readUint(d, 1).toString(),
          refusals: readUint(d, 2).toString(),
        },
      };
    }
    if (t0 === TOPIC_AUTO_RISK) {
      return {
        index,
        address: log.address,
        event: "AutoRiskCircuitEvaluated",
        fields: {
          cardId: topicUint(1),
          riskInput: "0x" + d.slice(0, 2),
          frozenTriggered: String(readBool(d, 1)),
        },
      };
    }
    return {
      index,
      address: log.address,
      event: `Log(${t0.slice(0, 10)}…)`,
      fields: {
        topics: String(log.topics.length),
        dataBytes: String(d.length / 2),
      },
    };
  });
}

// --- Transaction Execution (Browser Wallet EIP-1193 or Local Anvil Unlocked Account) ---

export interface Eip1193Provider {
  request: (args: { method: string; params?: unknown[] }) => Promise<unknown>;
}

declare global {
  interface Window {
    ethereum?: Eip1193Provider;
  }
}

export async function getWalletAccounts(): Promise<string[]> {
  if (!window.ethereum) return [];
  const res = await window.ethereum.request({ method: "eth_accounts" });
  return Array.isArray(res) ? (res as string[]) : [];
}

export async function connectWallet(): Promise<string[]> {
  if (!window.ethereum) throw new Error("No browser wallet (window.ethereum) detected.");
  const res = await window.ethereum.request({ method: "eth_requestAccounts" });
  return Array.isArray(res) ? (res as string[]) : [];
}

export async function sendContractTx(params: {
  rpcUrl: string;
  to: string;
  data: `0x${string}`;
  from?: string;
  preferAnvilAccount?: boolean;
  expectedChainId?: number;
}): Promise<{ txHash: `0x${string}`; receipt: TxReceipt | null; signerUsed: string }> {
  let txHash: `0x${string}`;
  let signerUsed = params.from || "";

  if (params.preferAnvilAccount) {
    const accounts = await rpcCall<string[]>(params.rpcUrl, "eth_accounts", []);
    const sender = params.from && accounts.some((a) => a.toLowerCase() === params.from!.toLowerCase())
      ? params.from
      : accounts[0];
    if (!sender) throw new Error("No unlocked Anvil accounts on RPC.");
    signerUsed = sender;
    txHash = await rpcCall<`0x${string}`>(params.rpcUrl, "eth_sendTransaction", [
      { from: sender, to: params.to, data: params.data },
    ]);
  } else {
    if (!window.ethereum) {
      throw new Error("Connect an EIP-1193 wallet or switch RPC preset to Local Anvil Fork.");
    }
    if (params.expectedChainId !== undefined) {
      const walletChainHex = (await window.ethereum.request({ method: "eth_chainId" })) as string;
      const walletChainId = Number.parseInt(walletChainHex, 16);
      if (Number.isFinite(walletChainId) && walletChainId !== params.expectedChainId) {
        throw new Error(
          `Wallet network mismatch: browser wallet is on Chain ID ${walletChainId}, expected Chain ID ${params.expectedChainId}. Switch wallet network first.`
        );
      }
    }
    const accounts = await connectWallet();
    const sender = params.from || accounts[0];
    if (!sender) throw new Error("Wallet returned no account.");
    signerUsed = sender;
    txHash = (await window.ethereum.request({
      method: "eth_sendTransaction",
      params: [{ from: sender, to: params.to, data: params.data }],
    })) as `0x${string}`;
  }

  // Poll briefly for receipt
  let receipt: TxReceipt | null = null;
  for (let i = 0; i < 15; i++) {
    receipt = await rpcCall<TxReceipt | null>(params.rpcUrl, "eth_getTransactionReceipt", [txHash]);
    if (receipt) break;
    await new Promise((r) => setTimeout(r, 700));
  }
  return { txHash, receipt, signerUsed };
}

// --- Formatting Helpers ---

export function formatUnits6(val: bigint): string {
  const neg = val < 0n;
  const abs = neg ? -val : val;
  const whole = abs / 1_000_000n;
  const frac = (abs % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return `${neg ? "-" : ""}${whole.toLocaleString("en-US")}${frac ? "." + frac : ".00"}`;
}

export function parseUnits6(input: string): bigint {
  const clean = input.trim();
  if (!/^\d+(\.\d{1,6})?$/.test(clean)) {
    throw new Error("Enter a valid non-negative amount with up to 6 decimals.");
  }
  const [w, f = ""] = clean.split(".");
  return BigInt(w) * 1_000_000n + BigInt(f.padEnd(6, "0"));
}

export function shortAddr(addr: string): string {
  if (!addr || addr.length < 12) return addr;
  return `${addr.slice(0, 6)}…${addr.slice(-4)}`;
}

export function formatUnixTs(sec: bigint | number): string {
  const n = Number(sec);
  if (!n) return "Not set";
  return new Intl.DateTimeFormat(undefined, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(new Date(n * 1000));
}

export function defaultSevenDaysUnix(): number {
  return Math.floor(Date.now() / 1000) + 7 * 24 * 3600;
}

export function defaultSevenDaysLocalInput(): string {
  const d = new Date(Date.now() + 7 * 24 * 3600 * 1000);
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}T${pad(d.getHours())}:${pad(d.getMinutes())}`;
}
