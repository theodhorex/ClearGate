export const CLEARGATE_REFUSAL_CODES = [
  "CARD_FROZEN",
  "EXPIRED",
  "INVALID_SIGNATURE",
  "RECIPIENT_NOT_ALLOWED",
  "STALE_NONCE",
  "LIMIT_EXCEEDED",
  "NEEDS_GUARDIAN_APPROVAL",
] as const;

export type ClearGateRefusalCode = (typeof CLEARGATE_REFUSAL_CODES)[number];

export const CLEARGATE_EIP712 = {
  domainName: "ClearGateVault",
  domainVersion: "1",
  types: {
    SpendingVoucher: [
      { name: "cardId", type: "uint256" },
      { name: "merchant", type: "address" },
      { name: "cumulativeAmount", type: "uint256" },
      { name: "nonce", type: "uint256" },
      { name: "validUntil", type: "uint64" },
    ],
  },
} as const;
