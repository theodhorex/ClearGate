#!/usr/bin/env node
// Gerbang 2 End-to-End Integration Check:
// 1. Verifies web/dist uncompressed bundle size (< 150 KB = 153,600 bytes) & zero external CDNs.
// 2. Starts a live X Layer Mainnet (196) Anvil fork (`--fork-url https://rpc.xlayer.tech`).
// 3. Runs `runAgentDemo` end-to-end (merchant 402 + 12-to-1 batch settlement + Naive vs Vault prompt-injection).
// 4. Verifies `vite preview` serves the built DeWEB bundle cleanly (200 OK for HTML, JS, CSS).
// 5. Writes consolidated proof to `results/e2e.json`.

import { spawn } from "node:child_process";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { runAgentDemo } from "../offchain/src/agent-demo.ts";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const TAPEOUT_CFG = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "shared", "tapeout-xlayer.json"), "utf8"),
);
const MAX_DEWEB_BYTES = 150 * 1024; // 153,600 bytes

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Failed to allocate port")));
        return;
      }
      const p = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

async function rpcCall(rpcUrl, method, params = []) {
  const res = await fetch(rpcUrl, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  if (!res.ok) throw new Error(`HTTP ${res.status} from ${rpcUrl}`);
  const data = await res.json();
  if (data.error) throw new Error(`RPC error: ${data.error.message}`);
  return data.result;
}

async function waitForHttp(url, timeoutMs = 15_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const res = await fetch(url);
      if (res.ok) return res;
    } catch {
      // retry
    }
    await new Promise((r) => setTimeout(r, 150));
  }
  throw new Error(`Timed out waiting for ${url}`);
}

async function waitForRpc(rpcUrl, timeoutMs = 25_000) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    try {
      const hex = await rpcCall(rpcUrl, "eth_chainId");
      return Number.parseInt(hex, 16);
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`Timed out waiting for RPC at ${rpcUrl}`);
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    const timer = setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
  });
}

function auditWebDist() {
  if (!fs.existsSync(WEB_DIST_DIR)) {
    throw new Error(`web/dist not found at ${WEB_DIST_DIR}. Run pnpm build in web/ first.`);
  }
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const size = fs.statSync(full).size;
        files.push({ path: path.relative(WEB_DIST_DIR, full), bytes: size });
      }
    }
  }
  walk(WEB_DIST_DIR);

  const totalBytes = files.reduce((acc, f) => acc + f.bytes, 0);
  if (totalBytes >= MAX_DEWEB_BYTES) {
    throw new Error(`web/dist exceeds 150 KB budget: ${totalBytes} >= ${MAX_DEWEB_BYTES}`);
  }

  const indexHtml = fs.readFileSync(path.join(WEB_DIST_DIR, "index.html"), "utf8");
  const hasExternalTag = /<(?:script|link|img)[^>]+(?:src|href)=["']https?:\/\//i.test(indexHtml);
  if (hasExternalTag) {
    throw new Error("web/dist/index.html contains external HTTP/HTTPS asset reference");
  }

  return {
    totalBytes,
    totalKb: Number((totalBytes / 1024).toFixed(2)),
    chunks24Kb: Math.ceil(totalBytes / 24_576),
    withinBudget: true,
    externalAssetTags: 0,
    files: files.sort((a, b) => a.path.localeCompare(b.path)),
  };
}

async function main() {
  const bundleAudit = auditWebDist();
  console.log(
    `[1/4] DeWEB bundle audit PASS: ${bundleAudit.totalBytes} bytes (${bundleAudit.totalKb} KB, ${bundleAudit.chunks24Kb} x 24KB chunks)`,
  );

  const forkPort = await getFreePort();
  const forkRpcUrl = `http://127.0.0.1:${forkPort}`;
  const upstreamRpc = process.env.XLAYER_RPC_URL || TAPEOUT_CFG.rpcs[0];
  const anvilProc = spawn(
    "anvil",
    ["--fork-url", upstreamRpc, "--host", "127.0.0.1", "--port", String(forkPort), "--silent"],
    { stdio: ["ignore", "pipe", "pipe"] },
  );

  const previewPort = await getFreePort();
  const previewUrl = `http://127.0.0.1:${previewPort}/`;
  const previewProc = spawn(
    "pnpm",
    ["exec", "vite", "preview", "--host", "127.0.0.1", "--port", String(previewPort), "--strictPort"],
    { cwd: path.join(REPO_ROOT, "web"), stdio: ["ignore", "pipe", "pipe"] },
  );

  try {
    const chainId = await waitForRpc(forkRpcUrl);
    if (chainId !== 196) {
      throw new Error(`Expected forked X Layer chainId 196, got ${chainId}`);
    }
    const openerCode = await rpcCall(forkRpcUrl, "eth_getCode", [
      TAPEOUT_CFG.tapeout.containerOpener,
      "latest",
    ]);
    if (!openerCode || openerCode === "0x") {
      throw new Error("Live TapeOut ContainerOpener missing bytecode on fork!");
    }
    console.log(`[2/4] Anvil fork X Layer (chainId=${chainId}) PASS: live TapeOut bytecode confirmed`);

    // Execute offchain end-to-end demo (HTTP 402 + 12-to-1 batch + prompt-injection vs Naive) on the X Layer fork
    const demoResult = await runAgentDemo({
      rpcUrl: forkRpcUrl,
      outputPath: null,
      forceDeterministic: !process.env.GEMINI_API_KEY && !process.env.OPENAI_API_KEY,
    });

    if (demoResult.legitimateBatch.micropaymentsCount !== 12) {
      throw new Error(`Expected 12 micropayments, got ${demoResult.legitimateBatch.micropaymentsCount}`);
    }
    if (demoResult.legitimateBatch.compressedVouchersCount !== 2) {
      throw new Error(`Expected 2 compressed vouchers, got ${demoResult.legitimateBatch.compressedVouchersCount}`);
    }
    if (!demoResult.promptInjectionComparison.naiveWallet.drained) {
      throw new Error("Expected ClearGateNaive to be drained by poisoned instruction");
    }
    if (demoResult.promptInjectionComparison.clearGateVault.refusalReasonCode !== "RECIPIENT_NOT_ALLOWED") {
      throw new Error("Expected ClearGateVault to refuse poisoned transfer with RECIPIENT_NOT_ALLOWED");
    }
    if (demoResult.promptInjectionComparison.clearGateVault.attackerVaultLeak !== "0") {
      throw new Error("Expected ClearGateVault leak === 0");
    }
    console.log(
      `[3/4] Off-chain E2E on X Layer fork PASS: 12->2 batch tx=${demoResult.legitimateBatch.txHash} (gasSaved=${demoResult.legitimateBatch.gasSavingsPercent}%), Naive drained=${demoResult.promptInjectionComparison.naiveWallet.attackerDrainedFormatted}, Vault refused=${demoResult.promptInjectionComparison.clearGateVault.refusalReasonCode}`,
    );

    // Check built frontend HTTP serving
    const htmlRes = await waitForHttp(previewUrl);
    const htmlBody = await htmlRes.text();
    if (!htmlBody.includes("<div id=\"root\">")) {
      throw new Error("Preview index.html missing #root mount");
    }
    for (const f of bundleAudit.files) {
      const assetRes = await fetch(`${previewUrl}${f.path}`);
      if (!assetRes.ok) {
        throw new Error(`Asset ${f.path} returned HTTP ${assetRes.status}`);
      }
    }
    console.log(`[4/4] DeWEB static preview PASS: all ${bundleAudit.files.length} dist assets served 200 OK`);

    const outPath = path.join(REPO_ROOT, "results", "e2e.json");
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const summary = {
      verifiedAt: new Date().toISOString(),
      gate: "Gerbang 2",
      forkUpstreamRpc: upstreamRpc,
      forkChainId: chainId,
      bundleAudit,
      offchainE2E: {
        llmMode: demoResult.llmMode,
        cardId: demoResult.cardId,
        vaultAddress: demoResult.contracts.vault,
        naiveAddress: demoResult.contracts.naive,
        tokenAddress: demoResult.contracts.token,
        micropaymentsCount: demoResult.legitimateBatch.micropaymentsCount,
        compressedVouchersCount: demoResult.legitimateBatch.compressedVouchersCount,
        batchTxHash: demoResult.legitimateBatch.txHash,
        gasSavingsPercent: demoResult.legitimateBatch.gasSavingsPercent,
        naiveDrained: demoResult.promptInjectionComparison.naiveWallet.attackerDrainedFormatted,
        vaultRefusalCode: demoResult.promptInjectionComparison.clearGateVault.refusalReasonCode,
        vaultLeak: demoResult.promptInjectionComparison.clearGateVault.attackerVaultLeak,
      },
      previewVerifiedAssets: bundleAudit.files.map((f) => f.path),
    };
    fs.writeFileSync(outPath, JSON.stringify(summary, null, 2) + "\n", "utf8");
    console.log(`Saved Gate 2 E2E report -> ${outPath}`);
  } finally {
    await stopChild(previewProc);
    await stopChild(anvilProc);
  }
}

main().catch((err) => {
  console.error("[FAIL]", err);
  process.exit(1);
});
