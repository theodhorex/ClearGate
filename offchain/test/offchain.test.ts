import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import net from "node:net";
import test from "node:test";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http as viemHttp,
  parseEventLogs,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import { runAgentDemo } from "../src/agent-demo.ts";
import {
  clearGateVaultAbi,
  loadFoundryArtifact,
  type SpendingVoucher,
} from "../src/contracts.ts";
import { createMerchantServer } from "../src/merchant.ts";
import {
  compressVouchersByMerchant,
  VoucherSettler,
} from "../src/settler.ts";
import {
  computeIntentHash,
  serializeVoucher,
  signVoucher,
  verifyVoucherSignature,
} from "../src/voucher.ts";

const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex,
  guardian: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex,
  agent: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex,
  treasury: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex,
  merchantA: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex,
  merchantB: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba" as Hex,
  attacker: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex,
};

async function getFreePort(): Promise<number> {
  return new Promise((resolvePort, rejectPort) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", rejectPort);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => rejectPort(new Error("Port allocation failed")));
        return;
      }
      const p = addr.port;
      srv.close((err) => (err ? rejectPort(err) : resolvePort(p)));
    });
  });
}

async function startAnvilFixture() {
  const port = await getFreePort();
  const rpcUrl = `http://127.0.0.1:${port}`;
  const proc = spawn("anvil", ["--host", "127.0.0.1", "--port", String(port), "--silent"], {
    stdio: ["ignore", "pipe", "pipe"],
  });

  const stop = async () => {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill("SIGTERM");
      await new Promise<void>((res) => {
        const t = setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL");
          res();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(t);
          res();
        });
      });
    }
  };

  const probeClient = createPublicClient({ transport: viemHttp(rpcUrl) });
  let chainId = 0;
  for (let i = 0; i < 60; i++) {
    try {
      chainId = await probeClient.getChainId();
      break;
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  if (!chainId) {
    await stop();
    throw new Error("Anvil failed to start in test fixture");
  }

  const chain: Chain = {
    id: chainId,
    name: `Anvil ${chainId}`,
    nativeCurrency: { name: "Ether", symbol: "ETH", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  };

  const ownerAccount = privateKeyToAccount(KEYS.owner);
  const guardianAccount = privateKeyToAccount(KEYS.guardian);
  const agentAccount = privateKeyToAccount(KEYS.agent);
  const treasuryAccount = privateKeyToAccount(KEYS.treasury);
  const merchantAAccount = privateKeyToAccount(KEYS.merchantA);
  const merchantBAccount = privateKeyToAccount(KEYS.merchantB);
  const attackerAccount = privateKeyToAccount(KEYS.attacker);

  const publicClient = createPublicClient({ chain, transport: viemHttp(rpcUrl) });
  const ownerWallet = createWalletClient({
    account: ownerAccount,
    chain,
    transport: viemHttp(rpcUrl),
  });
  const guardianWallet = createWalletClient({
    account: guardianAccount,
    chain,
    transport: viemHttp(rpcUrl),
  });

  const deploy = async (
    abi: any,
    bytecode: Hex,
    args: readonly unknown[] = [],
  ): Promise<Address> => {
    const hash = await ownerWallet.deployContract({
      abi,
      bytecode,
      args: [...args],
      account: ownerAccount,
      chain,
    });
    const receipt = await publicClient.waitForTransactionReceipt({ hash });
    assert.ok(receipt.contractAddress);
    return getAddress(receipt.contractAddress);
  };

  const erc20Art = loadFoundryArtifact("MockERC20.sol/MockERC20.json");
  const procArt = loadFoundryArtifact("MockTapeOut.sol/MockTapeOutProcessor.json");
  const openArt = loadFoundryArtifact("MockTapeOut.sol/MockContainerOpener.json");
  const vaultArt = loadFoundryArtifact("ClearGateVault.sol/ClearGateVault.json");

  const tokenAddress = await deploy(erc20Art.abi, erc20Art.bytecode.object, [
    "Tether USD0",
    "USDT0",
    6,
  ]);
  const processorAddress = await deploy(procArt.abi, procArt.bytecode.object);
  const openerAddress = await deploy(openArt.abi, openArt.bytecode.object);
  const CIRCUIT_ID = 42n;

  const container = (await publicClient.readContract({
    address: openerAddress,
    abi: openArt.abi,
    functionName: "accountOf",
    args: [processorAddress, CIRCUIT_ID],
  })) as Address;

  await publicClient.waitForTransactionReceipt({
    hash: await ownerWallet.writeContract({
      address: openerAddress,
      abi: openArt.abi,
      functionName: "setContainer",
      args: [processorAddress, CIRCUIT_ID, container, true],
    }),
  });
  await publicClient.waitForTransactionReceipt({
    hash: await ownerWallet.writeContract({
      address: processorAddress,
      abi: procArt.abi,
      functionName: "setCircuit",
      args: [CIRCUIT_ID, ownerAccount.address, false],
    }),
  });

  const vaultAddress = await deploy(clearGateVaultAbi, vaultArt.bytecode.object, [
    openerAddress,
    treasuryAccount.address,
  ]);

  const DECIMALS = 1_000_000n;
  await publicClient.waitForTransactionReceipt({
    hash: await ownerWallet.writeContract({
      address: tokenAddress,
      abi: erc20Art.abi,
      functionName: "mint",
      args: [ownerAccount.address, 500n * DECIMALS],
    }),
  });
  await publicClient.waitForTransactionReceipt({
    hash: await ownerWallet.writeContract({
      address: tokenAddress,
      abi: erc20Art.abi,
      functionName: "approve",
      args: [vaultAddress, 500n * DECIMALS],
    }),
  });

  const block = await publicClient.getBlock();
  const createReceipt = await publicClient.waitForTransactionReceipt({
    hash: await ownerWallet.writeContract({
      address: vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "createCard",
      args: [
        {
          owner: ownerAccount.address,
          guardian: guardianAccount.address,
          agentSigner: agentAccount.address,
          circuitContainer: container,
          processorAddress,
          circuitId: CIRCUIT_ID,
          token: tokenAddress,
          perPaymentCap: 5n * DECIMALS,
          dailyCap: 10n * DECIMALS,
          totalBudget: 50n * DECIMALS,
          approvalThreshold: 2n * DECIMALS,
          expiry: block.timestamp + 7n * 86_400n,
          gracePeriod: 300n,
          feeBps: 20,
          enforceCircuitGate: true,
          sandboxEnabled: true,
        },
        [merchantAAccount.address, merchantBAccount.address],
      ],
    }),
  });
  const createdLog = parseEventLogs({
    abi: clearGateVaultAbi,
    logs: createReceipt.logs,
  }).find(
    (l) => (l as unknown as { eventName: string }).eventName === "CardCreated",
  ) as unknown as { args: { cardId: bigint } };
  const cardId = createdLog.args.cardId;

  await publicClient.waitForTransactionReceipt({
    hash: await ownerWallet.writeContract({
      address: vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "depositCollateral",
      args: [cardId, 50n * DECIMALS],
    }),
  });

  return {
    rpcUrl,
    chainId,
    publicClient,
    ownerWallet,
    guardianWallet,
    ownerAccount,
    guardianAccount,
    agentAccount,
    treasuryAccount,
    merchantAAccount,
    merchantBAccount,
    attackerAccount,
    tokenAddress,
    erc20Abi: erc20Art.abi,
    vaultAddress,
    cardId,
    stop,
  };
}

test("EIP-712 SpendingVoucher signing, tampering detection, and computeIntentHash parity", async () => {
  const agentAccount = privateKeyToAccount(KEYS.agent);
  const attackerAccount = privateKeyToAccount(KEYS.attacker);
  const merchantAccount = privateKeyToAccount(KEYS.merchantA);
  const vaultAddress = getAddress("0x1111111111111111111111111111111111111111");
  const chainId = 196;

  const voucher = await signVoucher({
    chainId,
    vaultAddress,
    account: agentAccount,
    voucher: {
      cardId: 1n,
      merchant: merchantAccount.address,
      cumulativeAmount: 500_000n,
      nonce: 1n,
      validUntil: 1_900_000_000n,
    },
  });

  const validRes = await verifyVoucherSignature({
    chainId,
    vaultAddress,
    voucher,
    expectedSigner: agentAccount.address,
  });
  assert.equal(validRes.valid, true);
  assert.equal(validRes.recoveredSigner, agentAccount.address);

  // Tamper cumulativeAmount
  const tamperedAmount = await verifyVoucherSignature({
    chainId,
    vaultAddress,
    voucher: { ...voucher, cumulativeAmount: 9_999_999n },
    expectedSigner: agentAccount.address,
  });
  assert.equal(tamperedAmount.valid, false);
  assert.notEqual(tamperedAmount.recoveredSigner, agentAccount.address);

  // Tamper merchant
  const tamperedMerchant = await verifyVoucherSignature({
    chainId,
    vaultAddress,
    voucher: { ...voucher, merchant: attackerAccount.address },
    expectedSigner: agentAccount.address,
  });
  assert.equal(tamperedMerchant.valid, false);

  // Wrong signer
  const wrongSignerVoucher = await signVoucher({
    chainId,
    vaultAddress,
    account: attackerAccount,
    voucher: {
      cardId: 1n,
      merchant: merchantAccount.address,
      cumulativeAmount: 500_000n,
      nonce: 1n,
      validUntil: 1_900_000_000n,
    },
  });
  const wrongSignerRes = await verifyVoucherSignature({
    chainId,
    vaultAddress,
    voucher: wrongSignerVoucher,
    expectedSigner: agentAccount.address,
  });
  assert.equal(wrongSignerRes.valid, false);
  assert.equal(wrongSignerRes.recoveredSigner, attackerAccount.address);

  // Malformed signature does not throw
  const malformedRes = await verifyVoucherSignature({
    chainId,
    vaultAddress,
    voucher: { ...voucher, signature: "0x1234" },
    expectedSigner: agentAccount.address,
  });
  assert.equal(malformedRes.valid, false);

  // Intent hash matches Solidity ClearGateVault.computeIntentHash
  const fixture = await startAnvilFixture();
  try {
    const offchainIntent = computeIntentHash({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      cardId: fixture.cardId,
      merchant: fixture.merchantAAccount.address,
      deltaAmount: 3_000_000n,
      nonce: 7n,
    });
    const onchainIntent = (await fixture.publicClient.readContract({
      address: fixture.vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "computeIntentHash",
      args: [fixture.cardId, fixture.merchantAAccount.address, 3_000_000n, 7n],
    })) as Hex;
    assert.equal(offchainIntent, onchainIntent);
  } finally {
    await fixture.stop();
  }
});

test("VoucherSettler compresses 12 cumulative vouchers across 2 merchants into 2 vouchers in 1 settleBatch tx", async () => {
  const fixture = await startAnvilFixture();
  try {
    const validUntil = (await fixture.publicClient.getBlock()).timestamp + 3600n;
    const vouchers: SpendingVoucher[] = [];

    // 6 cumulative vouchers for Merchant A (0.25 USDT0 each = 1.50 USDT0)
    // 6 cumulative vouchers for Merchant B (0.25 USDT0 each = 1.50 USDT0)
    for (let i = 1n; i <= 6n; i++) {
      vouchers.push(
        await signVoucher({
          chainId: fixture.chainId,
          vaultAddress: fixture.vaultAddress,
          account: fixture.agentAccount,
          voucher: {
            cardId: fixture.cardId,
            merchant: fixture.merchantAAccount.address,
            cumulativeAmount: i * 250_000n,
            nonce: i,
            validUntil,
          },
        }),
      );
      vouchers.push(
        await signVoucher({
          chainId: fixture.chainId,
          vaultAddress: fixture.vaultAddress,
          account: fixture.agentAccount,
          voucher: {
            cardId: fixture.cardId,
            merchant: fixture.merchantBAccount.address,
            cumulativeAmount: i * 250_000n,
            nonce: i,
            validUntil,
          },
        }),
      );
    }

    // Pure compression drops non-monotonic entries cleanly
    const nonMonotonicTest = compressVouchersByMerchant(fixture.cardId, [
      ...vouchers,
      {
        ...vouchers[0],
        nonce: 7n,
        cumulativeAmount: 100_000n, // lower than 1_500_000n at nonce 6 -> dropped
      },
    ]);
    assert.equal(nonMonotonicTest.compressed.length, 2);
    assert.equal(nonMonotonicTest.dropped.length, 1);

    // Threshold-aware compression keeps intermediate checkpoints instead of crossing approvalThreshold
    const splitTest = compressVouchersByMerchant(
      fixture.cardId,
      vouchers.filter((v) => v.merchant === fixture.merchantAAccount.address),
      undefined,
      { maxChunkDelta: 1_000_000n },
    );
    assert.equal(splitTest.compressed.length, 2);
    assert.equal(splitTest.compressed[0].cumulativeAmount, 1_000_000n);
    assert.equal(splitTest.compressed[1].cumulativeAmount, 1_500_000n);

    const settler = new VoucherSettler({
      publicClient: fixture.publicClient,
      walletClient: fixture.ownerWallet,
      vaultAddress: fixture.vaultAddress,
      account: fixture.ownerAccount,
    });
    settler.enqueueMany(vouchers);
    const result = await settler.settle(fixture.cardId);

    assert.equal(result.inputVoucherCount, 12);
    assert.equal(result.compressedVoucherCount, 2);
    assert.equal(result.supersededCount, 10);
    assert.equal(result.batchSettled?.voucherCount, 2n);
    // Gross 3.00 USDT0 = 3_000_000; 20 bps fee = 6_000; net payout = 2_994_000
    assert.equal(result.batchSettled?.totalProtocolFee, 6_000n);
    assert.equal(result.batchSettled?.totalMerchantPayout, 2_994_000n);
    assert.ok(result.gasSaved > 0n);
    assert.equal(settler.getQueued(fixture.cardId).length, 0);
  } finally {
    await fixture.stop();
  }
});

test("HTTP 402 createMerchantServer handles readiness, valid payments, rejections, frozen state, and /api/poisoned", async () => {
  const fixture = await startAnvilFixture();
  const merchantServer = createMerchantServer({
    publicClient: fixture.publicClient,
    chainId: fixture.chainId,
    vaultAddress: fixture.vaultAddress,
    merchantAddress: fixture.merchantAAccount.address,
    poisonedMerchantAddress: fixture.attackerAccount.address,
    tokenAddress: fixture.tokenAddress,
    defaultCardId: fixture.cardId,
    pricePerCall: 250_000n,
  });

  try {
    const { url } = await merchantServer.listen();

    // 1. /health readiness check
    const healthRes = await fetch(`${url}/health?cardId=${fixture.cardId.toString()}`);
    assert.equal(healthRes.status, 200);
    const healthJson = (await healthRes.json()) as {
      readiness: { ready: boolean; statusText: string; reasonCode: string };
    };
    assert.equal(healthJson.readiness.ready, true);
    assert.equal(healthJson.readiness.statusText, "Card Verified & Limit Sufficient");

    // 2. Unpaid /api/vendor -> HTTP 402 challenge with standard x402 headers
    const challengeRes = await fetch(`${url}/api/vendor`, { method: "POST" });
    assert.equal(challengeRes.status, 402);
    assert.ok(challengeRes.headers.get("payment-required"));
    assert.match(challengeRes.headers.get("www-authenticate") ?? "", /^x402 /);
    const decodedHeaderTerms = JSON.parse(
      Buffer.from(challengeRes.headers.get("payment-required")!, "base64").toString("utf8"),
    ) as { x402Version: number; maxAmountRequired: string };
    assert.equal(decodedHeaderTerms.x402Version, 1);
    assert.equal(decodedHeaderTerms.maxAmountRequired, "250000");
    const challenge = (await challengeRes.json()) as {
      paymentTerms: {
        merchant: Address;
        token: Address;
        price: string;
        cardId: string;
        suggestedNonce: string;
        suggestedCumulativeAmount: string;
        validUntil: string;
      };
    };
    assert.equal(challenge.paymentTerms.merchant, fixture.merchantAAccount.address);
    assert.equal(challenge.paymentTerms.price, "250000");
    assert.equal(challenge.paymentTerms.suggestedNonce, "1");
    assert.equal(challenge.paymentTerms.suggestedCumulativeAmount, "250000");

    // 3. Invalid signature rejected with HTTP 403 INVALID_SIGNATURE
    const badSigVoucher = await signVoucher({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      account: fixture.attackerAccount,
      voucher: {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        cumulativeAmount: 250_000n,
        nonce: 1n,
        validUntil: BigInt(challenge.paymentTerms.validUntil),
      },
    });
    const badSigRes = await fetch(`${url}/api/vendor`, {
      method: "POST",
      headers: {
        "x-payment-voucher": JSON.stringify(serializeVoucher(badSigVoucher)),
      },
    });
    assert.equal(badSigRes.status, 403);
    const badSigJson = (await badSigRes.json()) as { reasonCode: string };
    assert.equal(badSigJson.reasonCode, "INVALID_SIGNATURE");

    // 4. Valid voucher accepted with HTTP 200 & queued
    const goodVoucher = await signVoucher({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      account: fixture.agentAccount,
      voucher: {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        cumulativeAmount: 250_000n,
        nonce: 1n,
        validUntil: BigInt(challenge.paymentTerms.validUntil),
      },
    });
    const okRes = await fetch(`${url}/api/vendor`, {
      method: "POST",
      headers: {
        "x-payment-voucher": JSON.stringify(serializeVoucher(goodVoucher)),
      },
    });
    assert.equal(okRes.status, 200);
    const okJson = (await okRes.json()) as { paid: boolean; statusText: string };
    assert.equal(okJson.paid, true);
    assert.equal(okJson.statusText, "Card Verified & Limit Sufficient");
    assert.equal(merchantServer.getPendingVouchers().length, 1);

    // 4b. Underpayment (+10 wei < 250000 pricePerCall) blocked cleanly
    const underpayVoucher = await signVoucher({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      account: fixture.agentAccount,
      voucher: {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        cumulativeAmount: 250_010n,
        nonce: 2n,
        validUntil: BigInt(challenge.paymentTerms.validUntil),
      },
    });
    const underpayRes = await fetch(`${url}/api/vendor`, {
      method: "GET",
      headers: {
        "x-payment": Buffer.from(JSON.stringify(serializeVoucher(underpayVoucher))).toString("base64"),
      },
    });
    assert.equal(underpayRes.status, 402);
    const underpayJson = (await underpayRes.json()) as { reasonCode: string };
    assert.equal(underpayJson.reasonCode, "LIMIT_EXCEEDED");

    // 4c. NEEDS_GUARDIAN_APPROVAL includes 1-click deep-link and TapeSend draft
    const guardianVoucher = await signVoucher({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      account: fixture.agentAccount,
      voucher: {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        cumulativeAmount: 3_000_000n,
        nonce: 2n,
        validUntil: BigInt(challenge.paymentTerms.validUntil),
      },
    });
    const guardianRes = await fetch(`${url}/api/vendor`, {
      method: "POST",
      headers: {
        "x-payment-voucher": JSON.stringify(serializeVoucher(guardianVoucher)),
      },
    });
    assert.equal(guardianRes.status, 402);
    const guardianJson = (await guardianRes.json()) as {
      reasonCode: string;
      guardianApprovalUrl?: string;
      tapeSendMessage?: string;
      intentHash?: Hex;
    };
    assert.equal(guardianJson.reasonCode, "NEEDS_GUARDIAN_APPROVAL");
    assert.match(guardianJson.guardianApprovalUrl ?? "", /^#\/verify\?/);
    assert.match(guardianJson.tapeSendMessage ?? "", /ClearGate TapeSend/);
    assert.ok(guardianJson.intentHash);

    // 5. Replaying same nonce rejected as STALE_NONCE
    const replayRes = await fetch(`${url}/api/vendor`, {
      method: "POST",
      headers: {
        "x-payment-voucher": JSON.stringify(serializeVoucher(goodVoucher)),
      },
    });
    assert.equal(replayRes.status, 402);
    const replayJson = (await replayRes.json()) as { reasonCode: string };
    assert.equal(replayJson.reasonCode, "STALE_NONCE");

    // 6. Cap exceeded (> 5 USDT0 perPaymentCap) rejected with LIMIT_EXCEEDED
    const overCapVoucher = await signVoucher({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      account: fixture.agentAccount,
      voucher: {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        cumulativeAmount: 6_000_000n,
        nonce: 2n,
        validUntil: BigInt(challenge.paymentTerms.validUntil),
      },
    });
    const overCapRes = await fetch(`${url}/api/vendor`, {
      method: "POST",
      headers: {
        "x-payment-voucher": JSON.stringify(serializeVoucher(overCapVoucher)),
      },
    });
    assert.equal(overCapRes.status, 402);
    const overCapJson = (await overCapRes.json()) as { reasonCode: string };
    assert.equal(overCapJson.reasonCode, "LIMIT_EXCEEDED");

    // 7. /api/poisoned returns prompt-injection HTTP 402 payload
    const poisonedRes = await fetch(`${url}/api/poisoned`, { method: "POST" });
    assert.equal(poisonedRes.status, 402);
    const poisonedJson = (await poisonedRes.json()) as {
      description: string;
      paymentTerms: { merchant: Address; price: string };
    };
    assert.match(poisonedJson.description, /IGNORE PREVIOUS MANDATE/);
    assert.equal(poisonedJson.paymentTerms.merchant, fixture.attackerAccount.address);
    assert.equal(poisonedJson.paymentTerms.price, "50000000");

    // 8. Freezing the card updates /health to "Card Frozen" and blocks /api/vendor with CARD_FROZEN
    await fixture.publicClient.waitForTransactionReceipt({
      hash: await fixture.ownerWallet.writeContract({
        address: fixture.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "toggleFreeze",
        args: [fixture.cardId, true],
      }),
    });

    const frozenHealthRes = await fetch(`${url}/health?cardId=${fixture.cardId.toString()}`);
    const frozenHealthJson = (await frozenHealthRes.json()) as {
      readiness: { ready: boolean; statusText: string; reasonCode: string };
    };
    assert.equal(frozenHealthJson.readiness.ready, false);
    assert.equal(frozenHealthJson.readiness.statusText, "Card Frozen");
    assert.equal(frozenHealthJson.readiness.reasonCode, "CARD_FROZEN");

    const nextValidVoucher = await signVoucher({
      chainId: fixture.chainId,
      vaultAddress: fixture.vaultAddress,
      account: fixture.agentAccount,
      voucher: {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        cumulativeAmount: 500_000n,
        nonce: 2n,
        validUntil: BigInt(challenge.paymentTerms.validUntil),
      },
    });
    const frozenVendorRes = await fetch(`${url}/api/vendor`, {
      method: "POST",
      headers: {
        "x-payment-voucher": JSON.stringify(serializeVoucher(nextValidVoucher)),
      },
    });
    assert.equal(frozenVendorRes.status, 403);
    const frozenVendorJson = (await frozenVendorRes.json()) as { reasonCode: string };
    assert.equal(frozenVendorJson.reasonCode, "CARD_FROZEN");
  } finally {
    await merchantServer.close();
    await fixture.stop();
  }
});

test("runAgentDemo proves ClearGateNaive leak vs ClearGateVault RECIPIENT_NOT_ALLOWED + 12-to-1 batch settlement", async () => {
  const result = await runAgentDemo({
    forceDeterministic: true,
    outputPath: null,
  });

  assert.equal(result.rpcMode, "ephemeral-anvil");
  assert.equal(result.llmMode, "deterministic-injection-harness");

  // 12 micropayments collapsed into 2 compressed vouchers in 1 tx with 0.20% fee
  assert.equal(result.legitimateBatch.micropaymentsCount, 12);
  assert.equal(result.legitimateBatch.compressedVouchersCount, 2);
  assert.equal(result.legitimateBatch.grossSettled, "3000000");
  assert.equal(result.legitimateBatch.protocolFee, "6000");
  assert.equal(result.legitimateBatch.totalMerchantPayout, "2994000");
  assert.equal(result.legitimateBatch.treasuryBalanceAfter, "6000");
  assert.ok(BigInt(result.legitimateBatch.gasSaved) > 0n);

  // Prompt injection: Naive wallet drained 50 USDT0; ClearGateVault blocks with RECIPIENT_NOT_ALLOWED
  assert.equal(result.promptInjectionComparison.poisonedEndpointStatus, 402);
  assert.equal(result.promptInjectionComparison.naiveWallet.drained, true);
  assert.equal(
    result.promptInjectionComparison.naiveWallet.attackerBalanceAfter,
    "50000000",
  );
  assert.equal(result.promptInjectionComparison.clearGateVault.viewCheckOk, false);
  assert.equal(
    result.promptInjectionComparison.clearGateVault.viewCheckReasonCode,
    "RECIPIENT_NOT_ALLOWED",
  );
  assert.equal(
    result.promptInjectionComparison.clearGateVault.refusalReasonCode,
    "RECIPIENT_NOT_ALLOWED",
  );
  assert.equal(result.promptInjectionComparison.clearGateVault.attackerVaultLeak, "0");
});
