import { useState } from "react";
import { Eye, EyeOff, Globe2 } from "lucide-react";
import { api, err, type ApiKeyStatus } from "./types";

export function WebCredentials({
  status,
  refresh,
}: {
  status: ApiKeyStatus;
  refresh: () => Promise<void>;
}) {
  const [value, setValue] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [busy, setBusy] = useState(false);
  const [issue, setIssue] = useState("");
  const [info, setInfo] = useState("");

  async function save(apiKey: string) {
    setBusy(true);
    setIssue("");
    setInfo("");
    try {
      await api("/config/web-search-key", "PUT", { apiKey });
      setValue("");
      await refresh();
      setInfo(apiKey.trim() ? "Chiave Tavily salvata correttamente." : "Chiave Tavily rimossa.");
    } catch (e) {
      setIssue(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function testSearch() {
    setBusy(true);
    setIssue("");
    setInfo("");
    try {
      const r = await api<{ ok: boolean; detail: string }>(
        "/config/web-search-key/test",
        "POST",
        { apiKey: value },
      );
      setInfo(r.detail);
    } catch (e) {
      setIssue(err(e));
    } finally {
      setBusy(false);
    }
  }

  const provider = status.provider || (status.configured ? "tavily" : "none");
  const statusLabel =
    provider === "tavily"
      ? `Attiva · Tavily · ${status.masked}`
      : provider === "gemini"
        ? "Attiva · Google Search (Gemini)"
        : "Configura Gemini o Tavily";

  return (
    <section className="hero-key-box">
      <div className="key-head">
        <strong><Globe2 size={16} /> Ricerca web (Google Search / Tavily)</strong>
        <span className={"status-dot " + (status.configured ? "on" : "")}>
          {statusLabel}
        </span>
      </div>
      <p>
        Con Gemini configurato la ricerca web funziona già tramite <strong>Google Search nativo</strong> senza
        account aggiuntivi. In alternativa puoi inserire una chiave <strong>Tavily</strong> opzionale (inizia
        con <code>tvly-</code>) per usare il motore Tavily al posto di Google Search.
      </p>
      <div className="key-row">
        <div className="key-input-wrap">
          <input
            type={showKey ? "text" : "password"}
            aria-label="Chiave API Tavily"
            autoComplete="off"
            placeholder="Chiave Tavily opzionale (tvly-...)"
            value={value}
            onChange={(e) => setValue(e.target.value)}
          />
          <button
            type="button"
            className="icon-btn"
            aria-label={showKey ? "Nascondi chiave Tavily" : "Mostra chiave Tavily"}
            onClick={() => setShowKey(!showKey)}
          >
            {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
          </button>
        </div>
        <button type="button" className="primary" disabled={!value.trim() || busy} onClick={() => void save(value)}>
          Salva chiave Tavily
        </button>
        <button
          type="button"
          className="outline"
          disabled={busy || (!value.trim() && !status.configured)}
          onClick={() => void testSearch()}
        >
          Testa ricerca web
        </button>
        {status.tavilyConfigured && status.source === "app" && (
          <button type="button" className="outline danger-outline" disabled={busy} onClick={() => void save("")}>
            Rimuovi chiave Tavily
          </button>
        )}
      </div>
      {info && <p className="info-msg" role="status">{info}</p>}
      {issue && <p role="alert">{issue}</p>}
    </section>
  );
}
