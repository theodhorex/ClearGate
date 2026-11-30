import { useEffect, useRef, useState } from "react";
import { BrandMark, IconSliders } from "./components/Icons";
import {
  ANVIL_PRESET,
  ClearGateConfig,
  XLAYER_PRESET,
  XLAYER_TESTNET_PRESET,
  fetchChainId,
  loadConfig,
  saveConfig,
} from "./lib/chain";
import { Home } from "./pages/Home";
import { Try } from "./pages/Try";
import { Verify } from "./pages/Verify";

type RoutePath = "/" | "/try" | "/verify";

function parseHashRoute(): RoutePath {
  const raw = window.location.hash.replace(/^#/, "").split("?")[0] || "/";
  if (raw === "/try") return "/try";
  if (raw === "/verify") return "/verify";
  return "/";
}

export function App() {
  const [route, setRoute] = useState<RoutePath>(parseHashRoute);
  const [config, setConfig] = useState<ClearGateConfig>(loadConfig);
  const [draft, setDraft] = useState<ClearGateConfig>(config);
  const [rpcState, setRpcState] = useState<"checking" | "ok" | "err">("checking");
  const [rpcChainId, setRpcChainId] = useState<number | null>(null);
  const dialogRef = useRef<HTMLDialogElement | null>(null);

  useEffect(() => {
    const onHash = () => setRoute(parseHashRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);

  useEffect(() => {
    let cancelled = false;
    setRpcState("checking");
    fetchChainId(config.rpcUrl)
      .then((cid) => {
        if (cancelled) return;
        setRpcChainId(cid);
        setRpcState("ok");
      })
      .catch(() => {
        if (cancelled) return;
        setRpcChainId(null);
        setRpcState("err");
      });
    return () => {
      cancelled = true;
    };
  }, [config.rpcUrl]);

  function openConfigDialog() {
    setDraft(config);
    dialogRef.current?.showModal();
  }

  function applyPreset(kind: "xlayer" | "xlayer-testnet" | "anvil") {
    if (kind === "xlayer") {
      setDraft((d) => ({
        ...d,
        preset: "xlayer",
        rpcUrl: XLAYER_PRESET.rpcUrl,
        chainId: XLAYER_PRESET.chainId,
        vaultAddress: "",
        naiveAddress: "",
        processorAddress: XLAYER_PRESET.processorAddress,
        containerOpener: XLAYER_PRESET.containerOpener,
        circuitId: XLAYER_PRESET.circuitId,
      }));
    } else if (kind === "xlayer-testnet") {
      setDraft((d) => ({
        ...d,
        preset: "xlayer-testnet",
        rpcUrl: XLAYER_TESTNET_PRESET.rpcUrl,
        chainId: XLAYER_TESTNET_PRESET.chainId,
        vaultAddress: XLAYER_TESTNET_PRESET.vaultAddress,
        naiveAddress: XLAYER_TESTNET_PRESET.naiveAddress,
        processorAddress: XLAYER_TESTNET_PRESET.processorAddress,
        containerOpener: XLAYER_TESTNET_PRESET.containerOpener,
        circuitId: XLAYER_TESTNET_PRESET.circuitId,
        cardId: "1",
      }));
    } else {
      setDraft((d) => ({
        ...d,
        preset: "anvil",
        rpcUrl: ANVIL_PRESET.rpcUrl,
        chainId: ANVIL_PRESET.chainId,
        vaultAddress: "",
        naiveAddress: "",
        processorAddress: ANVIL_PRESET.processorAddress,
        containerOpener: ANVIL_PRESET.containerOpener,
        circuitId: ANVIL_PRESET.circuitId,
      }));
    }
  }

  function saveDraft(e: React.FormEvent) {
    e.preventDefault();
    saveConfig(draft);
    setConfig(draft);
    dialogRef.current?.close();
  }

  const netLabel =
    rpcState === "checking"
      ? "Connecting…"
      : rpcState === "ok"
      ? `${rpcChainId === 196 ? "X Layer" : rpcChainId === 1952 ? "X Layer Test" : rpcChainId === 31337 ? "Anvil" : "Chain"} ${rpcChainId}`
      : "RPC Unreachable";

  return (
    <>
      <a className="skip-link" href="#main">
        Skip to main content
      </a>

      <header className="site-header">
        <div className="header-inner">
          <a className="brand-link" href="#/">
            <BrandMark />
            <span translate="no">ClearGate</span>
          </a>

          <nav className="nav-links" aria-label="Primary">
            <a className="nav-link" href="#/" aria-current={route === "/" ? "page" : undefined}>
              Overview
            </a>
            <a className="nav-link" href="#/try" aria-current={route === "/try" ? "page" : undefined}>
              Attack Sandbox
            </a>
            <a className="nav-link" href="#/verify" aria-current={route === "/verify" ? "page" : undefined}>
              Guardian &amp; Verify
            </a>
          </nav>

          <div className="header-actions">
            <span className="net-pill" title={config.rpcUrl}>
              <span
                className={`net-dot ${
                  rpcState === "err" ? "err" : !config.vaultAddress ? "warn" : ""
                }`}
                aria-hidden="true"
              />
              <span className="tabular">{netLabel}</span>
            </span>

            <button
              type="button"
              className="btn btn-sm"
              onClick={openConfigDialog}
            >
              <IconSliders /> Network Config
            </button>
          </div>
        </div>
      </header>

      <main id="main">
        {route === "/" && <Home config={config} />}
        {route === "/try" && <Try config={config} />}
        {route === "/verify" && <Verify config={config} />}
      </main>

      <footer className="site-footer">
        <div className="container row-wrap" style={{ justifyContent: "space-between" }}>
          <span className="text-sm muted">
            ClearGate · X Layer (196) + TapeOut DeWEB · Zero External Assets
          </span>
          <span className="text-sm mono muted">
            Processor {(config.processorAddress || XLAYER_PRESET.processorAddress).slice(0, 10)}…
          </span>
        </div>
      </footer>

      <dialog
        ref={dialogRef}
        className="config-dialog"
        aria-labelledby="cfg-dialog-title"
      >
        <form onSubmit={saveDraft}>
          <div className="dialog-head">
            <h2 id="cfg-dialog-title" style={{ fontSize: "1.125rem" }}>
              RPC &amp; Contract Configuration
            </h2>
            <button
              type="button"
              className="btn btn-sm"
              aria-label="Close configuration dialog"
              onClick={() => dialogRef.current?.close()}
            >
              Close
            </button>
          </div>

          <div className="dialog-body">
            <div className="row-wrap" role="group" aria-label="Network presets">
              <button
                type="button"
                className={`btn btn-sm ${draft.preset === "xlayer" ? "btn-primary" : ""}`}
                onClick={() => applyPreset("xlayer")}
              >
                X Layer Mainnet (196)
              </button>
              <button
                type="button"
                className={`btn btn-sm ${draft.preset === "xlayer-testnet" ? "btn-primary" : ""}`}
                onClick={() => applyPreset("xlayer-testnet")}
              >
                X Layer Testnet (1952)
              </button>
              <button
                type="button"
                className={`btn btn-sm ${draft.preset === "anvil" ? "btn-primary" : ""}`}
                onClick={() => applyPreset("anvil")}
              >
                Local Anvil Fork (8545)
              </button>
            </div>

            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="cfg-rpc">JSON-RPC URL</label>
                <input
                  id="cfg-rpc"
                  className="input mono"
                  type="url"
                  required
                  value={draft.rpcUrl}
                  onChange={(e) => setDraft({ ...draft, preset: "custom", rpcUrl: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="cfg-chain">Fallback Chain ID</label>
                <input
                  id="cfg-chain"
                  className="input tabular"
                  type="number"
                  required
                  value={draft.chainId}
                  onChange={(e) => setDraft({ ...draft, chainId: Number(e.target.value) || 196 })}
                />
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="cfg-vault">ClearGateVault Address</label>
              <input
                id="cfg-vault"
                className="input mono"
                placeholder="0x… deployed ClearGateVault"
                spellCheck={false}
                value={draft.vaultAddress}
                onChange={(e) => setDraft({ ...draft, vaultAddress: e.target.value.trim() })}
              />
            </div>

            <div className="form-grid">
              <div className="field">
                <label className="field-label" htmlFor="cfg-card">Default Card ID</label>
                <input
                  id="cfg-card"
                  className="input tabular"
                  type="number"
                  min={1}
                  value={draft.cardId}
                  onChange={(e) => setDraft({ ...draft, cardId: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label" htmlFor="cfg-circuit">TapeOut Circuit ID</label>
                <input
                  id="cfg-circuit"
                  className="input tabular"
                  type="number"
                  min={1}
                  value={draft.circuitId}
                  onChange={(e) => setDraft({ ...draft, circuitId: e.target.value })}
                />
              </div>
            </div>

            <div className="field">
              <label className="field-label" htmlFor="cfg-proc">TapeOut Processor Address</label>
              <input
                id="cfg-proc"
                className="input mono"
                spellCheck={false}
                value={draft.processorAddress}
                onChange={(e) => setDraft({ ...draft, processorAddress: e.target.value.trim() })}
              />
            </div>
          </div>

          <div className="dialog-foot">
            <button
              type="button"
              className="btn"
              onClick={() => dialogRef.current?.close()}
            >
              Cancel
            </button>
            <button type="submit" className="btn btn-primary">
              Save Configuration
            </button>
          </div>
        </form>
      </dialog>
    </>
  );
}
