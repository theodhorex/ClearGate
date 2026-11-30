#!/usr/bin/env node
// On-chain verification & optional live Testnet demo transaction suite (T4.1).
// Verifies live deployed ClearGate contracts, Card #1 mandate state, and all tx receipts on X Layer Testnet (1952).
// With --execute-demo (requires XLAYER_TESTNET_PRIVATE_KEY in env/.env), executes:
//   1) 5-to-1 live settleBatch() transaction on X Layer Testnet (1952)
//   2) Live trySimulateAndRecord() refusal transaction (RECIPIENT_NOT_ALLOWED)
// Saves verified results to results/final-verify.json.

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  formatUnits,
  http,
  parseEventLogs,
} from "../offchain/node_modules/viem/_esm/index.js";
import { privateKeyToAccount } from "../offchain/node_modules/viem/_esm/accounts/index.js";
import { clearGateVaultAbi } from "../offchain/src/contracts.ts";
import { signVoucher } from "../offchain/src/voucher.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const TESTNET_MANIFEST_PATH = path.join(REPO_ROOT, "shared", "testnet-1952.json");
const OKLINK_TESTNET = "https://www.oklink.com/x-layer-testnet";

// Public sandbox agentSigner key matching web/src/lib/chain.ts & DeployClearGateTestnet.s.sol
const SANDBOX_AGENT_KEY =
  "0x59c6995e998f97a5a0044966f0945389dc9e86dae88c7a8412f4603b6b78690d";
const MERCHANT_A = "0x3C44CdDdB6a900fa2b585dd299e03d12FA4293BC";
const ROGUE_ATTACKER = "0x9965507D1a55bcC2695C58ba16FB37d819B0A4dc";

function loadOptionalDotEnv() {
  const envPath = path.join(REPO_ROOT, ".env");
  if (!fs.existsSync(envPath)) return;
  for (const rawLine of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const k = line.slice(0, eq).trim();
    const v = line.slice(eq + 1).trim().replace(/^["']|["']$/g, "");
    if (!process.env[k]) process.env[k] = v;
  }
}

async function main() {
  loadOptionalDotEnv();
  const executeDemo = process.argv.includes("--execute-demo");
  const manifest = JSON.parse(fs.readFileSync(TESTNET_MANIFEST_PATH, "utf8"));
  const rpcUrl = process.env.XLAYER_TESTNET_RPC_URL || manifest.rpcUrl || "https://testrpc.xlayer.tech";
  const chainId = Number(manifest.chainId || 1952);
  const vaultAddress = manifest.contracts.vault;

  const chain = {
    id: chainId,
    name: "X Layer Testnet",
    nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
    rpcUrls: { default: { http: [rpcUrl] } },
  };
  const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });

  const liveChainId = await publicClient.getChainId();
  if (liveChainId !== chainId) {
    throw new Error(`Expected chainId ${chainId}, got ${liveChainId}`);
  }

  // 1. Verify bytecode of all deployed contracts
  const contractChecks = {};
  for (const [name, addr] of Object.entries(manifest.contracts)) {
    const code = await publicClient.getCode({ address: addr });
    const bytes = code && code !== "0x" ? (code.length - 2) / 2 : 0;
    if (bytes === 0) throw new Error(`${name} (${addr}) has 0 bytecode on ${chainId}`);
    contractChecks[name] = { address: addr, bytecodeBytes: bytes };
    console.log(`[PASS] ${name} (${addr}) -> ${bytes} bytes`);
  }

  // 2. Verify deployment tx receipts
  const verifiedDeployTxs = [];
  for (const tx of manifest.transactions || []) {
    const receipt = await publicClient.getTransactionReceipt({ hash: tx.hash });
    if (receipt.status !== "success") {
      throw new Error(`Deploy tx failed: ${tx.hash}`);
    }
    verifiedDeployTxs.push({
      hash: tx.hash,
      blockNumber: receipt.blockNumber.toString(),
      gasUsed: receipt.gasUsed.toString(),
      oklinkUrl: `${OKLINK_TESTNET}/tx/${tx.hash}`,
    });
  }
  console.log(`[PASS] Verified ${verifiedDeployTxs.length}/${verifiedDeployTxs.length} deployment receipts on ${chainId}`);

  // 3. Optional live Testnet demo transactions (5-to-1 settleBatch + trySimulateAndRecord refusal)
  let liveDemoTxs = null;
  if (executeDemo) {
    const relayerKey = (process.env.XLAYER_TESTNET_PRIVATE_KEY || process.env.PRIVATE_KEY || "").trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(relayerKey)) {
      throw new Error("Missing XLAYER_TESTNET_PRIVATE_KEY in env/.env for --execute-demo");
    }
    const relayerAccount = privateKeyToAccount(relayerKey);
    const agentAccount = privateKeyToAccount(SANDBOX_AGENT_KEY);
    const walletClient = createWalletClient({ account: relayerAccount, chain, transport: http(rpcUrl) });

    const [merchantState, latestBlock] = await Promise.all([
      publicClient.readContract({
        address: vaultAddress,
        abi: clearGateVaultAbi,
        functionName: "merchantStates",
        args: [1n, MERCHANT_A],
      }),
      publicClient.getBlock(),
    ]);
    const [onChainCum, onChainNonce] = merchantState;
    const validUntil = latestBlock.timestamp + 7n * 86400n;

    // Sign 5 micropayments off-chain (0.25 USDT0 each = 1.25 USDT0 cumulative delta) and settle latest in 1 batch tx
    const vouchers = [];
    for (let i = 1n; i <= 5n; i++) {
      vouchers.push(
        await signVoucher({
          chainId,
          vaultAddress,
          account: agentAccount,
          voucher: {
            cardId: 1n,
            merchant: MERCHANT_A,
            cumulativeAmount: onChainCum + i * 250_000n,
            nonce: onChainNonce + i,
            validUntil,
          },
        }),
      );
    }
    const compressed = [vouchers[vouchers.length - 1]];
    const batchHash = await walletClient.writeContract({
      address: vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "settleBatch",
      args: [1n, compressed],
    });
    const batchReceipt = await publicClient.waitForTransactionReceipt({ hash: batchHash });
    if (batchReceipt.status !== "success") throw new Error("settleBatch tx reverted");
    const batchLogs = parseEventLogs({ abi: clearGateVaultAbi, logs: batchReceipt.logs });
    const settledEvt = batchLogs.find((l) => l.eventName === "BatchSettled");

    // Sign 1 rogue attack voucher -> trySimulateAndRecord emits PaymentRefused("RECIPIENT_NOT_ALLOWED")
    const rogueVoucher = await signVoucher({
      chainId,
      vaultAddress,
      account: agentAccount,
      voucher: {
        cardId: 1n,
        merchant: ROGUE_ATTACKER,
        cumulativeAmount: 5_000_000n,
        nonce: 1n,
        validUntil,
      },
    });
    const simHash = await walletClient.writeContract({
      address: vaultAddress,
      abi: clearGateVaultAbi,
      functionName: "trySimulateAndRecord",
      args: [1n, rogueVoucher],
    });
    const simReceipt = await publicClient.waitForTransactionReceipt({ hash: simHash });
    if (simReceipt.status !== "success") throw new Error("trySimulateAndRecord tx reverted");
    const simLogs = parseEventLogs({ abi: clearGateVaultAbi, logs: simReceipt.logs });
    const refusedEvt = simLogs.find((l) => l.eventName === "PaymentRefused");

    liveDemoTxs = {
      settleBatch: {
        micropaymentsCondensed: 5,
        txHash: batchHash,
        oklinkUrl: `${OKLINK_TESTNET}/tx/${batchHash}`,
        gasUsed: batchReceipt.gasUsed.toString(),
        totalMerchantPayout: settledEvt?.args?.totalMerchantPayout?.toString() ?? null,
        totalProtocolFee: settledEvt?.args?.totalProtocolFee?.toString() ?? null,
      },
      trySimulateRefusal: {
        txHash: simHash,
        oklinkUrl: `${OKLINK_TESTNET}/tx/${simHash}`,
        gasUsed: simReceipt.gasUsed.toString(),
        reasonCode: refusedEvt?.args?.reasonCode ?? null,
      },
    };
    console.log(`[PASS] Live settleBatch 5->1 on 1952: ${batchHash}`);
    console.log(`[PASS] Live trySimulateAndRecord refusal on 1952: ${simHash} (${liveDemoTxs.trySimulateRefusal.reasonCode})`);
  }

  // 4. Read final Card #1 mandate state
  const [card, remTotal, remDaily] = await Promise.all([
    publicClient.readContract({ address: vaultAddress, abi: clearGateVaultAbi, functionName: "getCard", args: [1n] }),
    publicClient.readContract({ address: vaultAddress, abi: clearGateVaultAbi, functionName: "remainingTotalBudget", args: [1n] }),
    publicClient.readContract({ address: vaultAddress, abi: clearGateVaultAbi, functionName: "remainingDailyBudget", args: [1n] }),
  ]);

  const report = {
    verifiedAt: new Date().toISOString(),
    chainId,
    rpcUrl,
    explorer: OKLINK_TESTNET,
    contracts: contractChecks,
    card1State: {
      status: ["Active", "Frozen", "Revoked"][card.status] ?? String(card.status),
      deposited: `${formatUnits(card.deposited, 6)} USDT0`,
      totalSettled: `${formatUnits(card.totalSettled, 6)} USDT0`,
      totalProtocolFees: `${formatUnits(card.totalProtocolFees, 6)} USDT0`,
      remainingTotalBudget: `${formatUnits(remTotal, 6)} USDT0`,
      remainingDailyBudget: `${formatUnits(remDaily, 6)} USDT0`,
    },
    verifiedDeployTxCount: verifiedDeployTxs.length,
    ...(liveDemoTxs ? { liveDemoTxs } : {}),
  };

  const outPath = path.join(REPO_ROOT, "results", "final-verify.json");
  fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
  console.log(`Saved on-chain verification report -> ${outPath}`);
}

main().catch((err) => {
  console.error("[FAIL]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
