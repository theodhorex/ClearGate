import { useEffect, useState } from "react";
import { IconCheck, IconExternal, IconShieldAlert } from "../components/Icons";
import {
  AgentTrustScoreView,
  CardMandateView,
  ClearGateConfig,
  DecodedReceiptLog,
  TxReceipt,
  connectWallet,
  decodeGetAgentTrustScore,
  decodeGetCard,
  decodeMerchantStates,
  decodeReceiptLogs,
  decodeRevertError,
  decodeSingleBytesReturn,
  defaultSevenDaysLocalInput,
  encodeAccountOf,
  encodeApproveIntent,
  encodeApproveIntentWithReason,
  encodeComputeIntentHash,
  encodeGetAgentTrustScore,
  encodeGetCard,
  encodeIsAllowedMerchant,
  encodeIsOpened,
  encodeMerchantStates,
  encodeRemainingDailyBudget,
  encodeRemainingTotalBudget,
  encodeSyncAutoRiskCircuit,
  encodeSyncCircuitLatch,
  encodeTapeOutEval,
  encodeToggleFreeze,
  ethCall,
  explorerTxLink,
  fetchChainId,
  formatUnixTs,
  formatUnits6,
  getWalletAccounts,
  parseUnits6,
  rpcCall,
  sendContractTx,
  shortAddr,
} from "../lib/chain";
import { isAddress } from "../lib/crypto";

interface VerifyProps {
  config: ClearGateConfig;
}

interface AllowlistRow {
  address: string;
  label: string;
  allowed: boolean;
  lastCumulative: bigint;
  lastNonce: bigint;
}

interface TapeOutProbe {
  processor: string;
  circuitId: string;
  eval03: string;
  isOpened: boolean | null;
  containerAccount: string;
}

export function Verify({ config }: VerifyProps) {
  const [cardIdInput, setCardIdInput] = useState(config.cardId || "1");
  const [loadingCard, setLoadingCard] = useState(false);
  const [cardError, setCardError] = useState("");
  const [card, setCard] = useState<CardMandateView | null>(null);
  const [remTotal, setRemTotal] = useState<bigint | null>(null);
  const [remDaily, setRemDaily] = useState<bigint | null>(null);
  const [trustScore, setTrustScore] = useState<AgentTrustScoreView | null>(null);
  const [allowRows, setAllowRows] = useState<AllowlistRow[]>([]);
  const [customMerchant, setCustomMerchant] = useState("");
  const [tapeOut, setTapeOut] = useState<TapeOutProbe | null>(null);
  const [liveChainId, setLiveChainId] = useState<number>(config.chainId);

  // Tx Hash Verifier state
  const [txHashInput, setTxHashInput] = useState("");
  const [txLoading, setTxLoading] = useState(false);
  const [txError, setTxError] = useState("");
  const [txReceipt, setTxReceipt] = useState<TxReceipt | null>(null);
  const [txLogs, setTxLogs] = useState<DecodedReceiptLog[]>([]);

  // Guardian Actions state (supports 1-click query-param prefill from Merchant / TapeSend)
  const [walletAddr, setWalletAddr] = useState("");
  const [useAnvilAcct, setUseAnvilAcct] = useState(config.preset === "anvil");
  const [intentMerchant, setIntentMerchant] = useState(config.merchantA);
  const [intentDelta, setIntentDelta] = useState("3.50");
  const [intentNonce, setIntentNonce] = useState("1");
  const [intentReasonHash, setIntentReasonHash] = useState("");
  const [intentExpiryLocal, setIntentExpiryLocal] = useState(() => defaultSevenDaysLocalInput());
  const [latchInputHex, setLatchInputHex] = useState("0x03");
  const [actionBusy, setActionBusy] = useState(false);
  const [actionMsg, setActionMsg] = useState("");
  const [actionTxHash, setActionTxHash] = useState("");

  useEffect(() => {
    const syncFromHashQuery = () => {
      const qStr = window.location.hash.includes("?")
        ? window.location.hash.split("?")[1]
        : window.location.search.replace(/^\?/, "");
      if (!qStr) return;
      const p = new URLSearchParams(qStr);
      const qCard = p.get("card");
      const qMerchant = p.get("intentMerchant");
      const qDelta = p.get("intentDelta");
      const qNonce = p.get("intentNonce");
      const qReason = p.get("reasonHash");
      if (qCard && /^\d+$/.test(qCard)) setCardIdInput(qCard);
      if (qMerchant && isAddress(qMerchant)) setIntentMerchant(qMerchant);
      if (qDelta && /^\d+(\.\d+)?$/.test(qDelta)) setIntentDelta(qDelta);
      if (qNonce && /^\d+$/.test(qNonce)) setIntentNonce(qNonce);
      if (qReason && /^0x[0-9a-fA-F]{64}$/.test(qReason)) setIntentReasonHash(qReason);
    };
    syncFromHashQuery();
    window.addEventListener("hashchange", syncFromHashQuery);
    return () => window.removeEventListener("hashchange", syncFromHashQuery);
  }, []);

  useEffect(() => {
    setUseAnvilAcct(config.preset === "anvil");
    getWalletAccounts().then((accts) => {
      if (accts[0]) setWalletAddr(accts[0]);
    }).catch(() => {});
  }, [config.preset]);

  async function loadOnChainState() {
    setCardError("");
    setLoadingCard(true);
    try {
      const cid = await fetchChainId(config.rpcUrl);
      setLiveChainId(cid);

      const cardId = BigInt(cardIdInput.trim() || "1");
      let procAddr = config.processorAddress;
      let circuitId = BigInt(config.circuitId || "1");

      if (isAddress(config.vaultAddress)) {
        const [cardHex, remTotHex, remDayHex] = await Promise.all([
          ethCall(config.rpcUrl, config.vaultAddress, encodeGetCard(cardId)),
          ethCall(config.rpcUrl, config.vaultAddress, encodeRemainingTotalBudget(cardId)),
          ethCall(config.rpcUrl, config.vaultAddress, encodeRemainingDailyBudget(cardId)),
        ]);
        const decoded = decodeGetCard(cardHex);
        setCard(decoded);
        setRemTotal(BigInt(remTotHex));
        setRemDaily(BigInt(remDayHex));

        try {
          const trustHex = await ethCall(
            config.rpcUrl,
            config.vaultAddress,
            encodeGetAgentTrustScore(cardId)
          );
          setTrustScore(decodeGetAgentTrustScore(trustHex));
        } catch {
          setTrustScore(null);
        }

        if (decoded.processorAddress !== "0x0000000000000000000000000000000000000000") {
          procAddr = decoded.processorAddress;
          circuitId = decoded.circuitId;
        }

        const candidates: Array<{ addr: string; label: string }> = [
          { addr: config.merchantA, label: "Configured Merchant A" },
          { addr: config.merchantB, label: "Configured Merchant B" },
          { addr: config.rogueAddress, label: "Rogue Test Target" },
        ];
        if (isAddress(customMerchant)) {
          candidates.push({ addr: customMerchant, label: "Custom Checked Address" });
        }

        const checked = await Promise.all(
          candidates
            .filter((c) => isAddress(c.addr))
            .map(async (c) => {
              const [allowHex, msHex] = await Promise.all([
                ethCall(config.rpcUrl, config.vaultAddress, encodeIsAllowedMerchant(cardId, c.addr)),
                ethCall(config.rpcUrl, config.vaultAddress, encodeMerchantStates(cardId, c.addr)),
              ]);
              const ms = decodeMerchantStates(msHex);
              return {
                address: c.addr,
                label: c.label,
                allowed: BigInt(allowHex) !== 0n,
                lastCumulative: ms.lastCumulativeAmount,
                lastNonce: ms.lastNonce,
              };
            })
        );
        setAllowRows(checked);
      } else {
        setCard(null);
        setRemTotal(null);
        setRemDaily(null);
        setTrustScore(null);
        setAllowRows([]);
      }

      // Direct TapeOut Processor + ContainerOpener verification
      if (isAddress(procAddr)) {
        let eval03 = "Revert / Unavailable";
        try {
          const evalRaw = await ethCall(config.rpcUrl, procAddr, encodeTapeOutEval(circuitId, "0x03"));
          eval03 = decodeSingleBytesReturn(evalRaw);
        } catch {
          // keep unavailable label if processor call reverts
        }
        let isOpened: boolean | null = null;
        let containerAccount = "";
        if (isAddress(config.containerOpener)) {
          try {
            const [openedHex, acctHex] = await Promise.all([
              ethCall(config.rpcUrl, config.containerOpener, encodeIsOpened(procAddr, circuitId)),
              ethCall(config.rpcUrl, config.containerOpener, encodeAccountOf(procAddr, circuitId)),
            ]);
            isOpened = BigInt(openedHex) !== 0n;
            containerAccount = "0x" + acctHex.slice(-40);
          } catch {
            // ignore if opener unavailable
          }
        }
        setTapeOut({
          processor: procAddr,
          circuitId: circuitId.toString(),
          eval03,
          isOpened,
          containerAccount,
        });
      }
    } catch (err) {
      setCardError(decodeRevertError(err instanceof Error ? err.message : String(err)));
    } finally {
      setLoadingCard(false);
    }
  }

  useEffect(() => {
    loadOnChainState();
  }, [
    config.rpcUrl,
    config.vaultAddress,
    config.cardId,
    config.processorAddress,
    config.containerOpener,
    config.circuitId,
  ]);

  async function inspectTxHash() {
    setTxError("");
    setTxReceipt(null);
    setTxLogs([]);
    const hash = txHashInput.trim();
    if (!/^0x[0-9a-fA-F]{64}$/.test(hash)) {
      setTxError("Enter a valid 66-character 0x transaction hash.");
      return;
    }
    setTxLoading(true);
    try {
      const receipt = await rpcCall<TxReceipt | null>(config.rpcUrl, "eth_getTransactionReceipt", [hash]);
      if (!receipt) {
        setTxError("Transaction receipt not found on active RPC.");
        return;
      }
      setTxReceipt(receipt);
      setTxLogs(decodeReceiptLogs(receipt));
    } catch (err) {
      setTxError(err instanceof Error ? err.message : String(err));
    } finally {
      setTxLoading(false);
    }
  }

  async function handleConnectWallet() {
    setActionMsg("");
    try {
      const accts = await connectWallet();
      if (accts[0]) setWalletAddr(accts[0]);
    } catch (err) {
      setActionMsg(err instanceof Error ? err.message : String(err));
    }
  }

  async function runGuardianTx(kind: "approve" | "freeze" | "unfreeze" | "latch" | "autorisk") {
    setActionMsg("");
    setActionTxHash("");
    if (!isAddress(config.vaultAddress)) {
      setActionMsg("Set ClearGateVault address in Network Config before submitting transactions.");
      return;
    }
    setActionBusy(true);
    try {
      const cardId = BigInt(cardIdInput.trim() || "1");
      let data: `0x${string}`;
      const preferredFrom = useAnvilAcct && card ? (kind === "unfreeze" || kind === "approve" ? card.guardian : card.owner) : walletAddr || undefined;

      if (kind === "approve") {
        if (!isAddress(intentMerchant)) throw new Error("Invalid merchant address for intent.");
        const delta = parseUnits6(intentDelta);
        const nonce = BigInt(intentNonce.trim() || "1");
        const expMs = Date.parse(intentExpiryLocal);
        if (!Number.isFinite(expMs)) throw new Error("Choose a valid expiry date/time.");
        const expiresAt = BigInt(Math.floor(expMs / 1000));
        const intentHash = await ethCall(
          config.rpcUrl,
          config.vaultAddress,
          encodeComputeIntentHash(cardId, intentMerchant, delta, nonce)
        );
        data = /^0x[0-9a-fA-F]{64}$/.test(intentReasonHash.trim())
          ? encodeApproveIntentWithReason(cardId, intentHash, expiresAt, intentReasonHash.trim())
          : encodeApproveIntent(cardId, intentHash, expiresAt);
      } else if (kind === "freeze") {
        data = encodeToggleFreeze(cardId, true);
      } else if (kind === "unfreeze") {
        data = encodeToggleFreeze(cardId, false);
      } else if (kind === "autorisk") {
        data = encodeSyncAutoRiskCircuit(cardId);
      } else {
        data = encodeSyncCircuitLatch(cardId, latchInputHex.trim() || "0x03");
      }

      const res = await sendContractTx({
        rpcUrl: config.rpcUrl,
        to: config.vaultAddress,
        data,
        from: preferredFrom,
        preferAnvilAccount: useAnvilAcct,
        expectedChainId: liveChainId,
      });
      setActionTxHash(res.txHash);
      setActionMsg(
        `Submitted via ${shortAddr(res.signerUsed)} — status: ${
          res.receipt ? (res.receipt.status === "0x1" ? "Confirmed (0x1)" : "Reverted (0x0)") : "Pending"
        }`
      );
      await loadOnChainState();
    } catch (err) {
      setActionMsg(decodeRevertError(err instanceof Error ? err.message : String(err)));
    } finally {
      setActionBusy(false);
    }
  }

  return (
    <div className="container section-band stack-lg">
      <div className="row-wrap" style={{ justifyContent: "space-between", alignItems: "flex-end" }}>
        <div className="stack-sm">
          <h1 style={{ fontSize: "1.875rem", fontWeight: 750 }}>Guardian Console &amp; Self-Verifier</h1>
          <p className="muted" style={{ maxWidth: "66ch" }}>
            Browser-direct JSON-RPC reader for <code className="mono">ClearGateVault</code> mandates,
            TapeOut <code className="mono">ERC-6551</code> circuit state, and transaction event logs.
          </p>
        </div>

        <div className="row-wrap">
          <div className="field" style={{ width: "8rem" }}>
            <label className="field-label" htmlFor="verify-card-id">Card ID</label>
            <input
              id="verify-card-id"
              className="input tabular"
              type="number"
              min={1}
              value={cardIdInput}
              onChange={(e) => setCardIdInput(e.target.value)}
            />
          </div>
          <button
            type="button"
            className="btn btn-primary"
            style={{ alignSelf: "flex-end" }}
            onClick={loadOnChainState}
            disabled={loadingCard}
          >
            {loadingCard ? "Reading RPC…" : "Refresh On-Chain State"}
          </button>
        </div>
      </div>

      {!isAddress(config.vaultAddress) && (
        <div className="alert alert-warn text-sm">
          <strong>Vault Address Unset:</strong> Reading live TapeOut contracts on RPC{" "}
          <code className="mono">{config.rpcUrl}</code>. Set a deployed{" "}
          <code className="mono">ClearGateVault</code> address in <strong>Network Config</strong> (or{" "}
          <code className="mono">?vault=0x…</code>) to inspect card mandates and execute Guardian actions.
        </div>
      )}

      {cardError && (
        <div className="alert alert-danger text-sm" role="alert">
          <strong>RPC Read Error:</strong> {cardError}
        </div>
      )}

      {card && (
        <section className="stack-md" aria-label="On-chain card mandate summary">
          <div className="stat-grid">
            <div className="panel stack-sm">
              <span className="text-sm muted">Mandate Status</span>
              <div>
                <span
                  className={`badge ${
                    card.status === 0 ? "badge-ok" : card.status === 1 ? "badge-warn" : "badge-danger"
                  }`}
                >
                  {card.status === 0 ? <IconCheck /> : <IconShieldAlert />}
                  {card.statusLabel}
                </span>
              </div>
              <span className="text-sm muted">
                Circuit Gate: <strong>{card.enforceCircuitGate ? "Enforced" : "Off"}</strong>
              </span>
            </div>

            {trustScore && (
              <div className="panel stack-sm">
                <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                  <span className="text-sm muted">Agent Trust Score</span>
                  <span
                    className={`badge ${
                      trustScore.tier === "PRIME" || trustScore.tier === "TRUSTED"
                        ? "badge-ok"
                        : trustScore.tier === "CAUTION"
                        ? "badge-warn"
                        : "badge-danger"
                    }`}
                  >
                    {trustScore.tier}
                  </span>
                </div>
                <strong className="tabular" style={{ fontSize: "1.25rem" }}>
                  {trustScore.scorePercent} / 100
                </strong>
                <span className="text-sm muted tabular">
                  Settled: {trustScore.successfulSettlements.toString()} · Refusals:{" "}
                  {trustScore.refusalCount.toString()} · Trips: {trustScore.latchTrips.toString()}
                </span>
              </div>
            )}

            <div className="panel stack-sm">
              <span className="text-sm muted">Collateral Deposited</span>
              <strong className="tabular" style={{ fontSize: "1.25rem" }}>
                {formatUnits6(card.deposited)} USDT0
              </strong>
              <span className="text-sm muted tabular">
                Settled: {formatUnits6(card.totalSettled)} · Fees: {formatUnits6(card.totalProtocolFees)}
              </span>
            </div>

            <div className="panel stack-sm">
              <span className="text-sm muted">Remaining Total Budget</span>
              <strong className="tabular" style={{ fontSize: "1.25rem" }}>
                {remTotal !== null ? `${formatUnits6(remTotal)} USDT0` : "—"}
              </strong>
              <span className="text-sm muted tabular">
                Cap: {formatUnits6(card.totalBudget)} · Per-Tx: {formatUnits6(card.perPaymentCap)}
              </span>
            </div>

            <div className="panel stack-sm">
              <span className="text-sm muted">Remaining 24h Daily Budget</span>
              <strong className="tabular" style={{ fontSize: "1.25rem" }}>
                {remDaily !== null ? `${formatUnits6(remDaily)} USDT0` : "—"}
              </strong>
              <span className="text-sm muted tabular">
                Daily Cap: {formatUnits6(card.dailyCap)} · Guardian &gt; {formatUnits6(card.approvalThreshold)}
              </span>
            </div>
          </div>

          <div className="two-col">
            <div className="panel stack-sm">
              <h2 style={{ fontSize: "1.0625rem" }}>Roles &amp; Schedule</h2>
              <div className="table-wrap">
                <table>
                  <tbody>
                    <tr><th>Owner</th><td className="mono">{card.owner}</td></tr>
                    <tr><th>Guardian</th><td className="mono">{card.guardian}</td></tr>
                    <tr><th>Agent Signer</th><td className="mono">{card.agentSigner}</td></tr>
                    <tr><th>Token</th><td className="mono">{card.token}</td></tr>
                    <tr><th>Expiry</th><td>{formatUnixTs(card.expiry)}</td></tr>
                    <tr><th>Grace Period</th><td className="tabular">{card.gracePeriod.toString()} s</td></tr>
                    <tr><th>Protocol Fee</th><td className="tabular">{(card.feeBps / 100).toFixed(2)}% ({card.feeBps} bps)</td></tr>
                    <tr><th>Circuit State</th><td className="mono">{card.circuitState || "0x"}</td></tr>
                  </tbody>
                </table>
              </div>
            </div>

            <div className="panel stack-md">
              <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                <h2 style={{ fontSize: "1.0625rem" }}>Merchant Allowlist Check</h2>
                <span className="badge badge-neutral tabular">{card.allowlistCount} allowlisted</span>
              </div>
              <div className="row-wrap">
                <label className="sr-only" htmlFor="custom-merchant-check" style={{ position: "absolute", left: "-9999px" }}>
                  Check merchant address
                </label>
                <input
                  id="custom-merchant-check"
                  className="input mono"
                  style={{ flex: 1 }}
                  placeholder="0x… check any merchant address"
                  spellCheck={false}
                  value={customMerchant}
                  onChange={(e) => setCustomMerchant(e.target.value)}
                />
                <button type="button" className="btn" onClick={loadOnChainState}>
                  Check
                </button>
              </div>
              <div className="table-wrap">
                <table>
                  <thead>
                    <tr>
                      <th>Merchant</th>
                      <th>Allowed</th>
                      <th>Last Nonce / Cum.</th>
                    </tr>
                  </thead>
                  <tbody>
                    {allowRows.map((row) => (
                      <tr key={row.address}>
                        <td>
                          <div style={{ fontWeight: 600 }}>{row.label}</div>
                          <div className="mono text-sm muted">{shortAddr(row.address)}</div>
                        </td>
                        <td>
                          <span className={`badge ${row.allowed ? "badge-ok" : "badge-danger"}`}>
                            {row.allowed ? "Allowed" : "Blocked"}
                          </span>
                        </td>
                        <td className="tabular">
                          #{row.lastNonce.toString()} / {formatUnits6(row.lastCumulative)}
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        </section>
      )}

      {tapeOut && (
        <section className="panel stack-sm" aria-label="TapeOut circuit status">
          <div className="row-wrap" style={{ justifyContent: "space-between" }}>
            <h2 style={{ fontSize: "1.0625rem" }}>
              Live TapeOut Processor &amp; ERC-6551 Container Probe
            </h2>
            <span className="badge badge-neutral tabular">Chain ID {liveChainId}</span>
          </div>
          <div className="table-wrap">
            <table>
              <tbody>
                <tr><th>Processor</th><td className="mono">{tapeOut.processor}</td></tr>
                <tr><th>Circuit ID</th><td className="tabular">{tapeOut.circuitId}</td></tr>
                <tr><th>Processor.eval(id, 0x03)</th><td className="mono">{tapeOut.eval03}</td></tr>
                <tr>
                  <th>ContainerOpener.isOpened</th>
                  <td>
                    {tapeOut.isOpened === null ? "Unavailable" : tapeOut.isOpened ? "Opened (true)" : "Closed (false)"}
                  </td>
                </tr>
                <tr><th>Container ERC-6551 Account</th><td className="mono">{tapeOut.containerAccount || "—"}</td></tr>
              </tbody>
            </table>
          </div>
        </section>
      )}

      <div className="two-col">
        <section className="panel stack-md" aria-labelledby="tx-verifier-heading">
          <div>
            <h2 id="tx-verifier-heading" style={{ fontSize: "1.125rem" }}>
              Transaction Hash &amp; Event Verifier
            </h2>
            <p className="text-sm muted">
              Inspect any <code className="mono">settleBatch</code>,{" "}
              <code className="mono">trySimulateAndRecord</code>, or Guardian transaction directly via RPC.
            </p>
          </div>
          <div className="row-wrap">
            <label htmlFor="tx-hash-input" className="field-label" style={{ width: "100%" }}>
              Transaction Hash
            </label>
            <input
              id="tx-hash-input"
              className="input mono"
              style={{ flex: 1 }}
              placeholder="0x…"
              spellCheck={false}
              value={txHashInput}
              onChange={(e) => setTxHashInput(e.target.value)}
            />
            <button type="button" className="btn btn-primary" onClick={inspectTxHash} disabled={txLoading}>
              {txLoading ? "Fetching…" : "Decode Receipt"}
            </button>
          </div>

          {txError && (
            <div className="alert alert-danger text-sm" role="alert">{txError}</div>
          )}

          {txReceipt && (
            <div className="stack-sm">
              <div className="panel-subtle row-wrap text-sm" style={{ justifyContent: "space-between" }}>
                <span>
                  Status: <strong>{txReceipt.status === "0x1" ? "Confirmed" : "Reverted"}</strong> ·
                  Block <span className="tabular">{BigInt(txReceipt.blockNumber).toString()}</span> ·
                  Gas <span className="tabular">{BigInt(txReceipt.gasUsed).toLocaleString("en-US")}</span>
                </span>
                {explorerTxLink(liveChainId, txReceipt.transactionHash) && (
                  <a
                    href={explorerTxLink(liveChainId, txReceipt.transactionHash)!}
                    target="_blank"
                    rel="noreferrer"
                    className="row-wrap"
                  >
                    OKLink <IconExternal />
                  </a>
                )}
              </div>

              {txLogs.length === 0 ? (
                <p className="text-sm muted">Receipt has 0 emitted event logs.</p>
              ) : (
                <div className="table-wrap">
                  <table>
                    <thead>
                      <tr>
                        <th>Event</th>
                        <th>Decoded Fields</th>
                      </tr>
                    </thead>
                    <tbody>
                      {txLogs.map((log) => (
                        <tr key={log.index}>
                          <td><strong>{log.event}</strong></td>
                          <td className="mono text-sm">
                            {Object.entries(log.fields)
                              .map(([k, v]) => `${k}=${v}`)
                              .join(" | ")}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
              )}
            </div>
          )}
        </section>

        <section className="panel stack-md" aria-labelledby="guardian-heading">
          <div className="row-wrap" style={{ justifyContent: "space-between" }}>
            <div>
              <h2 id="guardian-heading" style={{ fontSize: "1.125rem" }}>Guardian Actions</h2>
              <p className="text-sm muted">Approve high-value intents, toggle freeze, or sync TapeOut LATCH.</p>
            </div>
            {!useAnvilAcct && (
              <button type="button" className="btn btn-sm" onClick={handleConnectWallet}>
                {walletAddr ? shortAddr(walletAddr) : "Connect Wallet"}
              </button>
            )}
          </div>

          <label className="row-wrap text-sm" style={{ cursor: "pointer" }}>
            <input
              type="checkbox"
              checked={useAnvilAcct}
              onChange={(e) => setUseAnvilAcct(e.target.checked)}
            />
            Anvil test account mode (submits via RPC unlocked owner/guardian)
          </label>

          <div className="panel-subtle stack-sm">
            <h3 style={{ fontSize: "0.9375rem" }}>Approve High-Value Intent</h3>
            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="g-merchant">Merchant</label>
                <input
                  id="g-merchant"
                  className="input mono"
                  spellCheck={false}
                  value={intentMerchant}
                  onChange={(e) => setIntentMerchant(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="g-delta">Delta (USDT0)</label>
                <input
                  id="g-delta"
                  className="input tabular"
                  value={intentDelta}
                  onChange={(e) => setIntentDelta(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="g-nonce">Voucher Nonce</label>
                <input
                  id="g-nonce"
                  className="input tabular"
                  type="number"
                  min={1}
                  value={intentNonce}
                  onChange={(e) => setIntentNonce(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="g-expiry">Approval Expiry (now + 7d)</label>
                <input
                  id="g-expiry"
                  className="input tabular"
                  type="datetime-local"
                  value={intentExpiryLocal}
                  onChange={(e) => setIntentExpiryLocal(e.target.value)}
                />
              </div>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label className="field-label" htmlFor="g-reason-hash">Proof-of-Intent Reason Hash (Optional bytes32)</label>
                <input
                  id="g-reason-hash"
                  className="input mono"
                  placeholder="0x… auto-filled via Guardian escalation deep-link"
                  spellCheck={false}
                  value={intentReasonHash}
                  onChange={(e) => setIntentReasonHash(e.target.value)}
                />
              </div>
            </div>
            <button
              type="button"
              className="btn btn-primary"
              disabled={actionBusy}
              onClick={() => runGuardianTx("approve")}
            >
              Approve Intent On-Chain
            </button>
          </div>

          <div className="row-wrap">
            <button
              type="button"
              className="btn btn-danger"
              disabled={actionBusy}
              onClick={() => runGuardianTx("freeze")}
            >
              Freeze Card
            </button>
            <button
              type="button"
              className="btn"
              disabled={actionBusy}
              onClick={() => runGuardianTx("unfreeze")}
            >
              Unfreeze Card
            </button>
          </div>

          <div className="row-wrap">
            <div className="field" style={{ width: "9rem" }}>
              <label className="field-label" htmlFor="g-latch-in">Circuit Input</label>
              <input
                id="g-latch-in"
                className="input mono"
                value={latchInputHex}
                onChange={(e) => setLatchInputHex(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="btn btn-warn"
              style={{ alignSelf: "flex-end" }}
              disabled={actionBusy}
              onClick={() => runGuardianTx("latch")}
            >
              Sync TapeOut LATCH
            </button>
            <button
              type="button"
              className="btn"
              style={{ alignSelf: "flex-end" }}
              disabled={actionBusy}
              onClick={() => runGuardianTx("autorisk")}
            >
              Evaluate Auto-Risk Circuit
            </button>
          </div>

          {actionMsg && (
            <div className="alert text-sm stack-sm" aria-live="polite">
              <div>{actionMsg}</div>
              {actionTxHash && (
                <div className="row-wrap">
                  <code className="mono">{actionTxHash}</code>
                  {explorerTxLink(liveChainId, actionTxHash) && (
                    <a
                      href={explorerTxLink(liveChainId, actionTxHash)!}
                      target="_blank"
                      rel="noreferrer"
                      className="row-wrap"
                    >
                      OKLink <IconExternal />
                    </a>
                  )}
                </div>
              )}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
