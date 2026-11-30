#!/usr/bin/env node
// TapeOut DeWEB Static Site Publisher for X Layer (SiteRegistry 0xd6EFb7adCc9c83dC4924Ad56f6a8E4e969b9ADB6).
// Chunks web/dist assets (<= 24,000 bytes/tx), uploads with SHA-256 verification, sets /index.html fallback,
// and reads every byte back from chain to prove SHA-256 parity.
//
// Usage:
//   node scripts/publish-deweb.mjs --dry-run-fork   (tests against live X Layer 196 Anvil fork, 0 real OKB)
//   PRIVATE_KEY=0x... CONTAINER_ADDR=0x... node scripts/publish-deweb.mjs

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import net from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  createPublicClient,
  createWalletClient,
  hexToBytes,
  http,
  parseAbi,
  parseEther,
  toHex,
} from "../offchain/node_modules/viem/_esm/index.js";
import { privateKeyToAccount } from "../offchain/node_modules/viem/_esm/accounts/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const WEB_DIST_DIR = path.join(REPO_ROOT, "web", "dist");
const TAPEOUT_CFG = JSON.parse(
  fs.readFileSync(path.join(REPO_ROOT, "shared", "tapeout-xlayer.json"), "utf8"),
);

const CHUNK_LIMIT = 24_000;
const MAX_DIST_BYTES = 150 * 1024;

const SITE_REGISTRY_ABI = parseAbi([
  "function putFile(address container, string path, string contentType, bytes32 sha256Hash, bytes data)",
  "function appendChunk(address container, string path, uint256 expectIndex, bytes data)",
  "function setFallback(address container, string path)",
  "function fileInfo(address container, string path) view returns (uint32 size, string contentType, bytes32 sha256Hash, uint40 updatedAt, uint256 chunkCount)",
  "function read(address container, string path) view returns (bytes)",
]);

const CONTAINER_OPENER_ABI = parseAbi([
  "function FEE() view returns (uint256)",
  "function open(address circuits, uint256 tokenId) payable returns (address)",
  "function accountOf(address circuits, uint256 tokenId) view returns (address)",
]);

const PROCESSOR_ABI = parseAbi([
  "function TAPEOUT_FEE() view returns (uint256)",
  "function ownerOf(uint256 id) view returns (address)",
]);

function contentTypeFor(relPath) {
  if (relPath.endsWith(".html")) return "text/html; charset=utf-8";
  if (relPath.endsWith(".css")) return "text/css; charset=utf-8";
  if (relPath.endsWith(".js") || relPath.endsWith(".mjs")) return "application/javascript; charset=utf-8";
  if (relPath.endsWith(".json")) return "application/json; charset=utf-8";
  if (relPath.endsWith(".svg")) return "image/svg+xml";
  return "application/octet-stream";
}

function collectDistFiles() {
  if (!fs.existsSync(WEB_DIST_DIR)) {
    throw new Error(`Missing web/dist at ${WEB_DIST_DIR}. Build web/ first.`);
  }
  const files = [];
  function walk(dir) {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else if (entry.isFile()) {
        const rel = "/" + path.relative(WEB_DIST_DIR, full).replace(/\\/g, "/");
        const buf = fs.readFileSync(full);
        files.push({
          sitePath: rel,
          contentType: contentTypeFor(rel),
          bytes: buf,
          sha256: "0x" + crypto.createHash("sha256").update(buf).digest("hex"),
        });
      }
    }
  }
  walk(WEB_DIST_DIR);
  const totalBytes = files.reduce((s, f) => s + f.bytes.length, 0);
  if (totalBytes >= MAX_DIST_BYTES) {
    throw new Error(`web/dist exceeds DeWEB budget: ${totalBytes} >= ${MAX_DIST_BYTES}`);
  }
  return { files: files.sort((a, b) => a.sitePath.localeCompare(b.sitePath)), totalBytes };
}

function getFreePort() {
  return new Promise((resolve, reject) => {
    const srv = net.createServer();
    srv.unref();
    srv.on("error", reject);
    srv.listen(0, "127.0.0.1", () => {
      const addr = srv.address();
      if (!addr || typeof addr === "string") {
        srv.close(() => reject(new Error("Port allocation failed")));
        return;
      }
      const p = addr.port;
      srv.close((err) => (err ? reject(err) : resolve(p)));
    });
  });
}

async function waitForChainId(rpcUrl, timeoutMs = 25_000) {
  const start = Date.now();
  const c = createPublicClient({ transport: http(rpcUrl) });
  while (Date.now() - start < timeoutMs) {
    try {
      return await c.getChainId();
    } catch {
      await new Promise((r) => setTimeout(r, 200));
    }
  }
  throw new Error(`Timed out waiting for ${rpcUrl}`);
}

async function stopChild(proc) {
  if (!proc || proc.exitCode !== null || proc.killed) return;
  proc.kill("SIGTERM");
  await new Promise((resolve) => {
    const t = setTimeout(() => {
      if (proc.exitCode === null) proc.kill("SIGKILL");
      resolve();
    }, 3000);
    proc.once("exit", () => {
      clearTimeout(t);
      resolve();
    });
  });
}

async function main() {
  const dryRunFork = process.argv.includes("--dry-run-fork");
  const { files, totalBytes } = collectDistFiles();
  console.log(`Prepared ${files.length} dist assets (${totalBytes} bytes total, chunk limit ${CHUNK_LIMIT} B)`);

  let anvilProc = null;
  let rpcUrl = process.env.XLAYER_RPC_URL || TAPEOUT_CFG.rpcs[0];

  try {
    let privateKey = (process.env.PRIVATE_KEY || "").trim();
    let containerAddress = (process.env.CONTAINER_ADDR || "").trim();

    if (dryRunFork) {
      const upstreamRpc = rpcUrl;
      const port = await getFreePort();
      rpcUrl = `http://127.0.0.1:${port}`;
      anvilProc = spawn(
        "anvil",
        ["--fork-url", upstreamRpc, "--host", "127.0.0.1", "--port", String(port), "--silent"],
        { stdio: ["ignore", "pipe", "pipe"] },
      );
      await waitForChainId(rpcUrl);
      privateKey = "0xac0974bec39a17e36ba4a6b4d238ff944bacb478cbed5efcae784d7bf4f2ff80";
    } else if (!/^0x[0-9a-fA-F]{64}$/.test(privateKey) || !/^0x[0-9a-fA-F]{40}$/.test(containerAddress)) {
      throw new Error(
        "Live publish requires PRIVATE_KEY and CONTAINER_ADDR, or run with --dry-run-fork to test against forked X Layer 196 SiteRegistry.",
      );
    }

    const chain = {
      id: 196,
      name: "X Layer",
      nativeCurrency: { name: "OKB", symbol: "OKB", decimals: 18 },
      rpcUrls: { default: { http: [rpcUrl] } },
    };
    const publicClient = createPublicClient({ chain, transport: http(rpcUrl) });
    let activeAccount = privateKeyToAccount(privateKey);

    if (dryRunFork) {
      // On forked X Layer 196, impersonate live owner of Processor 0 circuit #1 to open its real ERC-6551 Container
      const procOwner = await publicClient.readContract({
        address: TAPEOUT_CFG.tapeout.sampleProcessor0,
        abi: PROCESSOR_ABI,
        functionName: "ownerOf",
        args: [1n],
      });
      await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "anvil_impersonateAccount", params: [procOwner] }),
      });
      await fetch(rpcUrl, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 2,
          method: "anvil_setBalance",
          params: [procOwner, "0x" + parseEther("2").toString(16)],
        }),
      });
      const openFee = await publicClient.readContract({
        address: TAPEOUT_CFG.tapeout.containerOpener,
        abi: CONTAINER_OPENER_ABI,
        functionName: "FEE",
      });
      const impWallet = createWalletClient({ account: procOwner, chain, transport: http(rpcUrl) });
      // Open container if not already active (or fetch existing)
      try {
        const openHash = await impWallet.writeContract({
          account: procOwner,
          address: TAPEOUT_CFG.tapeout.containerOpener,
          abi: CONTAINER_OPENER_ABI,
          functionName: "open",
          args: [TAPEOUT_CFG.tapeout.sampleProcessor0, 1n],
          value: openFee,
        });
        await publicClient.waitForTransactionReceipt({ hash: openHash });
      } catch {
        // Container may already be opened on mainnet fork
      }
      containerAddress = await publicClient.readContract({
        address: TAPEOUT_CFG.tapeout.containerOpener,
        abi: CONTAINER_OPENER_ABI,
        functionName: "accountOf",
        args: [TAPEOUT_CFG.tapeout.sampleProcessor0, 1n],
      });
      activeAccount = procOwner;
      console.log(`Forked live TapeOut container for Processor0 #1: ${containerAddress} (owner ${procOwner})`);
    }

    const walletClient = createWalletClient({ account: activeAccount, chain, transport: http(rpcUrl) });

    const siteRegistry = TAPEOUT_CFG.tapeout.siteRegistryProxy;
    const uploaded = [];
    let totalGasUsed = 0n;

    for (const file of files) {
      const chunks = [];
      for (let offset = 0; offset < file.bytes.length; offset += CHUNK_LIMIT) {
        chunks.push(file.bytes.subarray(offset, offset + CHUNK_LIMIT));
      }
      if (chunks.length === 0) chunks.push(Buffer.alloc(0));

      const putHash = await walletClient.writeContract({
        address: siteRegistry,
        abi: SITE_REGISTRY_ABI,
        functionName: "putFile",
        args: [containerAddress, file.sitePath, file.contentType, file.sha256, toHex(chunks[0])],
      });
      const putReceipt = await publicClient.waitForTransactionReceipt({ hash: putHash });
      totalGasUsed += putReceipt.gasUsed;

      const chunkHashes = [putHash];
      for (let i = 1; i < chunks.length; i++) {
        const appHash = await walletClient.writeContract({
          address: siteRegistry,
          abi: SITE_REGISTRY_ABI,
          functionName: "appendChunk",
          args: [containerAddress, file.sitePath, BigInt(i), toHex(chunks[i])],
        });
        const appReceipt = await publicClient.waitForTransactionReceipt({ hash: appHash });
        totalGasUsed += appReceipt.gasUsed;
        chunkHashes.push(appHash);
      }

      // Byte-for-byte SHA-256 readback verification from chain
      const onChainHex = await publicClient.readContract({
        address: siteRegistry,
        abi: SITE_REGISTRY_ABI,
        functionName: "read",
        args: [containerAddress, file.sitePath],
      });
      const readBytes = Buffer.from(hexToBytes(onChainHex));
      const readSha256 = "0x" + crypto.createHash("sha256").update(readBytes).digest("hex");
      if (readSha256 !== file.sha256 || readBytes.length !== file.bytes.length) {
        throw new Error(`SHA-256 mismatch on ${file.sitePath}: expected ${file.sha256}, got ${readSha256}`);
      }

      const info = await publicClient.readContract({
        address: siteRegistry,
        abi: SITE_REGISTRY_ABI,
        functionName: "fileInfo",
        args: [containerAddress, file.sitePath],
      });

      uploaded.push({
        sitePath: file.sitePath,
        bytes: file.bytes.length,
        chunks: Number(info[4]),
        sha256: file.sha256,
        verifiedMatch: true,
        txHashes: chunkHashes,
      });
      console.log(`  [VERIFIED SHA-256] ${file.sitePath} (${file.bytes.length} B, ${chunks.length} chunk(s))`);
    }

    const fbHash = await walletClient.writeContract({
      address: siteRegistry,
      abi: SITE_REGISTRY_ABI,
      functionName: "setFallback",
      args: [containerAddress, "/index.html"],
    });
    const fbReceipt = await publicClient.waitForTransactionReceipt({ hash: fbHash });
    totalGasUsed += fbReceipt.gasUsed;

    const outPath = path.join(
      REPO_ROOT,
      "results",
      dryRunFork ? "deweb-dryrun.json" : "deweb.json",
    );
    const report = {
      publishedAt: new Date().toISOString(),
      mode: dryRunFork ? "fork-196-dry-run" : "mainnet-196",
      siteRegistry,
      containerAddress,
      totalBytes,
      totalGasUsed: totalGasUsed.toString(),
      fallbackTxHash: fbHash,
      files: uploaded,
    };
    fs.writeFileSync(outPath, JSON.stringify(report, null, 2) + "\n", "utf8");
    console.log(`DeWEB publish & byte-for-byte SHA-256 verification PASS! Saved -> ${outPath}`);
  } finally {
    await stopChild(anvilProc);
  }
}

main().catch((err) => {
  console.error("[FAIL]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
