import { useMemo, useState } from "react";
import { IconCheck, IconShieldAlert } from "../components/Icons";
import { ClearGateConfig } from "../lib/chain";

interface HomeProps {
  config: ClearGateConfig;
}

const FEE_BPS = 20; // 0.20% verified in ClearGateVault.sol

export function Home({ config }: HomeProps) {
  const [txCount, setTxCount] = useState(40);
  const [unitAmount, setUnitAmount] = useState(0.05);

  const calc = useMemo(() => {
    // Deterministic gas formula baseline (explicitly marked as model estimate, not live oracle):
    // Individual ERC-20 transfer / naive payment tx: ~65,000 gas each
    // ClearGate settleBatch: ~48,000 base + ~16,500 per voucher verification + ~9,500 aggregated merchant payout
    const naiveGas = txCount * 65_000;
    const batchGas = 48_000 + txCount * 16_500 + 9_500;
    const gasSavedPct = Math.max(0, Math.round(((naiveGas - batchGas) / naiveGas) * 100));
    const grossUsdt = txCount * unitAmount;
    const protocolFeeUsdt = (grossUsdt * FEE_BPS) / 10_000;
    const netMerchantUsdt = grossUsdt - protocolFeeUsdt;
    return { naiveGas, batchGas, gasSavedPct, grossUsdt, protocolFeeUsdt, netMerchantUsdt };
  }, [txCount, unitAmount]);

  return (
    <>
      <section className="section-hero">
        <div className="container hero-grid">
          <div className="stack-md">
            <div className="row-wrap">
              <span className="badge badge-ok">X Layer (196) + TapeOut</span>
              <span className="badge badge-neutral">Self-Contained DeWEB Build</span>
            </div>
            <h1 className="hero-title">
              Mandate-Locked Corporate Cards for AI Agents
            </h1>
            <p className="hero-lead">
              ClearGate separates treasury custody from an AI agent’s hot signing key.
              Even under full prompt injection, the agent only signs off-chain EIP-712
              vouchers bounded by on-chain merchant allowlists, rolling 24-hour caps,
              guardian intent approvals, and a TapeOut circuit kill-switch.
            </p>
            <div className="row-wrap" style={{ marginTop: "0.5rem" }}>
              <a className="btn btn-primary" href="#/try">
                Run Live Attack Sandbox
              </a>
              <a className="btn" href="#/verify">
                Inspect Card &amp; Verify Tx
              </a>
            </div>
          </div>

          <aside className="panel stack-sm" aria-label="Verified protocol invariants">
            <h2 className="section-title" style={{ fontSize: "1.0625rem" }}>
              Enforced Contract Parameters
            </h2>
            <p className="text-sm muted">
              Directly backed by <code className="mono">ClearGateVault.sol</code> &amp;{" "}
              <code className="mono">shared/protocol.ts</code>.
            </p>
            <dl className="stack-sm" style={{ margin: "0.5rem 0 0" }}>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", borderBottom: "1px solid var(--border)", paddingBottom: "0.45rem" }}>
                <dt className="text-sm muted">Deterministic Refusal Codes</dt>
                <dd className="tabular" style={{ margin: 0, fontWeight: 700 }}>7 codes</dd>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", borderBottom: "1px solid var(--border)", paddingBottom: "0.45rem" }}>
                <dt className="text-sm muted">Batch Settlement Fee</dt>
                <dd className="tabular" style={{ margin: 0, fontWeight: 700 }}>0.20% (20 bps)</dd>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", borderBottom: "1px solid var(--border)", paddingBottom: "0.45rem" }}>
                <dt className="text-sm muted">Max Allowlist / Card</dt>
                <dd className="tabular" style={{ margin: 0, fontWeight: 700 }}>16 merchants</dd>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem", borderBottom: "1px solid var(--border)", paddingBottom: "0.45rem" }}>
                <dt className="text-sm muted">TapeOut Kill-Switch</dt>
                <dd style={{ margin: 0, fontWeight: 700 }}>ERC-6551 LATCH</dd>
              </div>
              <div style={{ display: "flex", justifyContent: "space-between", gap: "1rem" }}>
                <dt className="text-sm muted">Active Vault Target</dt>
                <dd className="mono" style={{ margin: 0 }}>
                  {config.vaultAddress ? `${config.vaultAddress.slice(0, 8)}…${config.vaultAddress.slice(-6)}` : "Configure in header"}
                </dd>
              </div>
            </dl>
          </aside>
        </div>
      </section>

      <section className="section-band band-dark" aria-labelledby="flow-heading">
        <div className="container">
          <h2 id="flow-heading" className="section-title" style={{ color: "#FFFFFF" }}>
            Three-Stage Custody &amp; Settlement Flow
          </h2>
          <p className="text-sm" style={{ color: "#CBD5E1", maxWidth: "62ch" }}>
            The agent key never touches <code className="mono">IERC20.transfer</code> directly.
            Only verified cumulative vouchers settle against deposited vault collateral.
          </p>

          <div className="step-strip">
            <div className="step-block">
              <div className="step-num">01 / DEPOSIT COLLATERAL</div>
              <h3 style={{ fontSize: "1.0625rem", marginBottom: "0.4rem" }}>
                Owner Locks USDT0 Mandate
              </h3>
              <p className="text-sm" style={{ color: "#CBD5E1" }}>
                Owner creates a mandate card via <code className="mono">createCard()</code>,
                binds a TapeOut <code className="mono">ERC-6551</code> circuit container,
                sets per-payment, daily, and total caps, and deposits <code className="mono">USDT0</code>.
              </p>
            </div>
            <div className="step-block">
              <div className="step-num">02 / OFF-CHAIN VOUCHERS</div>
              <h3 style={{ fontSize: "1.0625rem", marginBottom: "0.4rem" }}>
                Agent Signs EIP-712 Delta
              </h3>
              <p className="text-sm" style={{ color: "#CBD5E1" }}>
                For each HTTP 402 request, the agent signs a monotonic{" "}
                <code className="mono">SpendingVoucher</code>. Merchants preflight it free via{" "}
                <code className="mono">viewCheckVoucher()</code> before serving responses.
              </p>
            </div>
            <div className="step-block">
              <div className="step-num">03 / ATOMIC BATCH + LATCH</div>
              <h3 style={{ fontSize: "1.0625rem", marginBottom: "0.4rem" }}>
                settleBatch() &amp; Circuit Gate
              </h3>
              <p className="text-sm" style={{ color: "#CBD5E1" }}>
                Settlers submit N vouchers in one <code className="mono">settleBatch()</code> call,
                paying 1 net transfer per merchant minus 0.20% fee. Triggering the TapeOut{" "}
                <code className="mono">LATCH</code> freezes the card fail-closed.
              </p>
            </div>
          </div>
        </div>
      </section>

      <section className="section-band" aria-labelledby="calc-heading">
        <div className="container two-col">
          <div className="stack-md">
            <div>
              <h2 id="calc-heading" className="section-title">
                Batch Settlement &amp; Fee Calculator
              </h2>
              <p className="text-sm muted">
                Compare individual on-chain micropayments against one aggregated{" "}
                <code className="mono">settleBatch()</code> settlement on X Layer.
              </p>
            </div>

            <div className="panel stack-md" data-sample="true">
              <div className="field">
                <label className="field-label" htmlFor="calc-tx-count">
                  Micropayments in Batch: <strong className="tabular">{txCount}</strong>
                </label>
                <input
                  id="calc-tx-count"
                  type="range"
                  min={5}
                  max={100}
                  step={1}
                  value={txCount}
                  onChange={(e) => setTxCount(Number(e.target.value))}
                  style={{ width: "100%", minHeight: "44px" }}
                />
                <div className="row-wrap">
                  {[5, 25, 50, 100].map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      className={`btn btn-sm ${txCount === preset ? "btn-primary" : ""}`}
                      onClick={() => setTxCount(preset)}
                    >
                      {preset} tx
                    </button>
                  ))}
                </div>
              </div>

              <div className="field">
                <label className="field-label" htmlFor="calc-unit-usdt">
                  Average Micropayment Size (USDT0)
                </label>
                <input
                  id="calc-unit-usdt"
                  className="input tabular"
                  type="number"
                  min={0.01}
                  max={50}
                  step={0.01}
                  value={unitAmount}
                  onChange={(e) => {
                    const v = Number(e.target.value);
                    if (Number.isFinite(v) && v >= 0) setUnitAmount(v);
                  }}
                />
              </div>

              <p className="text-sm muted">
                Note: Deterministic formula estimate (65,000 gas per naive tx vs. 48,000 base +
                16,500 per voucher + 9,500 merchant transfer). Not a live RPC gas quote.
              </p>
            </div>
          </div>

          <div className="panel stack-md" data-sample="true">
            <div className="row-wrap" style={{ justifyContent: "space-between" }}>
              <h3 style={{ fontSize: "1.0625rem" }}>Estimated Batch Economics</h3>
              <span className="badge badge-ok tabular">~{calc.gasSavedPct}% Gas Reduction</span>
            </div>

            <div className="table-wrap">
              <table>
                <thead>
                  <tr>
                    <th>Metric</th>
                    <th>Naive (N txs)</th>
                    <th>ClearGate (1 tx)</th>
                  </tr>
                </thead>
                <tbody>
                  <tr>
                    <td>On-chain transactions</td>
                    <td className="tabular">{txCount}</td>
                    <td className="tabular">1</td>
                  </tr>
                  <tr>
                    <td>Estimated EVM gas units</td>
                    <td className="tabular">{calc.naiveGas.toLocaleString("en-US")}</td>
                    <td className="tabular">{calc.batchGas.toLocaleString("en-US")}</td>
                  </tr>
                  <tr>
                    <td>Gross voucher volume</td>
                    <td className="tabular">{calc.grossUsdt.toFixed(4)} USDT0</td>
                    <td className="tabular">{calc.grossUsdt.toFixed(4)} USDT0</td>
                  </tr>
                  <tr>
                    <td>Protocol fee (0.20%)</td>
                    <td className="tabular">0.0000 USDT0</td>
                    <td className="tabular">{calc.protocolFeeUsdt.toFixed(4)} USDT0</td>
                  </tr>
                  <tr>
                    <td>Net merchant payout</td>
                    <td className="tabular">{calc.grossUsdt.toFixed(4)} USDT0</td>
                    <td className="tabular">{calc.netMerchantUsdt.toFixed(4)} USDT0</td>
                  </tr>
                </tbody>
              </table>
            </div>
          </div>
        </div>
      </section>

      <section className="section-band band-subtle" aria-labelledby="limits-heading">
        <div className="container stack-md">
          <div>
            <h2 id="limits-heading" className="section-title">
              Honest Scope &amp; Security Boundaries
            </h2>
            <p className="text-sm muted">
              ClearGate enforces deterministic on-chain guardrails, not semantic intent judgment.
            </p>
          </div>

          <div className="two-col">
            <div className="panel stack-sm">
              <div className="row-wrap">
                <span className="badge badge-ok">
                  <IconCheck /> Enforced On-Chain
                </span>
              </div>
              <ul style={{ margin: 0, paddingLeft: "1.25rem", display: "grid", gap: "0.5rem" }} className="text-sm">
                <li>Zero token custody on the agent key: only EIP-712 <code className="mono">SpendingVoucher</code> signatures.</li>
                <li>Hard blocks on unapproved recipients (<code className="mono">RECIPIENT_NOT_ALLOWED</code>).</li>
                <li>Per-payment, rolling 24-hour, and total budget ceilings (<code className="mono">LIMIT_EXCEEDED</code>).</li>
                <li>Single-use guardian intent hashes above <code className="mono">approvalThreshold</code>.</li>
                <li>Fail-closed freeze via <code className="mono">toggleFreeze</code> or TapeOut <code className="mono">LATCH</code> circuit.</li>
              </ul>
            </div>

            <div className="panel stack-sm">
              <div className="row-wrap">
                <span className="badge badge-warn">
                  <IconShieldAlert /> Explicit Protocol Limits
                </span>
              </div>
              <ul style={{ margin: 0, paddingLeft: "1.25rem", display: "grid", gap: "0.5rem" }} className="text-sm">
                <li>
                  <strong>In-policy spend is allowed:</strong> ClearGate cannot stop a compromised agent from
                  buying unwanted items from an <em>already allowlisted</em> merchant inside its active caps.
                </li>
                <li>
                  <strong>Owner post-grace recovery:</strong> After <code className="mono">revokeCard()</code> and{" "}
                  <code className="mono">gracePeriod</code> elapse, the owner retains <code className="mono">withdrawRemaining()</code>;
                  settled vouchers before grace end remain protected.
                </li>
                <li>
                  <strong>Off-chain merchant trust:</strong> HTTP 402 merchants must call{" "}
                  <code className="mono">viewCheckVoucher()</code> before fulfilling unbatched responses.
                </li>
              </ul>
            </div>
          </div>
        </div>
      </section>
    </>
  );
}
