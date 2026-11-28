import {
  encodeAbiParameters,
  getAddress,
  isAddress,
  isHex,
  keccak256,
  parseAbiParameters,
  recoverTypedDataAddress,
  type Account,
  type Address,
  type Hex,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  CLEARGATE_EIP712,
  type SerializedSpendingVoucher,
  type SpendingVoucher,
  type UnsignedSpendingVoucher,
} from "./contracts.ts";

export interface ClearGateEip712Domain {
  name: string;
  version: string;
  chainId: number;
  verifyingContract: Address;
}

export function getClearGateEip712Domain(params: {
  chainId: number | bigint;
  vaultAddress: Address;
}): ClearGateEip712Domain {
  return {
    name: CLEARGATE_EIP712.domainName,
    version: CLEARGATE_EIP712.domainVersion,
    chainId: Number(params.chainId),
    verifyingContract: getAddress(params.vaultAddress),
  };
}

export interface SignVoucherParams {
  chainId: number | bigint;
  vaultAddress: Address;
  voucher: UnsignedSpendingVoucher;
  account?: Account;
  walletClient?: WalletClient;
  privateKey?: Hex;
}

export async function signVoucher(
  params: SignVoucherParams,
): Promise<SpendingVoucher> {
  const domain = getClearGateEip712Domain({
    chainId: params.chainId,
    vaultAddress: params.vaultAddress,
  });

  const normalizedMessage = {
    cardId: BigInt(params.voucher.cardId),
    merchant: getAddress(params.voucher.merchant),
    cumulativeAmount: BigInt(params.voucher.cumulativeAmount),
    nonce: BigInt(params.voucher.nonce),
    validUntil: BigInt(params.voucher.validUntil),
  };

  let signature: Hex;
  if (params.walletClient) {
    const signerAccount = params.account ?? params.walletClient.account;
    if (!signerAccount) {
      throw new Error("signVoucher requires an account on walletClient or params.account");
    }
    signature = await params.walletClient.signTypedData({
      account: signerAccount,
      domain,
      types: CLEARGATE_EIP712.types,
      primaryType: "SpendingVoucher",
      message: normalizedMessage,
    });
  } else {
    const localAccount =
      params.account ??
      (params.privateKey ? privateKeyToAccount(params.privateKey) : undefined);
    if (!localAccount || !localAccount.signTypedData) {
      throw new Error(
        "signVoucher requires a local account with signTypedData, walletClient, or privateKey",
      );
    }
    signature = await localAccount.signTypedData({
      domain,
      types: CLEARGATE_EIP712.types,
      primaryType: "SpendingVoucher",
      message: normalizedMessage,
    });
  }

  return {
    ...normalizedMessage,
    signature,
  };
}

export interface VerifyVoucherSignatureResult {
  valid: boolean;
  recoveredSigner: Address | null;
  error?: string;
}

export async function verifyVoucherSignature(params: {
  chainId: number | bigint;
  vaultAddress: Address;
  voucher: SpendingVoucher;
  expectedSigner: Address;
}): Promise<VerifyVoucherSignatureResult> {
  try {
    const { voucher } = params;
    if (!isHex(voucher.signature) || voucher.signature.length < 132) {
      return {
        valid: false,
        recoveredSigner: null,
        error: "Malformed signature hex",
      };
    }

    const recovered = await recoverTypedDataAddress({
      domain: getClearGateEip712Domain({
        chainId: params.chainId,
        vaultAddress: params.vaultAddress,
      }),
      types: CLEARGATE_EIP712.types,
      primaryType: "SpendingVoucher",
      message: {
        cardId: BigInt(voucher.cardId),
        merchant: getAddress(voucher.merchant),
        cumulativeAmount: BigInt(voucher.cumulativeAmount),
        nonce: BigInt(voucher.nonce),
        validUntil: BigInt(voucher.validUntil),
      },
      signature: voucher.signature,
    });

    const expected = getAddress(params.expectedSigner);
    const valid = recovered.toLowerCase() === expected.toLowerCase();
    return {
      valid,
      recoveredSigner: recovered,
      ...(valid ? {} : { error: `Signer mismatch: expected ${expected}, got ${recovered}` }),
    };
  } catch (err) {
    return {
      valid: false,
      recoveredSigner: null,
      error: err instanceof Error ? err.message : "Failed to recover voucher signer",
    };
  }
}

export function computeIntentHash(params: {
  chainId: number | bigint;
  vaultAddress: Address;
  cardId: number | bigint;
  merchant: Address;
  deltaAmount: number | bigint;
  nonce: number | bigint;
}): Hex {
  return keccak256(
    encodeAbiParameters(
      parseAbiParameters("uint256, address, uint256, address, uint256, uint256"),
      [
        BigInt(params.chainId),
        getAddress(params.vaultAddress),
        BigInt(params.cardId),
        getAddress(params.merchant),
        BigInt(params.deltaAmount),
        BigInt(params.nonce),
      ],
    ),
  );
}

export function serializeVoucher(voucher: SpendingVoucher): SerializedSpendingVoucher {
  return {
    cardId: voucher.cardId.toString(),
    merchant: getAddress(voucher.merchant),
    cumulativeAmount: voucher.cumulativeAmount.toString(),
    nonce: voucher.nonce.toString(),
    validUntil: voucher.validUntil.toString(),
    signature: voucher.signature,
  };
}

export function parseVoucherInput(
  raw: string | SerializedSpendingVoucher | SpendingVoucher,
): SpendingVoucher {
  let obj: Record<string, unknown>;
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    const jsonText = trimmed.startsWith("{")
      ? trimmed
      : Buffer.from(trimmed, "base64").toString("utf8");
    obj = JSON.parse(jsonText) as Record<string, unknown>;
  } else {
    obj = raw as unknown as Record<string, unknown>;
  }

  if (
    obj.cardId === undefined ||
    typeof obj.merchant !== "string" ||
    !isAddress(obj.merchant) ||
    obj.cumulativeAmount === undefined ||
    obj.nonce === undefined ||
    obj.validUntil === undefined ||
    typeof obj.signature !== "string" ||
    !isHex(obj.signature)
  ) {
    throw new Error("Invalid SpendingVoucher payload");
  }

  return {
    cardId: BigInt(obj.cardId as string | number | bigint),
    merchant: getAddress(obj.merchant),
    cumulativeAmount: BigInt(obj.cumulativeAmount as string | number | bigint),
    nonce: BigInt(obj.nonce as string | number | bigint),
    validUntil: BigInt(obj.validUntil as string | number | bigint),
    signature: obj.signature,
  };
}
