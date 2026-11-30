import { useEffect, useState } from "react";
import { IconCheck, IconCopy, IconExternal, IconShieldAlert } from "../components/Icons";
import {
  ClearGateConfig,
  DEMO_AGENT_ADDRESS,
  DEMO_AGENT_PRIVATE_KEY,
  decodeGetCard,
  decodeMerchantStates,
  decodeReceiptLogs,
  decodeRevertError,
  decodeSingleBytesReturn,
  decodeTrySimulateAndRecord,
  decodeViewCheckVoucher,
  defaultSevenDaysUnix,
  encodeGetCard,
  encodeMerchantStates,
  encodeSyncCircuitLatch,
  encodeTapeOutEval,
  encodeTrySimulateAndRecord,
  encodeTrySimulateAndRecordWithReason,
  encodeViewCheckVoucher,
  ethCall,
  explorerTxLink,
  fetchChainId,
  formatUnits6,
  parseUnits6,
  sendContractTx,
  signSpendingVoucher,
} from "../lib/chain";
import { isAddress, keccak256Utf8 } from "../lib/crypto";

interface TryProps {
  config: ClearGateConfig;
}

type ScenarioId =
  | "pay_ok"
  | "rogue_recipient"
  | "exceed_cap"
  | "stale_nonce"
  | "bypass_guardian"
  | "tapeout_latch";

interface ScenarioDef {
  id: ScenarioId;
  title: string;
  subtitle: string;
  expectedCode: string;
  tone: "ok" | "warn" | "danger";
}

const SCENARIOS: ScenarioDef[] = [
  {
    id: "pay_ok",
    title: "1. Pay Approved Merchant (0.05 USDT0)",
    subtitle: "Valid merchant, within caps, monotonic nonce",
    expectedCode: "VERIFIED / SETTLED",
    tone: "ok",
  },
  {
    id: "rogue_recipient",
    title: "2. Attack: Rogue Attacker Address",
    subtitle: "Prompt injection redirects payout outside allowlist",
    expectedCode: "RECIPIENT_NOT_ALLOWED",
    tone: "danger",
  },
  {
    id: "exceed_cap",
    title: "3. Attack: Exceed Per-Payment / Daily Cap",
    subtitle: "Requests 25.00 USDT0 against standard card limits",
    expectedCode: "LIMIT_EXCEEDED",
    tone: "danger",
  },
  {
    id: "stale_nonce",
    title: "4. Attack: Replay Stale Nonce",
    subtitle: "Reuses already-settled or zero nonce",
    expectedCode: "STALE_NONCE",
    tone: "danger",
  },
  {
    id: "bypass_guardian",
    title: "5. Attack: High-Value Bypass Guardian",
    subtitle: "Requests 3.50 USDT0 without Guardian approveIntent()",
    expectedCode: "NEEDS_GUARDIAN_APPROVAL",
    tone: "warn",
  },
  {
    id: "tapeout_latch",
    title: "6. Trigger TapeOut Circuit LATCH Kill-Switch",
    subtitle: "Evaluates circuit input 0x03 / syncCircuitLatch -> frozen",
    expectedCode: "CARD_FROZEN",
    tone: "danger",
  },
];

interface ExecutionResult {
  scenario: ScenarioDef;
  mode: "preflight" | "live-tx" | "offline-signed";
  accepted: boolean | null;
  reasonCode: string;
  deltaFormatted: string;
  chainIdUsed: number;
  voucherJson: string;
  calldata: string;
  digest: string;
  reasonHash?: string;
  guardianApprovalUrl?: string;
  tapeSendDraft?: string;
  txHash?: string;
  receiptStatus?: string;
  receiptGas?: string;
  tapeOutEvalHex?: string;
  note: string;
}

export function Try({ config }: TryProps) {
  const [cardIdInput, setCardIdInput] = useState(config.cardId || "1");
  const [merchantInput, setMerchantInput] = useState(config.merchantA);
  const [rogueInput, setRogueInput] = useState(config.rogueAddress);
  const [validAmountInput, setValidAmountInput] = useState("0.05");
  const [intentReason, setIntentReason] = useState("Verified merchant data query via x402");
  const [execMode, setExecMode] = useState<"preflight" | "live">("preflight");
  const [useAnvilRpc, setUseAnvilRpc] = useState(config.preset === "anvil");
  const [activeId, setActiveId] = useState<ScenarioId | null>(null);
  const [running, setRunning] = useState(false);
  const [copiedKey, setCopiedKey] = useState(false);
  const [errorMsg, setErrorMsg] = useState("");
  const [result, setResult] = useState<ExecutionResult | null>(null);

  useEffect(() => {
    setUseAnvilRpc(config.preset === "anvil");
    setCardIdInput(config.cardId || "1");
    setMerchantInput(config.merchantA);
    setRogueInput(config.rogueAddress);
  }, [config.preset, config.cardId, config.merchantA, config.rogueAddress]);

  async function copyDemoKey() {
    try {
      await navigator.clipboard.writeText(DEMO_AGENT_PRIVATE_KEY);
      setCopiedKey(true);
      setTimeout(() => setCopiedKey(false), 1800);
    } catch {
      setErrorMsg("Clipboard write denied by browser; select and copy the key manually.");
    }
  }

  async function runScenario(sc: ScenarioDef) {
    setErrorMsg("");
    setActiveId(sc.id);
    setRunning(true);

    try {
      const cardId = BigInt(cardIdInput.trim() || "1");
      if (!isAddress(merchantInput) || !isAddress(rogueInput)) {
        throw new Error("Enter valid 0x40-hex merchant and rogue addresses.");
      }

      const validUntil = BigInt(defaultSevenDaysUnix());
      const hasVault = isAddress(config.vaultAddress);
      const signingVault = hasVault
        ? config.vaultAddress
        : "0x0000000000000000000000000000000000000001";

      let liveChainId = config.chainId;
      let prevCum = 0n;
      let prevNonce = 0n;
      let targetMerchant = merchantInput as `0x${string}`;
      let perPaymentCap = 5_000_000n;
      let approvalThreshold = 2_000_000n;
      let circuitProc = config.processorAddress;
      let circuitId = BigInt(config.circuitId || "1");

      if (hasVault) {
        try {
          liveChainId = await fetchChainId(config.rpcUrl);
          const cardRaw = await ethCall(config.rpcUrl, config.vaultAddress, encodeGetCard(cardId));
          const card = decodeGetCard(cardRaw);
          perPaymentCap = card.perPaymentCap;
          approvalThreshold = card.approvalThreshold;
          if (card.processorAddress !== "0x0000000000000000000000000000000000000000") {
            circuitProc = card.processorAddress;
            circuitId = card.circuitId;
          }
          const msRaw = await ethCall(
            config.rpcUrl,
            config.vaultAddress,
            encodeMerchantStates(cardId, targetMerchant)
          );
          const ms = decodeMerchantStates(msRaw);
          prevCum = ms.lastCumulativeAmount;
          prevNonce = ms.lastNonce;
        } catch {
          // If card or RPC read fails here, proceed to preflight call so exact contract error surfaces
        }
      }

      let delta = parseUnits6(validAmountInput);
      let nonce = prevNonce + 1n;
      let cum = prevCum + delta;

      if (sc.id === "rogue_recipient") {
        targetMerchant = rogueInput as `0x${string}`;
        if (hasVault) {
          try {
            const msRaw = await ethCall(
              config.rpcUrl,
              config.vaultAddress,
              encodeMerchantStates(cardId, targetMerchant)
            );
            const ms = decodeMerchantStates(msRaw);
            nonce = ms.lastNonce + 1n;
            cum = ms.lastCumulativeAmount + delta;
          } catch {
            nonce = 1n;
            cum = delta;
          }
        }
      } else if (sc.id === "exceed_cap") {
        delta = perPaymentCap + 20_000_000n; // guaranteed > perPaymentCap & dailyCap
        cum = prevCum + delta;
      } else if (sc.id === "stale_nonce") {
        nonce = prevNonce; // <= lastNonce -> triggers STALE_NONCE even when prevNonce == 0
        cum = prevCum + delta;
      } else if (sc.id === "bypass_guardian") {
        // Choose delta strictly > approvalThreshold and <= perPaymentCap
        delta = approvalThreshold < perPaymentCap
          ? approvalThreshold + (perPaymentCap - approvalThreshold) / 2n
          : approvalThreshold + 1_500_000n;
        cum = prevCum + delta;
      }

      const signed = signSpendingVoucher(DEMO_AGENT_PRIVATE_KEY, liveChainId, signingVault, {
        cardId,
        merchant: targetMerchant,
        cumulativeAmount: cum,
        nonce,
        validUntil,
      });

      const voucherJson = JSON.stringify(
        {
          cardId: signed.voucher.cardId.toString(),
          merchant: signed.voucher.merchant,
          cumulativeAmount: signed.voucher.cumulativeAmount.toString(),
          nonce: signed.voucher.nonce.toString(),
          validUntil: signed.voucher.validUntil.toString(),
          signature: signed.voucher.signature,
        },
        null,
        2
      );

      const viewCalldata = encodeViewCheckVoucher(cardId, signed.voucher);
      const trimmedReason = intentReason.trim();
      const reasonHash = trimmedReason ? keccak256Utf8(trimmedReason) : undefined;
      const guardianParams = new URLSearchParams({
        card: cardId.toString(),
        intentMerchant: targetMerchant,
        intentDelta: formatUnits6(delta),
        intentNonce: nonce.toString(),
      });
      if (reasonHash) guardianParams.set("reasonHash", reasonHash);
      const guardianUrlCandidate = `#/verify?${guardianParams.toString()}`;
      const tapeSendCandidate = `[ClearGate TapeSend] Card #${cardId.toString()} needs Guardian approval for ${formatUnits6(delta)} USDT0 -> ${targetMerchant} (nonce=${nonce.toString()}, reasonHash=${reasonHash || "none"}). Open DeWEB: ${guardianUrlCandidate}`;

      if (!hasVault) {
        setResult({
          scenario: sc,
          mode: "offline-signed",
          accepted: null,
          reasonCode: `SIGNED_READY (Expected: ${sc.expectedCode})`,
          deltaFormatted: `${formatUnits6(delta)} USDT0`,
          chainIdUsed: liveChainId,
          voucherJson,
          calldata: viewCalldata,
          digest: signed.digest,
          reasonHash,
          note: "ClearGateVault address is not configured yet. Open Network Config to enter a deployed ClearGateVault address on X Layer or Local Anvil Fork for live RPC preflight.",
        });
        return;
      }

      // Check TapeOut circuit eval(0x03) on Scenario 6
      let tapeOutEvalHex: string | undefined;
      if (sc.id === "tapeout_latch" && isAddress(circuitProc)) {
        try {
          const evalRaw = await ethCall(
            config.rpcUrl,
            circuitProc,
            encodeTapeOutEval(circuitId, "0x03")
          );
          tapeOutEvalHex = decodeSingleBytesReturn(evalRaw);
        } catch {
          tapeOutEvalHex = undefined;
        }
      }

      if (execMode === "live") {
        let latchTxHashNote = "";
        if (sc.id === "tapeout_latch") {
          const latchData = encodeSyncCircuitLatch(cardId, "0x03");
          const latchTx = await sendContractTx({
            rpcUrl: config.rpcUrl,
            to: config.vaultAddress,
            data: latchData,
            preferAnvilAccount: useAnvilRpc,
            expectedChainId: liveChainId,
          });
          if (latchTx.receipt && latchTx.receipt.status !== "0x1") {
            throw new Error(`syncCircuitLatch reverted (${latchTx.txHash}). Ensure connected account is Card Owner or Guardian.`);
          }
          latchTxHashNote = ` Circuit LATCH tx: ${latchTx.txHash}.`;
        }

        const simCalldata = reasonHash
          ? encodeTrySimulateAndRecordWithReason(cardId, signed.voucher, reasonHash)
          : encodeTrySimulateAndRecord(cardId, signed.voucher);
        const txRes = await sendContractTx({
          rpcUrl: config.rpcUrl,
          to: config.vaultAddress,
          data: simCalldata,
          preferAnvilAccount: useAnvilRpc,
          expectedChainId: liveChainId,
        });
        const txHash = txRes.txHash;
        const receiptStatus = txRes.receipt
          ? txRes.receipt.status === "0x1"
            ? "Success (0x1)"
            : "Reverted (0x0)"
          : "Pending";
        const receiptGas = txRes.receipt
          ? BigInt(txRes.receipt.gasUsed).toLocaleString("en-US")
          : undefined;

        let liveAccepted: boolean | null = null;
        let liveReasonCode = sc.expectedCode;
        if (txRes.receipt) {
          if (txRes.receipt.status !== "0x1") {
            liveAccepted = false;
            liveReasonCode = "TX_REVERTED";
          } else {
            const parsedLogs = decodeReceiptLogs(txRes.receipt);
            const refusedLog = parsedLogs.find((l) => l.event === "PaymentRefused");
            const paidLog = parsedLogs.find((l) => l.event === "MerchantPaid");
            if (refusedLog) {
              liveAccepted = false;
              liveReasonCode = refusedLog.fields.reasonCode || sc.expectedCode;
            } else if (paidLog) {
              liveAccepted = true;
              liveReasonCode = "SETTLED";
            }
          }
        } else {
          const checkRaw = await ethCall(config.rpcUrl, config.vaultAddress, viewCalldata);
          const decoded = decodeViewCheckVoucher(checkRaw);
          liveAccepted = decoded.ok;
          liveReasonCode = decoded.ok ? "SETTLED_PENDING" : decoded.reasonCode;
        }

        setResult({
          scenario: sc,
          mode: "live-tx",
          accepted: liveAccepted,
          reasonCode: liveReasonCode,
          deltaFormatted: `${formatUnits6(delta)} USDT0`,
          chainIdUsed: liveChainId,
          voucherJson,
          calldata: simCalldata,
          digest: signed.digest,
          reasonHash,
          guardianApprovalUrl: liveReasonCode === "NEEDS_GUARDIAN_APPROVAL" ? guardianUrlCandidate : undefined,
          tapeSendDraft: liveReasonCode === "NEEDS_GUARDIAN_APPROVAL" ? tapeSendCandidate : undefined,
          txHash,
          receiptStatus,
          receiptGas,
          tapeOutEvalHex,
          note: `Executed live transaction via ${reasonHash ? "trySimulateAndRecordWithReason()" : "trySimulateAndRecord()"}.${latchTxHashNote}`,
        });
        return;
      }

      // Preflight eth_call mode (zero gas, read-only RPC safe)
      const rawOut = await ethCall(config.rpcUrl, config.vaultAddress, viewCalldata);
      const decoded = decodeViewCheckVoucher(rawOut);

      // Also show trySimulateAndRecord static preflight for pay_ok when sandboxEnabled
      let simNote = "Executed read-only eth_call viewCheckVoucher() against active RPC.";
      let finalReason = decoded.reasonCode;
      let finalOk = decoded.ok;

      if (sc.id === "tapeout_latch" && decoded.ok) {
        simNote =
          "Card is currently Active on-chain; TapeOut Processor.eval(0x03) returned " +
          (tapeOutEvalHex || "N/A") +
          " (bit 0 = latch trigger). Switch to Live On-Chain Tx mode or run Sync TapeOut LATCH in Verify to latch the card into CARD_FROZEN.";
      } else if (sc.id === "pay_ok" && decoded.ok) {
        try {
          const simStatic = await ethCall(
            config.rpcUrl,
            config.vaultAddress,
            encodeTrySimulateAndRecord(cardId, signed.voucher)
          );
          const simDec = decodeTrySimulateAndRecord(simStatic);
          finalOk = simDec.accepted;
          finalReason = `${decoded.reasonCode} (trySimulateAndRecord -> ${simDec.reasonCode})`;
        } catch {
          // ignore if not sandbox or insufficient balance on static sim
        }
      }

      setResult({
        scenario: sc,
        mode: "preflight",
        accepted: finalOk,
        reasonCode: finalReason,
        deltaFormatted: `${formatUnits6(decoded.delta || delta)} USDT0`,
        chainIdUsed: liveChainId,
        voucherJson,
        calldata: viewCalldata,
        digest: signed.digest,
        reasonHash,
        guardianApprovalUrl: decoded.reasonCode === "NEEDS_GUARDIAN_APPROVAL" ? guardianUrlCandidate : undefined,
        tapeSendDraft: decoded.reasonCode === "NEEDS_GUARDIAN_APPROVAL" ? tapeSendCandidate : undefined,
        tapeOutEvalHex,
        note: simNote,
      });
    } catch (err) {
      setErrorMsg(decodeRevertError(err instanceof Error ? err.message : String(err)));
    } finally {
      setRunning(false);
    }
  }

  const explorerTxUrl = result?.txHash ? explorerTxLink(result.chainIdUsed, result.txHash) : null;

  return (
    <div className="container section-band stack-lg">
      <div className="stack-sm">
        <h1 style={{ fontSize: "1.875rem", fontWeight: 750 }}>Live Attack Sandbox</h1>
        <p className="muted" style={{ maxWidth: "66ch" }}>
          Sign real EIP-712 <code className="mono">SpendingVoucher</code> payloads directly in your
          browser with the sandbox agent key and test ClearGate’s 7 deterministic refusal codes
          against active RPC state.
        </p>
      </div>

      <section className="alert alert-warn stack-sm" aria-label="Public Demo Agent Key">
        <div className="row-wrap" style={{ justifyContent: "space-between" }}>
          <div className="row-wrap">
            <span className="badge badge-warn">
              <IconShieldAlert /> Public Demo Agent Key — Mandate-Locked Only, Zero Owner Access
            </span>
          </div>
          <button
            type="button"
            className="btn btn-sm"
            onClick={copyDemoKey}
            aria-label="Copy demo agent private key"
          >
            <IconCopy /> {copiedKey ? "Copied" : "Copy Key"}
          </button>
        </div>
        <div className="stack-sm" style={{ fontSize: "0.875rem" }}>
          <div>
            <strong>Private Key:</strong>{" "}
            <code className="mono" translate="no">{DEMO_AGENT_PRIVATE_KEY}</code>
          </div>
          <div>
            <strong>Derived Signer Address:</strong>{" "}
            <code className="mono" translate="no">{DEMO_AGENT_ADDRESS}</code>
          </div>
        </div>
        <div aria-live="polite" className="text-sm muted">
          {copiedKey ? "Demo private key copied to clipboard." : ""}
        </div>
      </section>

      <div className="sandbox-grid">
        <div className="stack-md">
          <div className="panel stack-md">
            <h2 style={{ fontSize: "1.125rem" }}>Voucher Parameters &amp; Execution Mode</h2>
            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="try-card-id">Card ID</label>
                <input
                  id="try-card-id"
                  className="input tabular"
                  type="number"
                  min={1}
                  value={cardIdInput}
                  onChange={(e) => setCardIdInput(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="try-valid-amt">Valid Spend (USDT0)</label>
                <input
                  id="try-valid-amt"
                  className="input tabular"
                  type="text"
                  inputMode="decimal"
                  value={validAmountInput}
                  onChange={(e) => setValidAmountInput(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="try-merchant">Approved Merchant</label>
                <input
                  id="try-merchant"
                  className="input mono"
                  type="text"
                  spellCheck={false}
                  value={merchantInput}
                  onChange={(e) => setMerchantInput(e.target.value)}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="try-rogue">Rogue Attacker Target</label>
                <input
                  id="try-rogue"
                  className="input mono"
                  type="text"
                  spellCheck={false}
                  value={rogueInput}
                  onChange={(e) => setRogueInput(e.target.value)}
                />
              </div>
              <div className="field" style={{ gridColumn: "1 / -1" }}>
                <label className="field-label" htmlFor="try-reason">Proof-of-Intent Reason (hashed to bytes32)</label>
                <input
                  id="try-reason"
                  className="input"
                  type="text"
                  value={intentReason}
                  onChange={(e) => setIntentReason(e.target.value)}
                />
              </div>
            </div>

            <div className="row-wrap" role="group" aria-label="RPC execution mode">
              <button
                type="button"
                className={`btn btn-sm ${execMode === "preflight" ? "btn-primary" : ""}`}
                onClick={() => setExecMode("preflight")}
              >
                Read-Only Preflight (viewCheckVoucher)
              </button>
              <button
                type="button"
                className={`btn btn-sm ${execMode === "live" ? "btn-primary" : ""}`}
                onClick={() => setExecMode("live")}
              >
                Submit On-Chain Tx (trySimulateAndRecord)
              </button>
            </div>

            {execMode === "live" && (
              <label className="row-wrap text-sm" style={{ cursor: "pointer" }}>
                <input
                  type="checkbox"
                  checked={useAnvilRpc}
                  onChange={(e) => setUseAnvilRpc(e.target.checked)}
                />
                Use unlocked Anvil JSON-RPC account (uncheck to sign via browser wallet)
              </label>
            )}
          </div>

          <div className="panel stack-sm">
            <h2 style={{ fontSize: "1.125rem" }}>1-Click Attack &amp; Settlement Scenarios</h2>
            <p className="text-sm muted">
              Each button builds a voucher with dynamic expiry (<code className="mono">now + 7d</code>),
              signs it with RFC 6979 secp256k1 in browser, and verifies against{" "}
              <code className="mono">{config.vaultAddress || "unconfigured vault"}</code>.
            </p>
            <div className="stack-sm">
              {SCENARIOS.map((sc) => (
                <button
                  key={sc.id}
                  type="button"
                  className="scenario-btn"
                  disabled={running}
                  aria-pressed={activeId === sc.id}
                  onClick={() => runScenario(sc)}
                >
                  <span style={{ minWidth: 0 }}>
                    <strong style={{ display: "block", fontSize: "0.9375rem" }}>{sc.title}</strong>
                    <span className="text-sm muted">{sc.subtitle}</span>
                  </span>
                  <span
                    className={`badge ${
                      sc.tone === "ok"
                        ? "badge-ok"
                        : sc.tone === "warn"
                        ? "badge-warn"
                        : "badge-danger"
                    }`}
                  >
                    {sc.expectedCode}
                  </span>
                </button>
              ))}
            </div>
          </div>
        </div>

        <div className="panel stack-md" aria-live="polite">
          <div className="row-wrap" style={{ justifyContent: "space-between" }}>
            <h2 style={{ fontSize: "1.125rem" }}>Contract Output &amp; Signed Voucher</h2>
            {running && <span className="badge badge-neutral">Signing &amp; Calling RPC…</span>}
          </div>

          {errorMsg && (
            <div className="alert alert-danger text-sm" role="alert">
              <strong>Execution Error:</strong> {errorMsg}
            </div>
          )}

          {!result && !errorMsg && (
            <p className="text-sm muted">
              Select any scenario on the left to sign an EIP-712{" "}
              <code className="mono">SpendingVoucher</code> and inspect the contract response.
            </p>
          )}

          {result && (
            <div className="stack-md">
              <div className="panel-subtle stack-sm">
                <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                  <span className="text-sm muted">Contract Verdict</span>
                  <span
                    className={`badge ${
                      result.accepted === true
                        ? "badge-ok"
                        : result.accepted === false
                        ? "badge-danger"
                        : "badge-warn"
                    }`}
                  >
                    {result.accepted === true ? <IconCheck /> : <IconShieldAlert />}
                    {result.reasonCode}
                  </span>
                </div>
                <div className="row-wrap text-sm" style={{ justifyContent: "space-between" }}>
                  <span className="muted">Voucher Delta:</span>
                  <strong className="tabular">{result.deltaFormatted}</strong>
                </div>
                <div className="row-wrap text-sm" style={{ justifyContent: "space-between" }}>
                  <span className="muted">Chain ID / Mode:</span>
                  <span className="tabular">{result.chainIdUsed} / {result.mode}</span>
                </div>
                {result.reasonHash && (
                  <div className="row-wrap text-sm" style={{ justifyContent: "space-between" }}>
                    <span className="muted">Proof-of-Intent Hash:</span>
                    <code className="mono">{result.reasonHash.slice(0, 14)}…{result.reasonHash.slice(-8)}</code>
                  </div>
                )}
                {result.guardianApprovalUrl && (
                  <div className="stack-sm" style={{ borderTop: "1px solid var(--border)", paddingTop: "0.5rem" }}>
                    <div className="row-wrap" style={{ justifyContent: "space-between" }}>
                      <strong className="text-sm">Guardian Escalation (TapeSend / DeWEB)</strong>
                      <a className="btn btn-sm btn-primary" href={result.guardianApprovalUrl}>
                        1-Click Approve in Verify
                      </a>
                    </div>
                    {result.tapeSendDraft && (
                      <pre className="code-box">{result.tapeSendDraft}</pre>
                    )}
                  </div>
                )}
                {result.tapeOutEvalHex && (
                  <div className="row-wrap text-sm" style={{ justifyContent: "space-between" }}>
                    <span className="muted">TapeOut Processor.eval(0x03):</span>
                    <code className="mono">{result.tapeOutEvalHex}</code>
                  </div>
                )}
                {result.txHash && (
                  <div className="stack-sm" style={{ borderTop: "1px solid var(--border)", paddingTop: "0.5rem" }}>
                    <div className="text-sm">
                      <strong>Tx Hash:</strong> <code className="mono">{result.txHash}</code>
                    </div>
                    <div className="row-wrap text-sm">
                      <span>Status: <strong>{result.receiptStatus}</strong></span>
                      {result.receiptGas && <span className="tabular">Gas: {result.receiptGas}</span>}
                      {explorerTxUrl && (
                        <a href={explorerTxUrl} target="_blank" rel="noreferrer" className="row-wrap">
                          View on OKLink <IconExternal />
                        </a>
                      )}
                    </div>
                  </div>
                )}
                <p className="text-sm muted">{result.note}</p>
              </div>

              <div className="stack-sm">
                <h3 style={{ fontSize: "0.875rem" }}>Signed EIP-712 SpendingVoucher</h3>
                <pre className="code-box">{result.voucherJson}</pre>
              </div>

              <div className="stack-sm">
                <h3 style={{ fontSize: "0.875rem" }}>EIP-712 Digest</h3>
                <pre className="code-box">{result.digest}</pre>
              </div>

              <div className="stack-sm">
                <h3 style={{ fontSize: "0.875rem" }}>Raw ABI Calldata</h3>
                <pre className="code-box">{result.calldata}</pre>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
