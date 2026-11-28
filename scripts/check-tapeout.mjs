#!/usr/bin/env node
// Read-only TapeOut & X Layer Mainnet (196) health/contract verification script (no private keys needed).
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const config = JSON.parse(
  fs.readFileSync(path.join(__dirname, "..", "shared", "tapeout-xlayer.json"), "utf8")
);

async function rpcCall(rpcUrl, method, params) {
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

async function main() {
  const rpcUrl = process.env.XLAYER_RPC_URL || config.rpcs[0];
  const chainIdHex = await rpcCall(rpcUrl, "eth_chainId", []);
  const chainId = Number.parseInt(chainIdHex, 16);
  const gasPriceHex = await rpcCall(rpcUrl, "eth_gasPrice", []);
  const gasPriceWei = BigInt(gasPriceHex);

  const checks = [
    ["ProcessorFactory", config.tapeout.processorFactory],
    ["ContainerOpener", config.tapeout.containerOpener],
    ["SiteRegistryProxy", config.tapeout.siteRegistryProxy],
    ["DomainBindingProxy", config.tapeout.domainBindingProxy],
    ["DeWebHubProxy", config.tapeout.dewebHubProxy],
    ["USDT0", config.tokens.USDT0.address],
    ["USDC", config.tokens.USDC.address],
  ];

  console.log(`RPC=${rpcUrl} chainId=${chainId} gasPriceWei=${gasPriceWei}`);
  let okCount = 0;
  for (const [label, addr] of checks) {
    const code = await rpcCall(rpcUrl, "eth_getCode", [addr, "latest"]);
    const bytes = code && code !== "0x" ? (code.length - 2) / 2 : 0;
    if (bytes === 0) throw new Error(`${label} (${addr}) has 0 bytecode!`);
    okCount++;
    console.log(`  [PASS] ${label} (${addr}) -> ${bytes} bytes`);
  }
  console.log(`Verified ${okCount}/${checks.length} live X Layer contracts.`);
}

main().catch((err) => {
  console.error("[FAIL]", err.message);
  process.exit(1);
});
