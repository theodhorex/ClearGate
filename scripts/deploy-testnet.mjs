#!/usr/bin/env node
// Deploy ClearGate Testnet Suite to X Layer Testnet (Chain ID 1952).
// Requires XLAYER_TESTNET_PRIVATE_KEY (never committed, never logged) with free faucet Testnet OKB.
// Usage:
//   node scripts/deploy-testnet.mjs --dry-run
//   XLAYER_TESTNET_PRIVATE_KEY=0x... node scripts/deploy-testnet.mjs

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createPublicClient, formatEther, http } from "../offchain/node_modules/viem/_esm/index.js";
import { privateKeyToAccount } from "../offchain/node_modules/viem/_esm/accounts/index.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, "..");
const CONTRACTS_DIR = path.join(REPO_ROOT, "contracts");
const TESTNET_RPC = process.env.XLAYER_TESTNET_RPC_URL || "https://testrpc.xlayer.tech";
const TESTNET_CHAIN_ID = 1952;
const OKLINK_TESTNET = "https://www.oklink.com/x-layer-testnet";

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
  const dryRun = process.argv.includes("--dry-run");
  const privKey = (process.env.XLAYER_TESTNET_PRIVATE_KEY || process.env.PRIVATE_KEY || "").trim();

  const client = createPublicClient({ transport: http(TESTNET_RPC) });
  const chainId = await client.getChainId();
  if (chainId !== TESTNET_CHAIN_ID) {
    throw new Error(`Expected chainId ${TESTNET_CHAIN_ID}, got ${chainId} from ${TESTNET_RPC}`);
  }

  let senderAddress = "0xf39Fd6e51aad88F6F4ce6aB8827279cffFb92266";
  if (!dryRun) {
    if (!/^0x[0-9a-fA-F]{64}$/.test(privKey)) {
      throw new Error(
        "Missing XLAYER_TESTNET_PRIVATE_KEY (0x + 64 hex chars). Set env var or .env (gitignored), get free Testnet OKB at https://www.okx.com/xlayer/faucet, or pass --dry-run.",
      );
    }
    const account = privateKeyToAccount(privKey);
    senderAddress = account.address;
    const balance = await client.getBalance({ address: senderAddress });
    console.log(`Sender ${senderAddress} balance on X Layer Testnet (1952): ${formatEther(balance)} OKB`);
    if (balance < 1_000_000_000_000_000n) {
      throw new Error(
        `Insufficient Testnet OKB (${formatEther(balance)} OKB). Claim free Testnet OKB at https://www.okx.com/xlayer/faucet`,
      );
    }
  }

  const forgeArgs = [
    "script",
    "script/DeployClearGateTestnet.s.sol:DeployClearGateTestnet",
    "--rpc-url",
    TESTNET_RPC,
    "-vv",
  ];

  if (dryRun) {
    forgeArgs.push("--sender", senderAddress);
  } else {
    forgeArgs.push("--broadcast", "--private-key", privKey);
  }

  const run = spawnSync("forge", forgeArgs, {
    cwd: CONTRACTS_DIR,
    encoding: "utf8",
  });

  if (run.stdout) process.stdout.write(run.stdout);
  if (run.stderr) process.stderr.write(run.stderr);
  if (run.status !== 0) {
    throw new Error(`forge script failed with exit code ${run.status}`);
  }

  const broadcastPath = dryRun
    ? path.join(CONTRACTS_DIR, "broadcast/DeployClearGateTestnet.s.sol/1952/dry-run/run-latest.json")
    : path.join(CONTRACTS_DIR, "broadcast/DeployClearGateTestnet.s.sol/1952/run-latest.json");

  if (!fs.existsSync(broadcastPath)) {
    throw new Error(`Expected broadcast artifact not found: ${broadcastPath}`);
  }

  const rawBroadcast = JSON.parse(fs.readFileSync(broadcastPath, "utf8"));
  const deployed = {};
  const txHashes = [];
  for (const tx of rawBroadcast.transactions || []) {
    if (tx.contractName && tx.contractAddress) {
      deployed[tx.contractName] = tx.contractAddress;
    }
    if (tx.hash) {
      txHashes.push({
        type: tx.transactionType,
        contractName: tx.contractName || null,
        function: tx.function || null,
        hash: tx.hash,
        oklinkUrl: `${OKLINK_TESTNET}/tx/${tx.hash}`,
      });
    }
  }

  const record = {
    deployedAt: new Date().toISOString(),
    mode: dryRun ? "dry-run-simulation" : "broadcast-testnet-1952",
    chainId: TESTNET_CHAIN_ID,
    rpcUrl: TESTNET_RPC,
    explorer: OKLINK_TESTNET,
    sender: dryRun ? senderAddress : senderAddress,
    contracts: {
      vault: deployed.ClearGateVault || null,
      naive: deployed.ClearGateNaive || null,
      usdt0: deployed.MockERC20 || null,
      processor: deployed.MockTapeOutProcessor || null,
      opener: deployed.MockContainerOpener || null,
    },
    demoCardId: "1",
    transactions: txHashes,
  };

  if (!dryRun) {
    fs.writeFileSync(
      path.join(REPO_ROOT, "shared", "testnet-1952.json"),
      JSON.stringify(record, null, 2) + "\n",
      "utf8",
    );
    fs.writeFileSync(
      path.join(REPO_ROOT, "results", "testnet-deploy.json"),
      JSON.stringify(record, null, 2) + "\n",
      "utf8",
    );
    console.log(`\nSaved live Testnet 1952 deployment -> shared/testnet-1952.json & results/testnet-deploy.json`);
    if (record.contracts.vault) {
      console.log(
        `Frontend Testnet Query URL:\n  ?rpc=${TESTNET_RPC}&chainId=1952&vault=${record.contracts.vault}&naive=${record.contracts.naive}&processor=${record.contracts.processor}&circuit=1&card=1`,
      );
    }
  } else {
    console.log("\nDry-run Testnet 1952 check PASS:", JSON.stringify(record.contracts));
  }
}

main().catch((err) => {
  console.error("[FAIL]", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
