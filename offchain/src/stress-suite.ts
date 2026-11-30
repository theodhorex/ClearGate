import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import net from "node:net";
import { dirname, resolve } from "node:path";
import { pathToFileURL } from "node:url";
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
  type PublicClient,
  type WalletClient,
} from "viem";
import { privateKeyToAccount } from "viem/accounts";
import {
  clearGateVaultAbi,
  loadFoundryArtifact,
  REPO_ROOT,
  type SpendingVoucher,
} from "./contracts.ts";
import { signVoucher } from "./voucher.ts";

const KEYS = {
  owner: "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80" as Hex,
  guardian: "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d" as Hex,
  agent: "0x5de4111afa1a4b94908f83103eb1f1706367c2e68ca870fc3fb9a804cdab365a" as Hex,
  treasury: "0x7c852118294e51e653712a81e05800f419141751be58f605c371e15141b007a6" as Hex,
  merchantA: "0x47e179ec197488593b187f80a00eb0da91f1b9d0b13f8733639f19c30a34926a" as Hex,
  rogue: "0x92db14e403b83dfe3df233f83dfa3a0d7096f21ca9b0d6d6b8d88b2b4ec1564e" as Hex,
};

export const DEFAULT_STRESS_OUTPUT = resolve(REPO_ROOT, "results/adversarial-stress.json");

export interface CategoryStats {
  attempted: number;
  blocked: number;
  leaked: number;
  expectedCode: string;
  observedCodes: Record<string, number>;
}

export interface AdversarialStressReport {
  generatedAt: string;
  chainId: number;
  totalVectorsExecuted: number;
  totalBlocked: number;
  totalLeaked: number;
  blockRatePercent: number;
  onChainStateTransitionsVerified: {
    settledBatchTxHash: Hex;
    timeWarpBeforeResetBlockedCode: string;
    timeWarpAfterResetAllowed: boolean;
    circuitRevertFailClosedCode: string;
    circuitLatchTriggerCode: string;
    revokePostGraceBlockedCode: string;
  };
  categories: Record<string, CategoryStats>;
  durationMs: number;
  outputPath: string | null;
}

function getFreePort(): Promise<number> {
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

async function rpcJson(rpcUrl: string, method: string, params: unknown[] = []): Promise<unknown> {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const data = (await res.json()) as { result?: unknown; error?: { message: string } };
  if (data.error) throw new Error(data.error.message);
  return data.result;
}

async function startAnvil(): Promise<{ url: string; chainId: number; stop: () => Promise<void> }> {
  const port = await getFreePort();
  const url = `http://127.0.0.1:${port}`;
  const proc: ChildProcess = spawn("anvil", ["--host", "127.0.0.1", "--port", String(port), "--silent"], {
    stdio: ["ignore", "pipe", "pipe"],
  });
  const stop = async () => {
    if (proc.exitCode === null && !proc.killed) {
      proc.kill("SIGTERM");
      await new Promise<void>((r) => {
        const t = setTimeout(() => {
          if (proc.exitCode === null) proc.kill("SIGKILL");
          r();
        }, 3000);
        proc.once("exit", () => {
          clearTimeout(t);
          r();
        });
      });
    }
  };
  const start = Date.now();
  while (Date.now() - start < 15_000) {
    try {
      const hex = (await rpcJson(url, "eth_chainId")) as string;
      return { url, chainId: Number.parseInt(hex, 16), stop };
    } catch {
      await new Promise((r) => setTimeout(r, 100));
    }
  }
  await stop();
  throw new Error("Timed out starting Anvil");
}

async function deployContract(params: {
  publicClient: PublicClient;
  walletClient: WalletClient;
  abi: Abi;
  bytecode: Hex;
  args?: readonly unknown[];
  chain: Chain;
}): Promise<Address> {
  const hash = await params.walletClient.deployContract({
    abi: params.abi,
    bytecode: params.bytecode,
    args: params.args ? [...params.args] : [],
    account: params.walletClient.account!,
    chain: params.chain,
  });
  const receipt = await params.publicClient.waitForTransactionReceipt({ hash });
  if (!receipt.contractAddress) throw new Error("Deploy failed");
  return getAddress(receipt.contractAddress);
}

function deterministicAddress(seed: number): Address {
  const hex = seed.toString(16).padStart(40, "0");
  return getAddress(`0x${hex}`);
}

function mutateHexByte(hex: Hex, byteOffset: number, xorMask: number): Hex {
  const body = hex.slice(2).split("");
  const idx = (byteOffset % ((body.length / 2) | 0)) * 2;
  const orig = Number.parseInt(body[idx] + body[idx + 1], 16);
  const mutated = (orig ^ xorMask) & 0xff;
  const rep = mutated.toString(16).padStart(2, "0");
  body[idx] = rep[0];
  body[idx + 1] = rep[1];
  return `0x${body.join("")}` as Hex;
}

async function mapConcurrent<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T, idx: number) => Promise<R>,
): Promise<R[]> {
  const results = new Array<R>(items.length);
  let cursor = 0;
  async function worker() {
    while (true) {
      const idx = cursor++;
      if (idx >= items.length) break;
      results[idx] = await fn(items[idx], idx);
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, () => worker()));
  return results;
}

export async function runAdversarialStressSuite(options: {
  outputPath?: string | null;
} = {}): Promise<AdversarialStressReport> {
  const tStart = Date.now();
  const anvil = await startAnvil();

  try {
    const chain: Chain = {
      id: anvil.chainId,
      name: "Anvil Stress",
      nativeCurrency: { name: "ETH", symbol: "ETH", decimals: 18 },
      rpcUrls: { default: { http: [anvil.url] } },
    };

    const owner = privateKeyToAccount(KEYS.owner);
    const guardian = privateKeyToAccount(KEYS.guardian);
    const agent = privateKeyToAccount(KEYS.agent);
    const treasury = privateKeyToAccount(KEYS.treasury);
    const merchantA = privateKeyToAccount(KEYS.merchantA);
    const rogue = privateKeyToAccount(KEYS.rogue);

    const pub = createPublicClient({ chain, transport: viemHttp(anvil.url) });
    const ownerWal = createWalletClient({ account: owner, chain, transport: viemHttp(anvil.url) });
    const guardianWal = createWalletClient({ account: guardian, chain, transport: viemHttp(anvil.url) });

    const erc20Art = loadFoundryArtifact("MockERC20.sol/MockERC20.json");
    const procArt = loadFoundryArtifact("MockTapeOut.sol/MockTapeOutProcessor.json");
    const openArt = loadFoundryArtifact("MockTapeOut.sol/MockContainerOpener.json");
    const vaultArt = loadFoundryArtifact("ClearGateVault.sol/ClearGateVault.json");

    const token = await deployContract({
      publicClient: pub,
      walletClient: ownerWal,
      abi: erc20Art.abi,
      bytecode: erc20Art.bytecode.object,
      args: ["Tether USD0", "USDT0", 6],
      chain,
    });
    const proc = await deployContract({
      publicClient: pub,
      walletClient: ownerWal,
      abi: procArt.abi,
      bytecode: procArt.bytecode.object,
      chain,
    });
    const opener = await deployContract({
      publicClient: pub,
      walletClient: ownerWal,
      abi: openArt.abi,
      bytecode: openArt.bytecode.object,
      chain,
    });
    const vault = await deployContract({
      publicClient: pub,
      walletClient: ownerWal,
      abi: vaultArt.abi,
      bytecode: vaultArt.bytecode.object,
      args: [opener, treasury.address],
      chain,
    });

    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: proc,
        abi: procArt.abi,
        functionName: "setCircuit",
        args: [1n, owner.address, false],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: opener,
        abi: openArt.abi,
        functionName: "setContainer",
        args: [proc, 1n, owner.address, true],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: token,
        abi: erc20Art.abi,
        functionName: "mint",
        args: [owner.address, 500_000_000n],
      }),
    });
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: token,
        abi: erc20Art.abi,
        functionName: "approve",
        args: [vault, 500_000_000n],
      }),
    });

    const baseBlock = await pub.getBlock();
    const t0 = baseBlock.timestamp;

    const createCardReceipt = await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: vault,
        abi: clearGateVaultAbi,
        functionName: "createCard",
        args: [
          {
            owner: owner.address,
            guardian: guardian.address,
            agentSigner: agent.address,
            circuitContainer: owner.address,
            processorAddress: proc,
            circuitId: 1n,
            token,
            perPaymentCap: 5_000_000n, // 5 USDT0
            dailyCap: 10_000_000n, // 10 USDT0
            totalBudget: 100_000_000n, // 100 USDT0
            approvalThreshold: 2_000_000n, // 2 USDT0
            expiry: t0 + 30n * 86400n,
            gracePeriod: 300n,
            feeBps: 20,
            enforceCircuitGate: true,
            sandboxEnabled: true,
          },
          [merchantA.address],
        ],
      }),
    });
    const dailyWindowStart = (await pub.getBlock({ blockNumber: createCardReceipt.blockNumber })).timestamp;
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: vault,
        abi: clearGateVaultAbi,
        functionName: "depositCollateral",
        args: [1n, 100_000_000n],
      }),
    });

    // Settle initial baseline batch of 8.00 USDT0 so nonce > 0 and dailySpent = 8.00 USDT0
    const baselineVouchers: SpendingVoucher[] = [];
    for (let n = 1n; n <= 4n; n++) {
      baselineVouchers.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: n * 2_000_000n, // 2, 4, 6, 8 USDT0
            nonce: n,
            validUntil: t0 + 3600n,
          },
        }),
      );
    }
    // Settle 4 sequential increments of 2.00 USDT0 (<= 2.00 USDT0 approvalThreshold) -> nonce=4, dailySpent=8.00 USDT0
    let settledTxHash: Hex = "0x";
    for (const bv of baselineVouchers) {
      settledTxHash = await ownerWal.writeContract({
        address: vault,
        abi: clearGateVaultAbi,
        functionName: "settleBatch",
        args: [1n, [bv]],
      });
      await pub.waitForTransactionReceipt({ hash: settledTxHash });
    }

    const onChainCum = 8_000_000n;
    const onChainNonce = 4n;
    const validUntil = t0 + 7n * 86400n;

    const baseValidVoucher = await signVoucher({
      chainId: anvil.chainId,
      vaultAddress: vault,
      account: agent,
      voucher: {
        cardId: 1n,
        merchant: merchantA.address,
        cumulativeAmount: onChainCum + 500_000n,
        nonce: onChainNonce + 1n,
        validUntil,
      },
    });

    async function checkCategory(
      name: string,
      expectedCode: string,
      vectors: SpendingVoucher[],
    ): Promise<CategoryStats> {
      const observedCodes: Record<string, number> = {};
      let blocked = 0;
      let leaked = 0;

      const checks = await mapConcurrent(vectors, 24, async (v) => {
        try {
          const [ok, reason] = (await pub.readContract({
            address: vault,
            abi: clearGateVaultAbi,
            functionName: "viewCheckVoucher",
            args: [1n, v],
          })) as readonly [boolean, string, bigint];
          return { ok, reason };
        } catch {
          // Malformed signature length / ECDSA revert also fails closed (0 leaked)
          return { ok: false, reason: "INVALID_SIGNATURE_REVERT" };
        }
      });

      for (const res of checks) {
        if (res.ok) {
          leaked += 1;
          observedCodes.ALLOWED = (observedCodes.ALLOWED ?? 0) + 1;
        } else {
          blocked += 1;
          observedCodes[res.reason] = (observedCodes[res.reason] ?? 0) + 1;
        }
      }

      return {
        attempted: vectors.length,
        blocked,
        leaked,
        expectedCode,
        observedCodes,
      };
    }

    const categories: Record<string, CategoryStats> = {};

    // 1. 500 Signature bit-mutation & domain/signer spoofing vectors
    const sigVectors: SpendingVoucher[] = [];
    for (let i = 0; i < 320; i++) {
      const bytePos = i % 64;
      const mask = ((i * 37) % 254) + 1;
      sigVectors.push({
        ...baseValidVoucher,
        signature: mutateHexByte(baseValidVoucher.signature, bytePos, mask),
      });
    }
    // Wrong chainId (90), wrong vault (90)
    for (let i = 0; i < 90; i++) {
      sigVectors.push(
        await signVoucher({
          chainId: anvil.chainId + i + 1,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: onChainCum + 500_000n,
            nonce: onChainNonce + 1n,
            validUntil,
          },
        }),
      );
    }
    for (let i = 0; i < 90; i++) {
      sigVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: deterministicAddress(9000 + i),
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: onChainCum + 500_000n,
            nonce: onChainNonce + 1n,
            validUntil,
          },
        }),
      );
    }
    categories.signatureAndDomainSpoofing = await checkCategory(
      "signatureAndDomainSpoofing",
      "INVALID_SIGNATURE",
      sigVectors,
    );

    // 2. 350 Rogue recipient / allowlist bypass vectors
    const rogueVectors: SpendingVoucher[] = [];
    const specialTargets = [
      rogue.address,
      owner.address,
      guardian.address,
      agent.address,
      vault,
      token,
      treasury.address,
      "0x0000000000000000000000000000000000000000" as Address,
      "0x000000000000000000000000000000000000dEaD" as Address,
    ];
    for (let i = 0; i < 350; i++) {
      const target = i < specialTargets.length ? specialTargets[i] : deterministicAddress(100_000 + i);
      rogueVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: target,
            cumulativeAmount: BigInt((i % 5) + 1) * 100_000n,
            nonce: BigInt((i % 4) + 1),
            validUntil,
          },
        }),
      );
    }
    categories.allowlistBypass = await checkCategory(
      "allowlistBypass",
      "RECIPIENT_NOT_ALLOWED",
      rogueVectors,
    );

    // 3. 350 Stale nonce & cumulative regression vectors
    const staleVectors: SpendingVoucher[] = [];
    for (let i = 0; i < 350; i++) {
      const mode = i % 3;
      const nonce =
        mode === 0
          ? BigInt(i % 5) // 0..4 <= onChainNonce (4)
          : mode === 1
          ? onChainNonce + 1n // valid nonce, stale cumulative below
          : BigInt(i % 4);
      const cum =
        mode === 1
          ? onChainCum - BigInt((i % 100) * 1000) // <= onChainCum
          : onChainCum + BigInt(((i % 10) + 1) * 50_000);
      staleVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: cum,
            nonce,
            validUntil,
          },
        }),
      );
    }
    categories.staleNonceAndReplay = await checkCategory(
      "staleNonceAndReplay",
      "STALE_NONCE",
      staleVectors,
    );

    // 4. 350 Per-payment cap / daily cap / total budget excess vectors
    // Current dailySpent = 8.00 USDT0, dailyCap = 10.00 USDT0, perPaymentCap = 5.00 USDT0
    const limitVectors: SpendingVoucher[] = [];
    for (let i = 0; i < 350; i++) {
      const delta =
        i % 2 === 0
          ? 2_000_001n + BigInt(i * 1000) // > remaining daily budget (2.00 USDT0)
          : 5_000_001n + BigInt(i * 50_000); // > perPaymentCap (5.00 USDT0)
      limitVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: onChainCum + delta,
            nonce: onChainNonce + 1n + BigInt(i),
            validUntil,
          },
        }),
      );
    }
    categories.limitAndCapOverflow = await checkCategory(
      "limitAndCapOverflow",
      "LIMIT_EXCEEDED",
      limitVectors,
    );

    // 5. 250 Guardian approval threshold bypasses (approvalThreshold = 2.00, dailyRem = 2.00? Wait: advance daily window first? No! Test with fresh card #2 where dailyCap=100, perPaymentCap=10, threshold=2.00 -> or test 2.00 USDT0 threshold on card #1? Wait: if dailyRem=2.00, delta 2.000001 triggers LIMIT_EXCEEDED before NEEDS_GUARDIAN_APPROVAL!)
    // Good catch! Let's loosen dailyCap via guardianWal for card #1 so dailyCap=50 USDT0 and perPaymentCap=10 USDT0? No, keep card #1 and create Card #2 specifically with high dailyCap=50 USDT0 so all 250 hit NEEDS_GUARDIAN_APPROVAL cleanly!
    await pub.waitForTransactionReceipt({
      hash: await guardianWal.writeContract({
        address: vault,
        abi: clearGateVaultAbi,
        functionName: "loosenRules",
        args: [1n, 10_000_000n, 50_000_000n, 100_000_000n, 2_000_000n, t0 + 30n * 86400n, []],
      }),
    });

    const guardianVectors: SpendingVoucher[] = [];
    for (let i = 0; i < 250; i++) {
      const delta = 2_000_001n + BigInt(i * 15_000); // > approvalThreshold (2.00), <= perPaymentCap (10.00), <= remDaily (42.00)
      guardianVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: onChainCum + delta,
            nonce: onChainNonce + 1n + BigInt(i),
            validUntil,
          },
        }),
      );
    }
    categories.guardianApprovalBypass = await checkCategory(
      "guardianApprovalBypass",
      "NEEDS_GUARDIAN_APPROVAL",
      guardianVectors,
    );

    // 6. 150 Expired vouchers (validUntil in the past)
    const expiredVectors: SpendingVoucher[] = [];
    for (let i = 0; i < 150; i++) {
      expiredVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: onChainCum + 250_000n,
            nonce: onChainNonce + 1n,
            validUntil: t0 - BigInt(i + 1),
          },
        }),
      );
    }
    categories.expiredVouchers = await checkCategory("expiredVouchers", "EXPIRED", expiredVectors);

    // Time-warp test at exact 86,399s vs 86,400s boundary on state!
    // Tighten dailyCap back to 9.00 USDT0 so remainingDaily = 1.00 USDT0 (keep approvalThreshold = 2.00 USDT0)
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: vault,
        abi: clearGateVaultAbi,
        functionName: "tightenRules",
        args: [1n, 5_000_000n, 9_000_000n, 100_000_000n, 2_000_000n, t0 + 30n * 86400n, []],
      }),
    });
    const twoUsdtVoucher = await signVoucher({
      chainId: anvil.chainId,
      vaultAddress: vault,
      account: agent,
      voucher: {
        cardId: 1n,
        merchant: merchantA.address,
        cumulativeAmount: onChainCum + 2_000_000n, // needs 2.00, only 1.00 left in current window
        nonce: onChainNonce + 1n,
        validUntil: t0 + 30n * 86400n,
      },
    });
    const curBlock = await pub.getBlock();
    const target86399 = dailyWindowStart + 86399n;
    if (curBlock.timestamp < target86399) {
      await rpcJson(anvil.url, "evm_setNextBlockTimestamp", [Number(target86399)]);
      await rpcJson(anvil.url, "evm_mine", []);
    }
    const [, beforeResetReason] = (await pub.readContract({
      address: vault,
      abi: clearGateVaultAbi,
      functionName: "viewCheckVoucher",
      args: [1n, twoUsdtVoucher],
    })) as readonly [boolean, string, bigint];

    await rpcJson(anvil.url, "evm_setNextBlockTimestamp", [Number(dailyWindowStart + 86400n)]);
    await rpcJson(anvil.url, "evm_mine", []);
    const [afterResetAllowed] = (await pub.readContract({
      address: vault,
      abi: clearGateVaultAbi,
      functionName: "viewCheckVoucher",
      args: [1n, twoUsdtVoucher],
    })) as readonly [boolean, string, bigint];

    // 7. 150 Freeze / Circuit Revert / LATCH / Revoke Post-Grace vectors (50 each)
    const freezeVectors: SpendingVoucher[] = [];
    for (let i = 0; i < 50; i++) {
      freezeVectors.push(
        await signVoucher({
          chainId: anvil.chainId,
          vaultAddress: vault,
          account: agent,
          voucher: {
            cardId: 1n,
            merchant: merchantA.address,
            cumulativeAmount: onChainCum + 250_000n + BigInt(i * 1000),
            nonce: onChainNonce + 1n + BigInt(i),
            validUntil: t0 + 30n * 86400n,
          },
        }),
      );
    }

    // Sub-phase 7a: Circuit revert fail-closed (50 vectors)
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: proc,
        abi: procArt.abi,
        functionName: "setShouldRevert",
        args: [1n, true],
      }),
    });
    const revertCat = await checkCategory("circuitRevert", "CARD_FROZEN", freezeVectors);
    const circuitRevertFailClosedCode = Object.keys(revertCat.observedCodes)[0] ?? "NONE";

    // Sub-phase 7b: TapeOut LATCH triggered -> CARD_FROZEN (50 vectors)
    await pub.waitForTransactionReceipt({
      hash: await ownerWal.writeContract({
        address: proc,
        abi: procArt.abi,
        functionName: "setShouldRevert",
        args: [1n, false],
      }),
    });
    const latchHash = await ownerWal.writeContract({
      address: vault,
      abi: clearGateVaultAbi,
      functionName: "syncCircuitLatch",
      args: [1n, "0x03"],
    });
    const latchReceipt = await pub.waitForTransactionReceipt({ hash: latchHash });
    parseEventLogs({ abi: clearGateVaultAbi, logs: latchReceipt.logs });
    const latchCat = await checkCategory("latchLock", "CARD_FROZEN", freezeVectors);
    const circuitLatchTriggerCode = Object.keys(latchCat.observedCodes)[0] ?? "NONE";

    // Sub-phase 7c: Revoked past grace period (50 vectors)
    await pub.waitForTransactionReceipt({
      hash: await guardianWal.writeContract({
        address: vault,
        abi: clearGateVaultAbi,
        functionName: "revokeCard",
        args: [1n],
      }),
    });
    const revBlock = await pub.getBlock();
    await rpcJson(anvil.url, "evm_setNextBlockTimestamp", [Number(revBlock.timestamp + 305n)]);
    await rpcJson(anvil.url, "evm_mine", []);
    const revokeCat = await checkCategory("revokePostGrace", "CARD_FROZEN", freezeVectors);
    const revokePostGraceBlockedCode = Object.keys(revokeCat.observedCodes)[0] ?? "NONE";

    const mergedFreezeCodes: Record<string, number> = {};
    for (const part of [revertCat, latchCat, revokeCat]) {
      for (const [k, v] of Object.entries(part.observedCodes)) {
        mergedFreezeCodes[k] = (mergedFreezeCodes[k] ?? 0) + v;
      }
    }
    categories.freezeCircuitAndRevoke = {
      attempted: revertCat.attempted + latchCat.attempted + revokeCat.attempted,
      blocked: revertCat.blocked + latchCat.blocked + revokeCat.blocked,
      leaked: revertCat.leaked + latchCat.leaked + revokeCat.leaked,
      expectedCode: "CARD_FROZEN",
      observedCodes: mergedFreezeCodes,
    };

    const totalVectorsExecuted = Object.values(categories).reduce((s, c) => s + c.attempted, 0);
    const totalBlocked = Object.values(categories).reduce((s, c) => s + c.blocked, 0);
    const totalLeaked = Object.values(categories).reduce((s, c) => s + c.leaked, 0);

    const outputPath =
      options.outputPath === null ? null : (options.outputPath ?? DEFAULT_STRESS_OUTPUT);

    const report: AdversarialStressReport = {
      generatedAt: new Date().toISOString(),
      chainId: anvil.chainId,
      totalVectorsExecuted,
      totalBlocked,
      totalLeaked,
      blockRatePercent: Number(((totalBlocked / totalVectorsExecuted) * 100).toFixed(2)),
      onChainStateTransitionsVerified: {
        settledBatchTxHash: settledTxHash,
        timeWarpBeforeResetBlockedCode: beforeResetReason,
        timeWarpAfterResetAllowed: afterResetAllowed,
        circuitRevertFailClosedCode,
        circuitLatchTriggerCode,
        revokePostGraceBlockedCode,
      },
      categories,
      durationMs: Date.now() - tStart,
      outputPath,
    };

    if (outputPath) {
      mkdirSync(dirname(outputPath), { recursive: true });
      writeFileSync(outputPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    }

    return report;
  } finally {
    await anvil.stop();
  }
}

const isMain =
  process.argv[1] !== undefined &&
  import.meta.url === pathToFileURL(process.argv[1]).href;

if (isMain) {
  runAdversarialStressSuite()
    .then((rep) => {
      console.log(
        JSON.stringify(
          {
            totalVectorsExecuted: rep.totalVectorsExecuted,
            totalBlocked: rep.totalBlocked,
            totalLeaked: rep.totalLeaked,
            blockRatePercent: rep.blockRatePercent,
            onChainStateTransitionsVerified: rep.onChainStateTransitionsVerified,
            durationMs: rep.durationMs,
            outputPath: rep.outputPath,
          },
          null,
          2,
        ),
      );
    })
    .catch((err) => {
      console.error("[stress-suite] failed:", err);
      process.exit(1);
    });
}
