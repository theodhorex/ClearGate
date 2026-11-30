import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { readFileSync } from "node:fs";
import net from "node:net";
import { resolve } from "node:path";
import test from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import {
  createPublicClient,
  createWalletClient,
  getAddress,
  http as viemHttp,
  parseEventLogs,
  type Abi,
  type Address,
  type Chain,
  type Hex,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  ClearGateClient,
  REPO_ROOT,
  checkBeforeSign,
  clearGateVaultAbi,
  getCardStatus,
  prepareSignedVoucher,
} from "../src/sdk.ts";
import { createClearGateMcpServer } from "../src/server.ts";

const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex,
  guardian: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex,
  agent: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex,
  treasury: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex,
  merchantA: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex,
  merchantB: "0x8b3a350cf5c34c9194ca85829a2df0ec3153be0318b5e2d3348e872092edffba" as Hex,
  attacker: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex,
};

function loadFoundryArtifact(relativeOutPath: string): {
  abi: Abi;
  bytecode: { object: Hex };
} {
  const fullPath = resolve(REPO_ROOT, "contracts/out", relativeOutPath);
  const parsed = JSON.parse(readFileSync(fullPath, "utf8")) as {
    abi: Abi;
    bytecode: { object: Hex };
  };
  const object = parsed.bytecode.object;
  return {
    abi: parsed.abi,
    bytecode: {
      object: object.startsWith("0x") ? object : (`0x${object}` as Hex),
    },
  };
}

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
  const proc = spawn(
    "anvil",
    ["--host", "127.0.0.1", "--port", String(port), "--silent"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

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
    abi: Abi,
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
    tokenAbi: erc20Art.abi,
    vaultAddress,
    cardId,
    DECIMALS,
    stop,
  };
}

function parseToolPayload<T>(result: {
  isError?: boolean;
  content: Array<{ type: string; text?: string }>;
  structuredContent?: Record<string, unknown>;
}): T {
  assert.notEqual(result.isError, true, `Unexpected MCP tool error: ${result.content[0]?.text}`);
  if (result.structuredContent) {
    return result.structuredContent as T;
  }
  const textBlock = result.content.find((c) => c.type === "text");
  assert.ok(textBlock?.text, "Expected text content from MCP tool");
  return JSON.parse(textBlock.text) as T;
}

test("ClearGate MCP Server & SDK end-to-end integration against Anvil", async (t) => {
  const fixture = await startAnvilFixture();
  const mcpServer = createClearGateMcpServer({
    vaultAddress: fixture.vaultAddress,
    rpcUrl: fixture.rpcUrl,
    chainId: fixture.chainId,
    cardId: fixture.cardId,
  });
  const mcpClient = new Client(
    { name: "cleargate-test-client", version: "0.1.0" },
    { capabilities: {} },
  );

  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await Promise.all([
    mcpServer.connect(serverTransport),
    mcpClient.connect(clientTransport),
  ]);

  t.after(async () => {
    await mcpClient.close();
    await mcpServer.close();
    await fixture.stop();
  });

  await t.test("exposes the 4 ClearGate MCP tools", async () => {
    const listed = await mcpClient.listTools();
    const names = listed.tools.map((tool) => tool.name).sort();
    assert.deepEqual(names, [
      "check_before_sign",
      "get_agent_trust_score",
      "get_card_status",
      "prepare_signed_voucher",
    ]);
  });

  await t.test("get_agent_trust_score returns on-chain Agent Trust Score telemetry", async () => {
    const res = await mcpClient.callTool({
      name: "get_agent_trust_score",
      arguments: {},
    });
    const score = parseToolPayload<Record<string, unknown>>(
      res as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(score.scoreBps, 5000);
    assert.equal(score.tier, "TRUSTED");
    assert.equal(score.successfulSettlements, "0");
    assert.equal(score.refusalCount, "0");
  });

  await t.test("get_card_status returns live collateral, caps, and Active status", async () => {
    const res = await mcpClient.callTool({
      name: "get_card_status",
      arguments: {},
    });
    const payload = parseToolPayload<Record<string, unknown>>(
      res as Parameters<typeof parseToolPayload>[0],
    );

    assert.equal(payload.cardId, fixture.cardId.toString());
    assert.equal(payload.status, "Active");
    assert.equal(payload.isCardFrozen, false);
    assert.equal(payload.deposited, (50n * fixture.DECIMALS).toString());
    assert.equal(payload.perPaymentCap, (5n * fixture.DECIMALS).toString());
    assert.equal(payload.dailyCap, (10n * fixture.DECIMALS).toString());
    assert.equal(payload.totalBudget, (50n * fixture.DECIMALS).toString());
    assert.equal(payload.approvalThreshold, (2n * fixture.DECIMALS).toString());
    assert.equal(payload.remainingTotalBudget, (50n * fixture.DECIMALS).toString());
    assert.equal(payload.remainingDailyBudget, (10n * fixture.DECIMALS).toString());

    const sdkStatus = await getCardStatus(
      {
        vaultAddress: fixture.vaultAddress,
        rpcUrl: fixture.rpcUrl,
        chainId: fixture.chainId,
      },
      fixture.cardId,
    );
    assert.equal(sdkStatus.status, "Active");
    assert.equal(sdkStatus.isCardFrozen, false);
    assert.equal(sdkStatus.deposited, 50n * fixture.DECIMALS);
  });

  await t.test("check_before_sign predicts VERIFIED, RECIPIENT_NOT_ALLOWED, LIMIT_EXCEEDED, and NEEDS_GUARDIAN_APPROVAL", async () => {
    // 1. Valid allowlisted merchant under threshold (1.5 USDT0 <= 2.0 USDT0)
    const allowedRes = await mcpClient.callTool({
      name: "check_before_sign",
      arguments: {
        merchant: fixture.merchantAAccount.address,
        deltaAmount: (1_500_000n).toString(),
      },
    });
    const allowedPayload = parseToolPayload<Record<string, unknown>>(
      allowedRes as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(allowedPayload.allowed, true);
    assert.equal(allowedPayload.reasonCode, "VERIFIED");
    assert.equal(allowedPayload.suggestedNonce, "1");
    assert.equal(allowedPayload.suggestedCumulativeAmount, "1500000");

    // 2. Rogue attacker not on allowlist
    const rogueRes = await mcpClient.callTool({
      name: "check_before_sign",
      arguments: {
        merchant: fixture.attackerAccount.address,
        deltaAmount: (1_000_000n).toString(),
      },
    });
    const roguePayload = parseToolPayload<Record<string, unknown>>(
      rogueRes as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(roguePayload.allowed, false);
    assert.equal(roguePayload.reasonCode, "RECIPIENT_NOT_ALLOWED");

    // 3. Above per-payment cap (6 USDT0 > 5 USDT0)
    const capRes = await mcpClient.callTool({
      name: "check_before_sign",
      arguments: {
        merchant: fixture.merchantAAccount.address,
        deltaAmount: (6n * fixture.DECIMALS).toString(),
      },
    });
    const capPayload = parseToolPayload<Record<string, unknown>>(
      capRes as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(capPayload.allowed, false);
    assert.equal(capPayload.reasonCode, "LIMIT_EXCEEDED");

    // 4. Above guardian approval threshold (3 USDT0 > 2 USDT0)
    const thresholdRes = await mcpClient.callTool({
      name: "check_before_sign",
      arguments: {
        merchant: fixture.merchantAAccount.address,
        deltaAmount: (3n * fixture.DECIMALS).toString(),
      },
    });
    const thresholdPayload = parseToolPayload<Record<string, unknown>>(
      thresholdRes as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(thresholdPayload.allowed, false);
    assert.equal(thresholdPayload.reasonCode, "NEEDS_GUARDIAN_APPROVAL");
    assert.ok(
      typeof thresholdPayload.intentHash === "string" &&
        thresholdPayload.intentHash.startsWith("0x"),
    );
  });

  await t.test("prepare_signed_voucher refuses attack/invalid spends and produces on-chain settleBatch-valid EIP-712 signature when allowed", async () => {
    // 1. Refuse rogue merchant
    const refuseRogue = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "prepare_signed_voucher",
        arguments: {
          merchant: fixture.attackerAccount.address,
          deltaAmount: "1000000",
          privateKey: KEYS.agent,
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(refuseRogue.signed, false);
    assert.equal(refuseRogue.refusalReasonCode, "RECIPIENT_NOT_ALLOWED");
    assert.equal(refuseRogue.voucher, null);

    // 2. Refuse above cap
    const refuseCap = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "prepare_signed_voucher",
        arguments: {
          merchant: fixture.merchantAAccount.address,
          deltaAmount: (6n * fixture.DECIMALS).toString(),
          privateKey: KEYS.agent,
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(refuseCap.signed, false);
    assert.equal(refuseCap.refusalReasonCode, "LIMIT_EXCEEDED");
    assert.equal(refuseCap.voucher, null);

    // 3. Refuse above guardian threshold
    const refuseApproval = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "prepare_signed_voucher",
        arguments: {
          merchant: fixture.merchantAAccount.address,
          deltaAmount: (3n * fixture.DECIMALS).toString(),
          privateKey: KEYS.agent,
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(refuseApproval.signed, false);
    assert.equal(refuseApproval.refusalReasonCode, "NEEDS_GUARDIAN_APPROVAL");
    assert.equal(refuseApproval.voucher, null);

    // 4. Refuse wrong signer key
    const refuseWrongSigner = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "prepare_signed_voucher",
        arguments: {
          merchant: fixture.merchantAAccount.address,
          deltaAmount: "1500000",
          privateKey: KEYS.attacker,
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(refuseWrongSigner.signed, false);
    assert.equal(refuseWrongSigner.refusalReasonCode, "INVALID_SIGNATURE");
    assert.equal(refuseWrongSigner.voucher, null);

    // 5. Sign valid voucher via MCP with Proof-of-Intent reason and settle on-chain via settleBatch()
    const okSign = parseToolPayload<{
      signed: boolean;
      refusalReasonCode: string | null;
      reasonHash?: Hex;
      voucher: {
        cardId: string;
        merchant: Address;
        cumulativeAmount: string;
        nonce: string;
        validUntil: string;
        signature: Hex;
      } | null;
    }>(
      (await mcpClient.callTool({
        name: "prepare_signed_voucher",
        arguments: {
          merchant: fixture.merchantAAccount.address,
          deltaAmount: "1500000",
          privateKey: KEYS.agent,
          reason: "Fetch verified X Layer oracle feed",
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(okSign.signed, true);
    assert.equal(okSign.refusalReasonCode, null);
    assert.ok(okSign.reasonHash && /^0x[0-9a-f]{64}$/.test(okSign.reasonHash));
    assert.ok(okSign.voucher);
    assert.equal(okSign.voucher.nonce, "1");
    assert.equal(okSign.voucher.cumulativeAmount, "1500000");

    const merchantBalBefore = (await fixture.publicClient.readContract({
      address: fixture.tokenAddress,
      abi: fixture.tokenAbi,
      functionName: "balanceOf",
      args: [fixture.merchantAAccount.address],
    })) as bigint;

    const settleHash = await fixture.ownerWallet.writeContract({
      address: fixture.vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "settleBatch",
      args: [
        fixture.cardId,
        [
          {
            cardId: BigInt(okSign.voucher.cardId),
            merchant: okSign.voucher.merchant,
            cumulativeAmount: BigInt(okSign.voucher.cumulativeAmount),
            nonce: BigInt(okSign.voucher.nonce),
            validUntil: BigInt(okSign.voucher.validUntil),
            signature: okSign.voucher.signature,
          },
        ],
      ],
    });
    const settleReceipt = await fixture.publicClient.waitForTransactionReceipt({
      hash: settleHash,
    });
    assert.equal(settleReceipt.status, "success");

    const merchantBalAfter = (await fixture.publicClient.readContract({
      address: fixture.tokenAddress,
      abi: fixture.tokenAbi,
      functionName: "balanceOf",
      args: [fixture.merchantAAccount.address],
    })) as bigint;
    // 1_500_000 minus 20 bps (3_000) = 1_497_000
    assert.equal(merchantBalAfter - merchantBalBefore, 1_497_000n);

    // Next check_before_sign automatically advances suggestedNonce -> 2 & cumulative -> 2_500_000
    const nextCheck = await checkBeforeSign(
      {
        vaultAddress: fixture.vaultAddress,
        rpcUrl: fixture.rpcUrl,
        chainId: fixture.chainId,
      },
      {
        cardId: fixture.cardId,
        merchant: fixture.merchantAAccount.address,
        deltaAmount: 1_000_000n,
      },
    );
    assert.equal(nextCheck.allowed, true);
    assert.equal(nextCheck.reasonCode, "VERIFIED");
    assert.equal(nextCheck.suggestedNonce, 2n);
    assert.equal(nextCheck.suggestedCumulativeAmount, 2_500_000n);
  });

  await t.test("predicts CARD_FROZEN and refuses signing when card is frozen", async () => {
    await fixture.publicClient.waitForTransactionReceipt({
      hash: await fixture.ownerWallet.writeContract({
        address: fixture.vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "toggleFreeze",
        args: [fixture.cardId, true],
      }),
    });

    const frozenStatus = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "get_card_status",
        arguments: {},
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(frozenStatus.status, "Frozen");
    assert.equal(frozenStatus.isCardFrozen, true);

    const frozenCheck = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "check_before_sign",
        arguments: {
          merchant: fixture.merchantBAccount.address,
          deltaAmount: "1000000",
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(frozenCheck.allowed, false);
    assert.equal(frozenCheck.reasonCode, "CARD_FROZEN");

    const frozenPrepare = parseToolPayload<Record<string, unknown>>(
      (await mcpClient.callTool({
        name: "prepare_signed_voucher",
        arguments: {
          merchant: fixture.merchantBAccount.address,
          deltaAmount: "1000000",
          privateKey: KEYS.agent,
        },
      })) as Parameters<typeof parseToolPayload>[0],
    );
    assert.equal(frozenPrepare.signed, false);
    assert.equal(frozenPrepare.refusalReasonCode, "CARD_FROZEN");
    assert.equal(frozenPrepare.voucher, null);

    // Direct SDK client check also confirms CARD_FROZEN
    const sdkClient = new ClearGateClient({
      vaultAddress: fixture.vaultAddress,
      rpcUrl: fixture.rpcUrl,
      chainId: fixture.chainId,
    });
    const sdkPrepared = await prepareSignedVoucher(
      {
        vaultAddress: fixture.vaultAddress,
        rpcUrl: fixture.rpcUrl,
        chainId: fixture.chainId,
      },
      {
        cardId: fixture.cardId,
        merchant: fixture.merchantBAccount.address,
        deltaAmount: 1_000_000n,
        privateKey: KEYS.agent,
      },
    );
    assert.equal(sdkPrepared.signed, false);
    assert.equal(sdkPrepared.refusalReasonCode, "CARD_FROZEN");
    const sdkCheck = await sdkClient.checkBeforeSign({
      cardId: fixture.cardId,
      merchant: fixture.merchantBAccount.address,
      deltaAmount: 1_000_000n,
    });
    assert.equal(sdkCheck.allowed, false);
    assert.equal(sdkCheck.reasonCode, "CARD_FROZEN");
  });

  await t.test("validates tool inputs cleanly with zod", async () => {
    const invalidRes = await mcpClient.callTool({
      name: "check_before_sign",
      arguments: {
        merchant: "not-an-address",
        deltaAmount: "1000000",
      },
    });
    assert.equal(invalidRes.isError, true);
  });
});
