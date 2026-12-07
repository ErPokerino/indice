import { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronRight,
  Eye,
  EyeOff,
  FileCheck2,
  FileText,
  Folder,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  HardDrive,
  KeyRound,
  Monitor,
  Pencil,
  Plus,
  RefreshCw,
  RotateCcw,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  Upload,
} from "lucide-react";
import {
  api,
  err,
  isFolderIndexing,
  type Config,
  type Folder as FolderItem,
  type Session,
  type Studio,
  type Template,
} from "./types";
import { ConfirmModal, Modal, Picker, ProgressTrack } from "./ui";
import { WebCredentials } from "./WebSearch";
import { THEMES, type ThemePreference } from "./Theme";

const TOOL_DESC: Record<string, string> = {
  retrieval:
    "Consente all'orchestratore di esplorare progressivamente le cartelle dell'area Retrieval (catalogo, indice, ricerca testo full-text FTS5 e lettura pagine mirate).",
  web:
    "Consente all'orchestratore di cercare automaticamente sul web (con Google Search tramite Gemini o Tavily) e aggiungere le fonti trovate nel contesto.",
};

const CATEGORIES = [
  "Corrispondenza",
  "Contrattualistica",
  "Contenzioso",
  "Pareri",
  "Compliance",
  "Generale",
];

export type SettingsTab = "Assistente" | "Strumenti" | "Integrazioni";

function sameConfig(a: Config, b: Config) {
  return (
    a.prompt === b.prompt &&
    a.model === b.model &&
    a.level === b.level &&
    a.tools.length === b.tools.length &&
    a.tools.every((tool) => b.tools.includes(tool))
  );
}

export function Settings({
  studio,
  theme,
  onThemeChange,
  initialTab = "Assistente",
  done,
  close,
}: {
  studio: Studio;
  theme: ThemePreference;
  onThemeChange: (value: string) => void;
  initialTab?: SettingsTab;
  done: () => Promise<void>;
  close: () => void;
}) {
  const [v, set] = useState<Config>(studio.settings),
    [tab, setTab] = useState<SettingsTab>(initialTab),
    [error, setError] = useState(""),
    [info, setInfo] = useState(""),
    [busy, setBusy] = useState(false);

  useEffect(() => {
    setTab(initialTab);
  }, [initialTab]);

  // Keep the form in sync with the server, but never discard unsaved edits.
  const synced = useRef(studio.settings);
  useEffect(() => {
    const previous = synced.current;
    synced.current = studio.settings;
    if (studio.settings !== previous) {
      set((current) => (sameConfig(current, previous) ? studio.settings : current));
    }
  }, [studio.settings]);

  const [apiKeyInput, setApiKeyInput] = useState(""),
    [showKey, setShowKey] = useState(false),
    [keyBusy, setKeyBusy] = useState(false);

  const patch = (x: Partial<Config>) => set((p) => ({ ...p, ...x }));
  const saved = studio.settings;
  const changed = !sameConfig(v, saved);

  async function save() {
    setBusy(true);
    setError("");
    try {
      await api("/config", "PUT", v);
      await done();
      close();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveKey(valueToSave: string) {
    setKeyBusy(true);
    setError("");
    setInfo("");
    try {
      await api("/config/api-key", "PUT", { apiKey: valueToSave });
      setApiKeyInput("");
      await done();
      setInfo(
        valueToSave.trim()
          ? "Chiave API salvata nella configurazione locale dell'app."
          : "Chiave API salvata in app rimossa.",
      );
    } catch (e) {
      setError(err(e));
    } finally {
      setKeyBusy(false);
    }
  }

  async function testKey() {
    setKeyBusy(true);
    setError("");
    setInfo("");
    try {
      const r = await api<{ ok: boolean; detail: string }>(
        "/config/api-key/test",
        "POST",
        { apiKey: apiKeyInput },
      );
      setInfo(r.detail);
    } catch (e) {
      setError(err(e));
    } finally {
      setKeyBusy(false);
    }
  }

  const sourceLabel =
    studio.apiKey?.source === "app"
      ? "Salvata in app"
      : studio.apiKey?.source === "env"
        ? "Variabile d'ambiente"
        : studio.apiKey?.source === "dotenv"
          ? "File .env"
          : "Non configurata (modalità locale)";

  return (
    <Modal title="Configurazione" description="Aspetto, connessione a Gemini e strumenti della chat." wide onClose={() => { if (!busy && !keyBusy) close(); }}>
      <div className="tabs" role="group" aria-label="Sezioni di configurazione">
        {(["Assistente", "Strumenti", "Integrazioni"] as SettingsTab[]).map((t) => (
          <button
            type="button"
            key={t}
            className={tab === t ? "on" : ""}
            aria-pressed={tab === t}
            onClick={() => setTab(t)}
          >
            {t}
          </button>
        ))}
      </div>
      {tab === "Assistente" && (
        <>
          <section className="theme-setting" aria-labelledby="appearance-heading">
            <div>
              <h3 id="appearance-heading"><Monitor size={16} /> Aspetto</h3>
              <p>La preferenza vale per questo browser.</p>
            </div>
            <Picker label="Tema dell’interfaccia" options={THEMES} value={theme} onChange={onThemeChange} />
          </section>
          <div className="hero-key-box">
            <div className="key-head">
              <strong>
                <KeyRound size={16} />
                Chiave API Gemini
              </strong>
              <span className={"status-dot " + (studio.online ? "on" : "")}>
                {sourceLabel}
                {studio.apiKey?.masked ? ` · ${studio.apiKey.masked}` : ""}
              </span>
            </div>
            <p>
              La chiave viene salvata nel database locale. Senza chiave, Indice
              risponde con estratti dei documenti della pratica.
            </p>
            <div className="key-row">
              <div className="key-input-wrap">
                <input
                  type={showKey ? "text" : "password"}
                  aria-label="Chiave API Gemini"
                  placeholder="Incolla la chiave"
                  value={apiKeyInput}
                  onChange={(e) => setApiKeyInput(e.target.value)}
                />
                <button
                  type="button"
                  className="icon-btn"
                  aria-label={showKey ? "Nascondi chiave" : "Mostra chiave"}
                  onClick={() => setShowKey(!showKey)}
                >
                  {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
                </button>
              </div>
              <button
                type="button"
                className="primary"
                disabled={keyBusy || !apiKeyInput.trim()}
                onClick={() => void saveKey(apiKeyInput)}
              >
                Salva chiave
              </button>
              <button
                type="button"
                className="outline"
                disabled={keyBusy || (!apiKeyInput.trim() && !studio.online)}
                onClick={() => void testKey()}
              >
                Testa connessione
              </button>
              {studio.apiKey?.source === "app" && (
                <button
                  type="button"
                  className="outline danger-outline"
                  disabled={keyBusy}
                  onClick={() => void saveKey("")}
                >
                  Rimuovi chiave
                </button>
              )}
            </div>
            {info && <p className="info-msg" role="status">{info}</p>}
          </div>

          <label>
            Prompt di sistema <span className="quiet">v{v.version}</span>
            <textarea
              rows={5}
              maxLength={40000}
              value={v.prompt}
              onChange={(e) => patch({ prompt: e.target.value })}
            />
          </label>
          <div className="pair">
            <div>
              <span className="field-label">Modello per nuove chat</span>
              <Picker
                label="Modello predefinito"
                options={studio.models}
                value={v.model}
                onChange={(model) => patch({ model })}
              />
            </div>
            <div>
              <span className="field-label">Livello di pensiero</span>
              <Picker
                label="Livello predefinito"
                options={studio.levels}
                value={v.level}
                onChange={(level) => patch({ level })}
              />
            </div>
          </div>
        </>
      )}
      {tab === "Strumenti" && (
        <>
          <p className="muted">
            Scegli gli strumenti disponibili per lo studio. Nella singola chat puoi sospenderli e riattivarli.
          </p>
          {Object.entries(studio.tools).map(([k, l]) => (
            <div className="tool-row" key={k}>
              <label className="check-row">
                <span>{l}</span>
                <input
                  type="checkbox"
                  className="switch"
                  checked={v.tools.includes(k)}
                  onChange={(e) =>
                    patch({
                      tools: e.target.checked
                        ? [...v.tools, k]
                        : v.tools.filter((t) => t !== k),
                    })
                  }
                />
              </label>
              {TOOL_DESC[k] && <p className="tool-desc">{TOOL_DESC[k]}</p>}
              {k === "web" && v.tools.includes("web") && !studio.webSearch.configured && (
                <p className="tool-hint">
                  Ricerca web non pronta: configura Gemini o una chiave Tavily.{" "}
                  <button type="button" className="text-btn" onClick={() => setTab("Integrazioni")}>
                    Configura integrazione web
                  </button>
                </p>
              )}
            </div>
          ))}
        </>
      )}
      {tab === "Integrazioni" && (
        <WebCredentials status={studio.webSearch} refresh={done} />
      )}
      {error && <p role="alert">{error}</p>}
      {(tab === "Assistente" || tab === "Strumenti") && (
        <footer className="actions">
          <button
            type="button"
            className="primary"
            disabled={busy || !changed || !v.prompt.trim()}
            onClick={() => void save()}
          >
            Salva configurazione
          </button>
        </footer>
      )}
    </Modal>
  );
}

const emptyTemplate: Template = {
  id: 0,
  version: 0,
  name: "",
  purpose: "",
  sections: "",
  fields: "",
  instructions: "",
  category: "Generale",
  tone: "",
  audience: "",
  jurisdiction: "",
  output_format: "",
  clause_rules: "",
  custom_attrs: [],
  examples: [],
};

type AnalyzedTemplateResponse = {
  template: Template;
  mode: "gemini" | "local";
  sourceName: string;
  canAttachAsExample: boolean;
};

type PendingTemplateFile = {
  key: string;
  file: File;
  notes: string;
  fromAi?: boolean;
};

export function DocumentModels({
  studio,
  useTemplate,
  refresh,
  close,
}: {
  studio: Studio;
  useTemplate?: (t: Template) => void;
  refresh: () => Promise<void>;
  close: () => void;
}) {
  const [editing, set] = useState<Template | null>(null),
    [categoryFilter, setCategoryFilter] = useState("Tutti"),
    [searchQ, setSearchQ] = useState(""),
    [error, setError] = useState(""),
    [importInfo, setImportInfo] = useState(""),
    [busy, setBusy] = useState(false),
    [analyzing, setAnalyzing] = useState(false),
    [confirmDelete, setConfirmDelete] = useState<Template | null>(null),
    [exFileNotes, setExFileNotes] = useState(""),
    [showAttachFile, setShowAttachFile] = useState(false),
    [pendingFiles, setPendingFiles] = useState<PendingTemplateFile[]>([]);
  const toolbarImportRef = useRef<HTMLInputElement>(null);
  const formImportRef = useRef<HTMLInputElement>(null);

  const availableCategories = useMemo(
    () =>
      Array.from(
        new Set([
          ...CATEGORIES,
          ...studio.templates.map((t) => t.category || "Generale").filter(Boolean),
        ]),
      ),
    [studio.templates],
  );

  const visibleTemplates = useMemo(() => {
    const q = searchQ.trim().toLowerCase();
    return studio.templates.filter((t) => {
      if (categoryFilter !== "Tutti" && (t.category || "Generale") !== categoryFilter)
        return false;
      if (!q) return true;
      return (
        t.name.toLowerCase().includes(q) ||
        t.purpose.toLowerCase().includes(q) ||
        (t.category || "").toLowerCase().includes(q)
      );
    });
  }, [studio.templates, categoryFilter, searchQ]);

  function resetEditorState() {
    set(null);
    setError("");
    setImportInfo("");
    setShowAttachFile(false);
    setExFileNotes("");
    setPendingFiles([]);
  }

  async function persistEditing(): Promise<Template | null> {
    if (!editing) return null;
    const payload = {
      ...editing,
      custom_attrs: (editing.custom_attrs || []).filter((a) => a.key.trim()),
    };
    const saved = await api<Template>(
      editing.id ? "/templates/" + editing.id : "/templates",
      editing.id ? "PUT" : "POST",
      payload,
    );
    await refresh();
    return saved;
  }

  async function save() {
    if (!editing) return;
    setBusy(true);
    setError("");
    let currentTemplate: Template | null = null;
    let remaining = [...pendingFiles];
    let uploaded = 0;
    try {
      currentTemplate = await persistEditing();
      if (currentTemplate?.id && remaining.length > 0) {
        for (const item of remaining) {
          const fd = new FormData();
          fd.set("file", item.file);
          fd.set("notes", item.notes);
          currentTemplate = await api<Template>(
            `/templates/${currentTemplate.id}/examples/file`,
            "POST",
            fd,
          );
          uploaded += 1;
        }
        remaining = [];
        await refresh();
      }
      resetEditorState();
    } catch (e) {
      if (currentTemplate?.id) {
        set((prev) =>
          prev
            ? {
                ...prev,
                id: currentTemplate!.id,
                version: currentTemplate!.version,
                examples: currentTemplate!.examples,
              }
            : currentTemplate,
        );
        if (uploaded > 0) {
          setPendingFiles(remaining.slice(uploaded));
        }
        await refresh().catch(() => undefined);
      }
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function analyzeFromFile(file: File) {
    setAnalyzing(true);
    setError("");
    setImportInfo("");
    try {
      const fd = new FormData();
      fd.set("file", file);
      const r = await api<AnalyzedTemplateResponse>(
        "/templates/analyze-document",
        "POST",
        fd,
      );
      set((prev) => ({
        ...emptyTemplate,
        ...r.template,
        id: prev?.id || 0,
        version: prev?.version || 0,
        examples: prev?.examples || [],
      }));
      setShowAttachFile(false);
      if (r.canAttachAsExample) {
        setPendingFiles((prev) => [
          ...prev.filter((item) => !item.fromAi),
          {
            key: crypto.randomUUID(),
            file,
            notes: "Documento di origine del modello",
            fromAi: true,
          },
        ]);
      } else {
        setPendingFiles((prev) => prev.filter((item) => !item.fromAi));
      }
      setImportInfo(
        r.mode === "gemini"
          ? `Campi precompilati da «${r.sourceName}»` +
              (r.canAttachAsExample
                ? " — file aggiunto in cima tra i File allegati (puoi rimuoverlo prima di salvare)."
                : ". Verifica o modifica i campi e poi salva.")
          : `Campi preliminari estratti localmente da «${r.sourceName}»` +
              (r.canAttachAsExample
                ? " — file aggiunto in cima tra i File allegati (puoi rimuoverlo prima di salvare)."
                : ". Completa i dettagli e clicca Salva modello."),
      );
    } catch (e) {
      setError(err(e));
    } finally {
      setAnalyzing(false);
      if (toolbarImportRef.current) toolbarImportRef.current.value = "";
      if (formImportRef.current) formImportRef.current.value = "";
    }
  }

  function addPendingFile(file: File) {
    setError("");
    setPendingFiles((prev) => [
      ...prev,
      {
        key: crypto.randomUUID(),
        file,
        notes: exFileNotes.trim(),
      },
    ]);
    setExFileNotes("");
    setShowAttachFile(false);
  }

  async function removeExample(eid: number) {
    if (!editing?.id) return;
    setBusy(true);
    setError("");
    try {
      const updated = await api<Template>(
        `/templates/${editing.id}/examples/${eid}`,
        "DELETE",
      );
      set((prev) =>
        prev ? { ...prev, examples: updated.examples } : updated,
      );
      await refresh();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function removeTemplate(t: Template) {
    setBusy(true);
    setError("");
    try {
      await api(`/templates/${t.id}`, "DELETE");
      await refresh();
      setConfirmDelete(null);
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Modal
        title={
          editing
            ? editing.id
              ? "Modifica modello di documento"
              : "Nuovo modello di documento"
            : "Modelli di documenti"
        }
        description={editing ? undefined : "Scegli un modello per la chat, importane uno da documento o aggiorna quelli dello studio."}
        wide
        onClose={() => { if (!busy && !analyzing) close(); }}
      >
        {editing ? (
          <form
            onSubmit={(e) => {
              e.preventDefault();
              void save();
            }}
          >
            <div className="model-files-panel">
              <div className="subsection-head">
                <span className="field-label">File del modello (opzionale)</span>
              </div>
              <div className="model-file-actions-grid">
                <div className="model-action-card ai">
                  <div className="model-action-head">
                    <span className="model-import-icon" aria-hidden="true">
                      <Sparkles size={15} />
                    </span>
                    <strong>1. Compila i campi con l&apos;AI</strong>
                  </div>
                  <p>
                    {editing.id
                      ? "Carica un documento: l'AI rigenera i campi qui sotto (rivedibili) e allega il file."
                      : "Carica un documento esistente: l'AI riempie automaticamente i campi qui sotto (sezioni, dati richiesti, istruzioni) e allega il file."}
                  </p>
                  <button
                    type="button"
                    className="outline"
                    disabled={busy || analyzing}
                    onClick={() => formImportRef.current?.click()}
                  >
                    <Sparkles size={14} />
                    {analyzing ? "Analisi in corso…" : "Genera struttura da file…"}
                  </button>
                  <input
                    ref={formImportRef}
                    type="file"
                    hidden
                    aria-label="Genera struttura del modello da file con AI"
                    accept=".pdf,.docx,.eml,.xlsx,.csv,.txt,.md,.png,.jpg,.jpeg"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void analyzeFromFile(f);
                    }}
                  />
                </div>

                <div className="model-action-card">
                  <div className="model-action-head">
                    <span className="model-import-icon" aria-hidden="true">
                      <Upload size={15} />
                    </span>
                    <strong>2. Allega solo il file di base</strong>
                  </div>
                  <p>
                    Non modifica i campi qui sotto. Usalo per aggiungere un fac-simile di stile o il modulo PDF originale compilabile in chat.
                  </p>
                  <button
                    type="button"
                    className="outline"
                    aria-expanded={showAttachFile}
                    disabled={busy || analyzing}
                    onClick={() => setShowAttachFile(!showAttachFile)}
                  >
                    <Upload size={14} />
                    Allega fac-simile o PDF…
                  </button>
                </div>
              </div>

              {showAttachFile && (
                <div className="subtle-box example-box">
                  <label>
                    Nota su cosa trarre spunto (opzionale)
                    <input
                      placeholder="Es. Usa l'intestazione formale e la clausola risolutiva"
                      value={exFileNotes}
                      onChange={(e) => setExFileNotes(e.target.value)}
                    />
                  </label>
                  <label className="file-drop compact-drop">
                    <Upload size={18} />
                    <span>Seleziona un fac-simile o un modulo PDF (PDF, DOCX, EML, TXT, MD, CSV, XLSX)</span>
                    <input
                      type="file"
                      accept=".pdf,.docx,.eml,.txt,.md,.csv,.xlsx"
                      disabled={busy}
                      onChange={(e) => {
                        const f = e.target.files?.[0];
                        if (f) addPendingFile(f);
                        e.target.value = "";
                      }}
                    />
                  </label>
                </div>
              )}

              {importInfo && <p className="info-msg" role="status">{importInfo}</p>}

              <div className="model-files-list">
                <div className="model-files-list-head">
                  <span>
                    File allegati ({(editing.examples?.length || 0) + pendingFiles.length})
                  </span>
                </div>
                {(editing.examples || []).map((ex) => (
                  <div className="example-item" key={ex.id}>
                    <div>
                      <div className="example-title-row">
                        <strong>{ex.name}</strong>
                        {ex.mime === "application/pdf" && (
                          <span className="status-pill risk-low">
                            PDF compilabile
                          </span>
                        )}
                      </div>
                      {ex.notes && <small>{ex.notes}</small>}
                      <p>{ex.preview}{ex.length > 280 ? "…" : ""}</p>
                    </div>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={"Rimuovi esempio " + ex.name}
                      disabled={busy}
                      onClick={() => void removeExample(ex.id)}
                    >
                      <Trash2 size={14} />
                    </button>
                  </div>
                ))}

                {pendingFiles.map((pf) => {
                  const isPdf = pf.file.name.toLowerCase().endsWith(".pdf");
                  return (
                    <div className="example-item example-item-pending" key={pf.key}>
                      <div>
                        <div className="example-title-row">
                          <strong>{pf.file.name}</strong>
                          <span className="example-badges">
                            {isPdf && (
                              <span className="status-pill risk-low">
                                PDF compilabile
                              </span>
                            )}
                            <span className="pending-file-tag">
                              Salvato con il modello
                            </span>
                          </span>
                        </div>
                        {pf.notes && <small>{pf.notes}</small>}
                        <p>Verrà allegato al modello quando clicchi Salva modello.</p>
                      </div>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={"Rimuovi file in coda " + pf.file.name}
                        disabled={busy}
                        onClick={() =>
                          setPendingFiles((prev) =>
                            prev.filter((item) => item.key !== pf.key),
                          )
                        }
                      >
                        <Trash2 size={14} />
                      </button>
                    </div>
                  );
                })}

                {!(editing.examples?.length || 0) && !pendingFiles.length && !showAttachFile && (
                  <p className="muted compact">Nessun file allegato.</p>
                )}
              </div>
            </div>

            <div className="model-section-title">Identità del modello</div>
            <div className="pair">
              <label>
                Nome
                <input
                  required
                  maxLength={160}
                  value={editing.name}
                  onChange={(e) => set({ ...editing, name: e.target.value })}
                />
              </label>
              <label>
                Categoria
                <input
                  list="legal-doc-categories"
                  value={editing.category || ""}
                  onChange={(e) => set({ ...editing, category: e.target.value })}
                />
                <datalist id="legal-doc-categories">
                  {CATEGORIES.map((c) => (
                    <option key={c} value={c} />
                  ))}
                </datalist>
              </label>
            </div>

            <label>
              Finalità
              <textarea
                rows={2}
                value={editing.purpose}
                onChange={(e) => set({ ...editing, purpose: e.target.value })}
              />
            </label>

            <div className="pair">
              <label>
                Tono e registro
                <input
                  placeholder="Opzionale"
                  value={editing.tone || ""}
                  onChange={(e) => set({ ...editing, tone: e.target.value })}
                />
              </label>
              <label>
                Destinatario tipico
                <input
                  placeholder="Opzionale"
                  value={editing.audience || ""}
                  onChange={(e) => set({ ...editing, audience: e.target.value })}
                />
              </label>
            </div>

            <div className="pair">
              <label>
                Giurisdizione / Riferimento normativo
                <input
                  placeholder="Opzionale"
                  value={editing.jurisdiction || ""}
                  onChange={(e) => set({ ...editing, jurisdiction: e.target.value })}
                />
              </label>
              <label>
                Formato di resa
                <input
                  placeholder="Opzionale"
                  value={editing.output_format || ""}
                  onChange={(e) => set({ ...editing, output_format: e.target.value })}
                />
              </label>
            </div>

            <div className="model-section-title">Struttura e istruzioni per la chat</div>
            <label>
              Sezioni, una per riga
              <textarea
                rows={3}
                value={editing.sections}
                onChange={(e) => set({ ...editing, sections: e.target.value })}
              />
            </label>
            <label>
              Campi richiesti, uno per riga
              <textarea
                rows={3}
                value={editing.fields}
                onChange={(e) => set({ ...editing, fields: e.target.value })}
              />
            </label>
            <label>
              Regole clausole e checklist, una per riga
              <textarea
                rows={2}
                value={editing.clause_rules || ""}
                onChange={(e) => set({ ...editing, clause_rules: e.target.value })}
              />
            </label>
            <label>
              Istruzioni di redazione
              <textarea
                rows={3}
                value={editing.instructions}
                onChange={(e) => set({ ...editing, instructions: e.target.value })}
              />
            </label>

            <div className="model-subsection">
              <div className="subsection-head">
                <span className="field-label">Caratteristiche personalizzate</span>
                <button
                  type="button"
                  className="mini-btn"
                  onClick={() =>
                    set({
                      ...editing,
                      custom_attrs: [
                        ...(editing.custom_attrs || []),
                        { key: "", value: "" },
                      ],
                    })
                  }
                >
                  <Plus size={13} />
                  Aggiungi caratteristica
                </button>
              </div>
              {(editing.custom_attrs || []).map((attr, idx) => (
                <div className="attr-row" key={idx}>
                  <input
                    aria-label="Nome caratteristica"
                    placeholder="Es. Lunghezza massima"
                    maxLength={120}
                    value={attr.key}
                    onChange={(e) => {
                      const next = [...(editing.custom_attrs || [])];
                      next[idx] = { ...next[idx], key: e.target.value };
                      set({ ...editing, custom_attrs: next });
                    }}
                  />
                  <input
                    aria-label="Valore caratteristica"
                    placeholder="Es. 2 pagine con tabella finale"
                    maxLength={500}
                    value={attr.value}
                    onChange={(e) => {
                      const next = [...(editing.custom_attrs || [])];
                      next[idx] = { ...next[idx], value: e.target.value };
                      set({ ...editing, custom_attrs: next });
                    }}
                  />
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Rimuovi caratteristica"
                    onClick={() => {
                      const next = (editing.custom_attrs || []).filter(
                        (_, i) => i !== idx,
                      );
                      set({ ...editing, custom_attrs: next });
                    }}
                  >
                    <Trash2 size={14} />
                  </button>
                </div>
              ))}
            </div>

            <footer className="actions">
              <button
                type="button"
                className="outline"
                disabled={busy || analyzing}
                onClick={resetEditorState}
              >
                Indietro
              </button>
              <button className="primary" disabled={busy || analyzing || !editing.name.trim()}>
                Salva modello
              </button>
            </footer>
          </form>
        ) : (
          <>
            <div className="models-toolbar">
              <button
                type="button"
                className="outline"
                disabled={analyzing}
                title="Crea un modello vuoto da compilare manualmente"
                onClick={() => {
                  setError("");
                  setImportInfo("");
                  setPendingFiles([]);
                  setExFileNotes("");
                  setShowAttachFile(false);
                  set({ ...emptyTemplate });
                }}
              >
                <Plus size={16} />
                Nuovo modello
              </button>
              <button
                type="button"
                className="outline"
                disabled={analyzing}
                title="Carica un documento esistente per generare automaticamente la struttura del modello con l'AI"
                onClick={() => toolbarImportRef.current?.click()}
              >
                <Sparkles size={15} />
                {analyzing ? "Analisi in corso…" : "Crea da documento"}
              </button>
              <input
                ref={toolbarImportRef}
                type="file"
                hidden
                aria-label="Crea modello da documento"
                accept=".pdf,.docx,.eml,.xlsx,.csv,.txt,.md,.png,.jpg,.jpeg"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) void analyzeFromFile(f);
                }}
              />
              <input
                aria-label="Filtra modelli"
                className="model-search"
                placeholder="Cerca modello…"
                value={searchQ}
                onChange={(e) => setSearchQ(e.target.value)}
              />
            </div>
            <div className="category-pills" role="group" aria-label="Categoria del modello">
              {["Tutti", ...availableCategories].map((cat) => (
                <button
                  type="button"
                  key={cat}
                  className={categoryFilter === cat ? "on" : ""}
                  aria-pressed={categoryFilter === cat}
                  onClick={() => setCategoryFilter(cat)}
                >
                  {cat}
                </button>
              ))}
            </div>
            <div className="template-grid">
              {visibleTemplates.map((t) => (
                <section className="template-card" key={t.id}>
                  <div className="list-heading">
                    <FileCheck2 size={17} />
                    <strong>{t.name}</strong>
                    <span className="cat-badge">{t.category || "Generale"}</span>
                    <small>v{t.version}</small>
                  </div>
                  <p>{t.purpose}</p>
                  <div className="model-meta-row">
                    {t.tone && <span>{t.tone}</span>}
                    {t.audience && <span>{t.audience}</span>}
                    {(t.examples?.length || 0) > 0 && (
                      <span className="ex-count-tag">
                        {t.examples!.length}{" "}
                        {t.examples!.length === 1
                          ? "esempio allegato"
                          : "esempi allegati"}
                      </span>
                    )}
                    {t.examples?.some((e) => e.mime === "application/pdf") && (
                      <span className="status-pill risk-low">
                        PDF compilabile
                      </span>
                    )}
                  </div>
                  <div className="actions">
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={"Elimina modello " + t.name}
                      onClick={() => setConfirmDelete(t)}
                    >
                      <Trash2 size={15} />
                    </button>
                    <button
                      type="button"
                      className="outline"
                      onClick={() => {
                        setError("");
                        setImportInfo("");
                        setPendingFiles([]);
                        setExFileNotes("");
                        setShowAttachFile(false);
                        set({ ...t });
                      }}
                    >
                      Modifica
                    </button>
                    {useTemplate && (
                      <button
                        type="button"
                        className="primary"
                        onClick={() => useTemplate(t)}
                      >
                        Usa in chat <ArrowUpRight size={15} />
                      </button>
                    )}
                  </div>
                </section>
              ))}
            </div>
            {!visibleTemplates.length && (
              <p className="muted">Nessun modello corrisponde al filtro.</p>
            )}
          </>
        )}
        {error && <p role="alert">{error}</p>}
      </Modal>
      {confirmDelete && (
        <ConfirmModal
          title="Elimina modello di documento"
          message={`Vuoi eliminare il modello "${confirmDelete.name}" e i suoi eventuali esempi allegati?`}
          busy={busy}
          onConfirm={() => void removeTemplate(confirmDelete)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </>
  );
}

type BrowseFile = {
  name: string;
  ext: string;
  size: number;
  supported: boolean;
};

type BrowseResult = {
  current: string;
  parent: string;
  shortcuts: { label: string; path: string }[];
  entries: { name: string; path: string; files: number }[];
  files: BrowseFile[];
  entriesCount?: number;
  filesCount?: number;
  entriesTruncated?: boolean;
  filesTruncated?: boolean;
  query?: string;
  totalFilesCount: number;
  supportedFilesCount: number;
};

/** Avvisa quando l'elenco mostrato e' solo una parte del contenuto della cartella. */
function BrowseNotice({ data }: { data: BrowseResult }) {
  const parts: string[] = [];
  if (data.entriesTruncated) {
    parts.push(`${data.entries.length} cartelle su ${data.entriesCount ?? data.entries.length}`);
  }
  if (data.filesTruncated) {
    parts.push(`${data.files.length} file su ${data.filesCount ?? data.files.length}`);
  }
  if (!parts.length) return null;
  return (
    <p className="muted compact browse-notice" role="status">
      Elenco parziale: mostrati {parts.join(" e ")}. Filtra per nome o apri una sottocartella.
    </p>
  );
}

type FolderSync = {
  limited: boolean;
  fileCount: number;
  totalFiles?: number;
};

function formatFileSize(bytes: number) {
  if (!bytes) return "0 B";
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

function normalizePath(value: string) {
  return value.trim().replace(/[\\/]+$/, "").toLowerCase();
}

function isSameFolderRoot(current: string, root: string) {
  return normalizePath(current) === normalizePath(root);
}

const BROWSE_START_KEY = "indice.browseStart";

/** Ultima cartella visitata: il browser riparte da dove si era arrivati. */
function lastBrowseStart() {
  try {
    return localStorage.getItem(BROWSE_START_KEY) || "";
  } catch {
    return "";
  }
}

function rememberBrowseStart(value: string) {
  try {
    if (value) localStorage.setItem(BROWSE_START_KEY, value);
  } catch {
    /* Storage non disponibile: la preferenza vale solo per questa sessione. */
  }
}

/** Avanzamento dell'indicizzazione di una singola cartella. */
export function FolderIndexProgress({
  folder,
  compact = false,
}: {
  folder: FolderItem;
  compact?: boolean;
}) {
  if (!isFolderIndexing(folder)) return null;
  const progress = folder.indexProgress;
  const ratio =
    progress && progress.total > 0 ? Math.min(1, progress.done / progress.total) : null;
  const label = `Indicizzazione di ${folder.label}`;
  return (
    <div className={"index-progress" + (compact ? " compact" : "")}>
      <ProgressTrack ratio={ratio} label={label} />
      <small>
        {ratio === null
          ? "Lettura dei file in corso…"
          : `${progress!.done} di ${progress!.total} file · ${Math.round(ratio * 100)}%`}
      </small>
    </div>
  );
}

export function FoldersPanel({
  session,
  initialInspectFolderId = null,
  onReload,
  close,
}: {
  session: Session;
  initialInspectFolderId?: number | null;
  onReload: () => Promise<void>;
  close: () => void;
}) {
  const [folders, setFolders] = useState<FolderItem[]>(session.folders || []),
    [path, setPath] = useState(""),
    [label, setLabel] = useState(""),
    [folderNote, setFolderNote] = useState(""),
    [editingFolderNoteId, setEditingFolderNoteId] = useState<number | null>(null),
    [editingFolderNoteDraft, setEditingFolderNoteDraft] = useState(""),
    [editingFolderLabelId, setEditingFolderLabelId] = useState<number | null>(null),
    [editingFolderLabelDraft, setEditingFolderLabelDraft] = useState(""),
    [recursive, setRecursive] = useState(true),
    [browsing, setBrowsing] = useState(false),
    [browseData, setBrowseData] = useState<BrowseResult | null>(null),
    [browseFilter, setBrowseFilter] = useState(""),
    [inspectFolderId, setInspectFolderId] = useState<number | null>(initialInspectFolderId),
    [inspectData, setInspectData] = useState<BrowseResult | null>(null),
    [inspectLoading, setInspectLoading] = useState(false),
    [inspectError, setInspectError] = useState(""),
    [busy, setBusy] = useState(false),
    [confirmUnlink, setConfirmUnlink] = useState<FolderItem | null>(null),
    [statusMsg, setStatusMsg] = useState(""),
    [error, setError] = useState("");
  const browseSerial = useRef(0);
  const inspectSerial = useRef(0);
  const browserRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    setFolders(session.folders || []);
  }, [session.folders]);

  async function openFolderInspect(f: FolderItem, targetPath?: string) {
    if (!f.exists) return;
    const token = ++inspectSerial.current;
    setInspectFolderId(f.id);
    setInspectLoading(true);
    setInspectError("");
    try {
      const r = await api<BrowseResult>(
        "/fs/browse?path=" + encodeURIComponent(targetPath ?? f.path),
      );
      if (inspectSerial.current === token) setInspectData(r);
    } catch (e) {
      if (inspectSerial.current === token) setInspectError(err(e));
    } finally {
      if (inspectSerial.current === token) setInspectLoading(false);
    }
  }

  useEffect(() => {
    if (!initialInspectFolderId) return;
    const found = (session.folders || []).find((f) => f.id === initialInspectFolderId && f.exists);
    if (found) {
      void openFolderInspect(found);
    }
  }, [initialInspectFolderId]);

  async function loadBrowse(targetPath = "", filter = "", quiet = false) {
    const token = ++browseSerial.current;
    if (!quiet) setBusy(true);
    setError("");
    try {
      const r = await api<BrowseResult>(
        "/fs/browse?path=" +
          encodeURIComponent(targetPath) +
          (filter.trim() ? "&q=" + encodeURIComponent(filter.trim()) : ""),
      );
      if (browseSerial.current !== token) return;
      setBrowseData(r);
      setBrowsing(true);
      rememberBrowseStart(r.current);
    } catch (e) {
      if (browseSerial.current !== token) return;
      if (targetPath.trim()) {
        try {
          const fallback = await api<BrowseResult>("/fs/browse?path=");
          if (browseSerial.current !== token) return;
          setBrowseData(fallback);
          setBrowsing(true);
          setStatusMsg("Percorso iniziale non trovato: aperto l'elenco principale.");
          return;
        } catch (fallbackErr) {
          if (browseSerial.current === token) setError(err(fallbackErr));
          return;
        }
      }
      setError(err(e));
    } finally {
      if (!quiet && browseSerial.current === token) setBusy(false);
    }
  }

  function navigateBrowse(targetPath: string) {
    setBrowseFilter("");
    void loadBrowse(targetPath, "");
  }

  /**
   * Apre subito l'elenco del computer: parte dal percorso scritto, altrimenti
   * dall'ultima cartella visitata e in mancanza di tutto dalla cartella utente,
   * così il primo clic mostra già cartelle vere e non solo le lettere dei dischi.
   */
  async function openBrowser() {
    setBrowseFilter("");
    await loadBrowse(path.trim() || lastBrowseStart() || "~", "");
    requestAnimationFrame(() =>
      browserRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
    );
  }

  function closeBrowser() {
    browseSerial.current += 1;
    setBrowsing(false);
    setBrowseFilter("");
  }

  // Prima cartella da collegare: il browser e' gia' aperto, senza un clic in piu'.
  useEffect(() => {
    if (initialInspectFolderId || (session.folders || []).length) return;
    void openBrowser();
  }, []);

  /** Percorsi gia' collegati a questa pratica: non vanno proposti due volte. */
  const linkedPaths = useMemo(
    () => new Set(folders.map((f) => normalizePath(f.path))),
    [folders],
  );

  const pathAlreadyLinked = Boolean(path.trim()) && linkedPaths.has(normalizePath(path));

  function chooseFolderPath(target: string, detectedFiles?: number) {
    setPath(target);
    closeBrowser();
    setStatusMsg(
      `Cartella scelta: ${target}` +
        (detectedFiles
          ? ` · ${detectedFiles} ${detectedFiles === 1 ? "file indicizzabile" : "file indicizzabili"} al primo livello`
          : ""),
    );
  }

  // Il filtro viaggia sul server: raggiunge anche le voci oltre il limite dell'elenco.
  useEffect(() => {
    if (!browsing || !browseData) return;
    if (browseFilter.trim() === (browseData.query ?? "")) return;
    const timer = setTimeout(() => {
      void loadBrowse(browseData.current, browseFilter, true);
    }, 280);
    return () => clearTimeout(timer);
  }, [browseFilter, browsing, browseData]);

  async function addFolder() {
    if (!path.trim()) return;
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      const r = await api<{
        folder: FolderItem;
        sync: FolderSync;
      }>(`/matters/${session.matter}/folders`, "POST", {
        path: path.trim(),
        label: label.trim(),
        note: folderNote.trim(),
        recursive,
        enabled: true,
      });
      setPath("");
      setLabel("");
      setFolderNote("");
      closeBrowser();
      setStatusMsg(
        `«${r.folder.label}» aggiunta all'area Retrieval (${r.sync.fileCount} file rilevati).`,
      );
      await onReload();
      // L'indicizzazione e' partita in background: la finestra si chiude e il
      // lavoro resta visibile nella barra di avanzamento dell'intestazione.
      close();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveFolderNote(f: FolderItem) {
    setBusy(true);
    setError("");
    try {
      await api(`/matters/${session.matter}/folders/${f.id}`, "PUT", {
        note: editingFolderNoteDraft,
      });
      setEditingFolderNoteId(null);
      await onReload();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function saveFolderLabel(f: FolderItem) {
    const cleaned = editingFolderLabelDraft.trim();
    if (!cleaned) return;
    setBusy(true);
    setError("");
    try {
      await api(`/matters/${session.matter}/folders/${f.id}`, "PUT", {
        label: cleaned,
      });
      setEditingFolderLabelId(null);
      await onReload();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleRecursive(f: FolderItem) {
    setBusy(true);
    setError("");
    try {
      await api(`/matters/${session.matter}/folders/${f.id}`, "PUT", {
        recursive: !f.recursive,
      });
      await onReload();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function toggleEnabled(f: FolderItem) {
    setBusy(true);
    setError("");
    try {
      await api(`/matters/${session.matter}/folders/${f.id}`, "PUT", {
        enabled: !f.enabled,
      });
      await onReload();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function syncNow(f: FolderItem) {
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      const r = await api<{
        folder: FolderItem;
        sync: FolderSync;
      }>(`/matters/${session.matter}/folders/${f.id}/sync`, "POST");
      setStatusMsg(
        `«${r.folder.label}» aggiornata: ${r.sync.fileCount} file rilevati.` +
          (r.sync.limited ? " Limite di scansione raggiunto." : ""),
      );
      await onReload();
      // Come per l'aggiunta: la reindicizzazione prosegue in background.
      close();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function removeFolder(f: FolderItem) {
    setBusy(true);
    setError("");
    setStatusMsg("");
    try {
      await api(`/matters/${session.matter}/folders/${f.id}`, "DELETE");
      setConfirmUnlink(null);
      if (inspectFolderId === f.id) {
        setInspectFolderId(null);
        setInspectData(null);
        setInspectError("");
      }
      setStatusMsg(`Cartella "${f.label}" rimossa dall'area Retrieval.`);
      await onReload();
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
    <Modal title="Area Retrieval" description="Collega le cartelle locali del computer a questa pratica." wide onClose={() => { if (!busy) close(); }}>
      <p className="muted">
        Le cartelle collegate vengono indicizzate in background (ricerca testuale locale FTS5 e indice dei capitoli) senza copiare i file, per essere consultate dall&apos;agente Retrieval. Clicca su un percorso collegato per vedere subito il suo contenuto.
      </p>

      <div className="folder-list">
        {folders.map((f) => {
          const isInspecting = inspectFolderId === f.id;
          const inspectEntries = inspectData?.entries ?? [];
          const inspectFiles = inspectData?.files ?? [];
          return (
          <section className="folder-card" key={f.id}>
            <div className="folder-card-top">
              <div className="folder-title">
                <FolderSearch size={17} />
                <div>
                  {editingFolderLabelId === f.id ? (
                    <div className="folder-label-edit">
                      <input
                        aria-label={"Nome cartella " + f.label}
                        maxLength={160}
                        value={editingFolderLabelDraft}
                        disabled={busy}
                        onChange={(e) => setEditingFolderLabelDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Enter") {
                            e.preventDefault();
                            void saveFolderLabel(f);
                          } else if (e.key === "Escape") {
                            e.stopPropagation();
                            setEditingFolderLabelId(null);
                          }
                        }}
                      />
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={busy}
                        onClick={() => setEditingFolderLabelId(null)}
                      >
                        Annulla
                      </button>
                      <button
                        type="button"
                        className="mini-btn primary-mini"
                        disabled={busy || !editingFolderLabelDraft.trim()}
                        onClick={() => void saveFolderLabel(f)}
                      >
                        Salva
                      </button>
                    </div>
                  ) : (
                    <div className="folder-label-row">
                      <strong>{f.label}</strong>
                      <button
                        type="button"
                        className="icon-btn"
                        aria-label={"Rinomina cartella " + f.label}
                        title="Rinomina cartella"
                        disabled={busy}
                        onClick={() => {
                          setEditingFolderLabelId(f.id);
                          setEditingFolderLabelDraft(f.label);
                        }}
                      >
                        <Pencil size={12} />
                      </button>
                    </div>
                  )}
                  <button
                    type="button"
                    className="folder-path folder-path-btn mono-path"
                    disabled={busy || !f.exists}
                    aria-expanded={isInspecting}
                    title={f.exists ? "Clicca per aprire il percorso e vedere i file" : "Cartella non trovata"}
                    onClick={() => {
                      if (isInspecting) {
                        setInspectFolderId(null);
                        setInspectData(null);
                        setInspectError("");
                      } else {
                        void openFolderInspect(f);
                      }
                    }}
                  >
                    <FolderOpen size={12} />
                    <span>{f.path}</span>
                  </button>
                </div>
              </div>
              <span
                className={
                  "status-pill " +
                  (!f.exists || f.indexStatus === "error"
                    ? "risk-high"
                    : !f.enabled || f.indexStatus === "indexing" || f.indexStatus === "idle" || f.indexStatus === "partial"
                      ? "risk-mid"
                      : "risk-low")
                }
              >
                {!f.exists
                  ? "Non trovata"
                  : !f.enabled
                    ? "In pausa"
                    : f.indexStatus === "ready"
                      ? "Pronta"
                      : f.indexStatus === "partial" ? "Parziale"
                      : f.indexStatus === "error"
                        ? "Errore indice"
                        : "Indicizzazione…"}
              </span>
            </div>
            <div className="folder-meta">
              <span>{f.indexStatus === "partial" ? `${f.indexedFiles} di ${f.fileCount} file indicizzati` : `${f.fileCount} file rilevati`}</span>
              {f.indexStatus === "ready" && (f.indexedPages ?? 0) > 0 && (
                <span>{f.indexedPages} pagine indicizzate</span>
              )}
              <span>{f.recursive ? "Incluse sottocartelle" : "Solo primo livello"}</span>
              {f.lastSync && (
                <span>
                  Verifica: {new Date(f.lastSync).toLocaleString("it-IT")}
                </span>
              )}
            </div>
            <FolderIndexProgress folder={f} />
            {f.indexError && <p className="index-errors">{f.indexError}</p>}
            {editingFolderNoteId === f.id ? (
              <div className="source-note-editor">
                <textarea
                  rows={2}
                  maxLength={1000}
                  aria-label={"Descrizione per cartella " + f.label}
                  placeholder="Descrivi cosa contiene questa cartella per aiutare l'assistente a capire quando consultarla…"
                  value={editingFolderNoteDraft}
                  disabled={busy}
                  onChange={(e) => setEditingFolderNoteDraft(e.target.value)}
                />
                <div className="source-note-actions">
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={busy}
                    onClick={() => setEditingFolderNoteId(null)}
                  >
                    Annulla
                  </button>
                  <button
                    type="button"
                    className="mini-btn primary-mini"
                    disabled={busy}
                    onClick={() => void saveFolderNote(f)}
                  >
                    Salva
                  </button>
                </div>
              </div>
            ) : (
              f.note && (
                <button
                  type="button"
                  className="source-note-preview"
                  disabled={busy}
                  title="Clicca per modificare la nota"
                  onClick={() => {
                    setEditingFolderNoteId(f.id);
                    setEditingFolderNoteDraft(f.note || "");
                  }}
                >
                  <StickyNote size={12} />
                  <span>{f.note}</span>
                </button>
              )
            )}
            <div className="folder-actions">
              <div className="folder-switches">
                <label className="inline-check">
                  <input
                    type="checkbox"
                    className="switch"
                    checked={f.enabled}
                    disabled={busy}
                    onChange={() => void toggleEnabled(f)}
                  />
                  Attiva in Retrieval
                </label>
                <label className="inline-check">
                  <input
                    type="checkbox"
                    className="switch"
                    checked={f.recursive}
                    disabled={busy}
                    onChange={() => void toggleRecursive(f)}
                  />
                  Sottocartelle
                </label>
              </div>
              <div className="inline-actions">
                <button
                  type="button"
                  className="mini-btn"
                  aria-expanded={editingFolderNoteId === f.id}
                  disabled={busy}
                  onClick={() => {
                    if (editingFolderNoteId === f.id) {
                      setEditingFolderNoteId(null);
                    } else {
                      setEditingFolderNoteId(f.id);
                      setEditingFolderNoteDraft(f.note || "");
                    }
                  }}
                >
                  <StickyNote size={13} />
                  Nota
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  aria-expanded={isInspecting}
                  disabled={busy || !f.exists}
                  onClick={() => {
                    if (isInspecting) {
                      setInspectFolderId(null);
                      setInspectData(null);
                      setInspectError("");
                    } else {
                      void openFolderInspect(f);
                    }
                  }}
                >
                  <FolderOpen size={13} />
                  {isInspecting ? "Chiudi vista" : "Apri"}
                </button>
                <button
                  type="button"
                  className="mini-btn"
                  disabled={busy}
                  onClick={() => void syncNow(f)}
                >
                  <RefreshCw size={13} />
                  {f.indexStatus === "partial" ? "Riprova indicizzazione" : "Aggiorna"}
                </button>
                <button
                  type="button"
                  className="mini-btn danger-outline"
                  disabled={busy}
                  onClick={() => setConfirmUnlink(f)}
                >
                  <Trash2 size={13} />
                  Scollega
                </button>
              </div>
            </div>
            {isInspecting && (
              <div className="folder-inspector-box" aria-label={`Contenuto di ${f.label}`}>
                <div className="folder-inspector-head">
                  <div>
                    <strong className="mono-path">{inspectData?.current || f.path}</strong>
                    {inspectData && !inspectLoading && (
                      <small className="folder-inspector-summary">
                        {inspectData.supportedFilesCount ?? inspectFiles.filter((x) => x.supported).length} supportati su {inspectData.totalFilesCount ?? inspectFiles.length} file
                        {inspectEntries.length > 0 ? ` · ${inspectEntries.length} sottocartelle` : ""}
                      </small>
                    )}
                  </div>
                  <div className="inline-actions">
                    {inspectData?.parent && !isSameFolderRoot(inspectData.current, f.path) && (
                      <button
                        type="button"
                        className="mini-btn"
                        disabled={inspectLoading}
                        onClick={() => void openFolderInspect(f, inspectData.parent)}
                      >
                        Su
                      </button>
                    )}
                    <button
                      type="button"
                      className="mini-btn"
                      onClick={() => {
                        setInspectFolderId(null);
                        setInspectData(null);
                        setInspectError("");
                      }}
                    >
                      Chiudi
                    </button>
                  </div>
                </div>
                {inspectLoading && <p className="muted compact">Apertura cartella…</p>}
                {inspectError && <p role="alert">{inspectError}</p>}
                {!inspectLoading && !inspectError && inspectData && (
                  <BrowseNotice data={inspectData} />
                )}
                {!inspectLoading && !inspectError && inspectData && (
                  <div className="folder-inspector-list">
                    {inspectEntries.map((entry) => (
                      <button
                        type="button"
                        key={entry.path}
                        className="browser-entry"
                        onClick={() => void openFolderInspect(f, entry.path)}
                      >
                        <Folder size={14} />
                        <span>{entry.name}</span>
                        {entry.files > 0 && <small>{entry.files} file</small>}
                      </button>
                    ))}
                    {inspectFiles.map((fileItem) => (
                      <div
                        key={fileItem.name}
                        className={"browser-file " + (fileItem.supported ? "" : "unsupported")}
                        title={fileItem.supported ? fileItem.name : `${fileItem.name} (formato non indicizzabile)`}
                      >
                        <FileText size={14} />
                        <span>{fileItem.name}</span>
                        <small className="browser-file-meta">
                          {(fileItem.ext.replace(/^\./, "").toUpperCase() || "FILE") + " · " + formatFileSize(fileItem.size)}
                        </small>
                      </div>
                    ))}
                    {!inspectEntries.length && !inspectFiles.length && (
                      <p className="muted compact">Cartella vuota.</p>
                    )}
                  </div>
                )}
              </div>
            )}
          </section>
          );
        })}
        {!folders.length && (
          <div className="subtle-box">
            <strong>Nessuna cartella nell&apos;area Retrieval</strong>
            <p>
              Scegli una cartella dall&apos;elenco del computer qui sotto, oppure incolla il percorso.
            </p>
          </div>
        )}
      </div>

      {statusMsg && <p className="info-msg" role="status">{statusMsg}</p>}
      {error && <p role="alert">{error}</p>}

      <form
        className="create-form folder-form"
        onSubmit={(e) => {
          e.preventDefault();
          void addFolder();
        }}
      >
        <h3>Collega cartella locale</h3>
        <div className="folder-path-row">
          <input
            aria-label="Percorso cartella"
            placeholder="Es. C:\Users\Nome\Documenti\Pratica_Orione"
            maxLength={1000}
            value={path}
            onChange={(e) => setPath(e.target.value)}
            required
          />
          <button
            type="button"
            className="outline"
            aria-expanded={browsing}
            aria-controls="retrieval-browser"
            disabled={busy}
            title="Apri l'elenco delle cartelle del computer"
            onClick={() => void openBrowser()}
          >
            <FolderOpen size={15} />
            Sfoglia computer
          </button>
        </div>

        {browsing && browseData && (() => {
          const browseEntries = browseData.entries ?? [];
          const browseFiles = browseData.files ?? [];
          const indexableFiles = browseData.supportedFilesCount ?? browseFiles.filter((x) => x.supported).length;
          const totalFiles = browseData.totalFilesCount ?? browseFiles.length;
          const alreadyLinked = Boolean(browseData.current) && linkedPaths.has(normalizePath(browseData.current));
          return (
            <div className="browser-box" id="retrieval-browser" ref={browserRef} aria-busy={busy}>
              <div className="browser-head">
                <strong className="mono-path">{browseData.current || "Risorse del computer"}</strong>
                <div className="inline-actions">
                  {browseData.current && (
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={busy}
                      onClick={() => navigateBrowse(browseData.parent || "")}
                    >
                      Su
                    </button>
                  )}
                  {browseData.current && (
                    <button
                      type="button"
                      className="mini-btn primary-mini"
                      disabled={busy || alreadyLinked}
                      title={
                        alreadyLinked
                          ? "Cartella già collegata a questa pratica"
                          : `${indexableFiles} file indicizzabili su ${totalFiles} al primo livello`
                      }
                      onClick={() => chooseFolderPath(browseData.current, indexableFiles)}
                    >
                      <Check size={13} />
                      {alreadyLinked
                        ? "Già collegata"
                        : `Scegli questa cartella (${indexableFiles} ${
                            indexableFiles === 1 ? "file indicizzabile" : "file indicizzabili"
                          })`}
                    </button>
                  )}
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={busy}
                    onClick={closeBrowser}
                  >
                    Chiudi elenco
                  </button>
                </div>
              </div>
              <div className="browser-shortcuts">
                <button
                  type="button"
                  className="mini-btn"
                  disabled={busy}
                  onClick={() => navigateBrowse("")}
                >
                  <HardDrive size={12} />
                  Dischi
                </button>
                {(browseData.shortcuts ?? []).map((sc) => (
                  <button
                    type="button"
                    key={sc.path}
                    className="mini-btn"
                    disabled={busy}
                    onClick={() => navigateBrowse(sc.path)}
                  >
                    {sc.label}
                  </button>
                ))}
              </div>
              {browseData.current && (
                <div className="browser-filter">
                  <Search size={13} />
                  <input
                    aria-label="Filtra cartelle e file per nome"
                    placeholder="Filtra per nome…"
                    value={browseFilter}
                    onChange={(e) => setBrowseFilter(e.target.value)}
                  />
                  {browseFilter && (
                    <button
                      type="button"
                      className="text-btn"
                      onClick={() => setBrowseFilter("")}
                    >
                      Azzera
                    </button>
                  )}
                </div>
              )}
              <BrowseNotice data={browseData} />
              <div className="browser-entries">
                {browseEntries.map((entry) => {
                  const entryLinked = linkedPaths.has(normalizePath(entry.path));
                  return (
                    <div className="browser-entry-row" key={entry.path}>
                      <button
                        type="button"
                        className="browser-entry"
                        disabled={busy}
                        title={"Apri " + entry.path}
                        onClick={() => navigateBrowse(entry.path)}
                      >
                        <Folder size={14} />
                        <span>{entry.name}</span>
                        {entry.files > 0 && <small>{entry.files} file</small>}
                      </button>
                      {browseData.current && (
                        entryLinked ? (
                          <span className="browser-entry-linked">Collegata</span>
                        ) : (
                          <button
                            type="button"
                            className="mini-btn browser-entry-pick"
                            disabled={busy}
                            title={"Scegli " + entry.path + " senza aprirla"}
                            onClick={() => chooseFolderPath(entry.path)}
                          >
                            <Check size={12} />
                            Scegli
                          </button>
                        )
                      )}
                    </div>
                  );
                })}
                {browseFiles.map((f) => (
                  <div
                    key={f.name}
                    className={"browser-file " + (f.supported ? "" : "unsupported")}
                    title={f.supported ? f.name : `${f.name} (formato non indicizzabile)`}
                  >
                    <FileText size={14} />
                    <span>{f.name}</span>
                    <small className="browser-file-meta">
                      {(f.ext.replace(/^\./, "").toUpperCase() || "FILE") + " · " + formatFileSize(f.size)}
                    </small>
                  </div>
                ))}
                {!browseEntries.length && !browseFiles.length && (
                  <p className="muted compact">
                    {browseData.query ? "Nessun nome corrisponde al filtro." : "Cartella vuota."}
                  </p>
                )}
              </div>
            </div>
          );
        })()}

        <div className="pair">
          <label>
            Nome descrittivo (opzionale)
            <input
              placeholder="Es. Contratti 2025"
              maxLength={160}
              value={label}
              onChange={(e) => setLabel(e.target.value)}
            />
          </label>
          <label className="check-row folder-rec">
            <span>Includi sottocartelle</span>
            <input
              type="checkbox"
              className="switch"
              checked={recursive}
              onChange={(e) => setRecursive(e.target.checked)}
            />
          </label>
        </div>

        <label>
          Descrizione per l&apos;assistente (opzionale)
          <input
            maxLength={1000}
            placeholder="Es. Manuali tecnici, normativa di settore o template da consultare quando serve"
            value={folderNote}
            onChange={(e) => setFolderNote(e.target.value)}
          />
        </label>

        <footer className="actions folder-form-actions">
          {pathAlreadyLinked && (
            <small className="muted compact">
              Questa cartella è già collegata alla pratica.
            </small>
          )}
          <button className="primary" disabled={busy || !path.trim() || pathAlreadyLinked}>
            <FolderPlus size={15} />
            Aggiungi a Retrieval
          </button>
        </footer>
      </form>
    </Modal>
    {confirmUnlink && (
      <ConfirmModal
        title="Scollega cartella"
        message={`Vuoi scollegare «${confirmUnlink.label}» dall'area Retrieval? L'indice locale e i documenti che ne derivano vengono rimossi dalla pratica. I file sul computer non vengono toccati.`}
        confirmLabel="Scollega cartella"
        busy={busy}
        onConfirm={() => void removeFolder(confirmUnlink)}
        onCancel={() => setConfirmUnlink(null)}
      />
    )}
    </>
  );
}

export function Practices({
  studio,
  currentMatterId,
  activate,
  onMatterDeleted,
  close,
}: {
  studio: Studio;
  currentMatterId?: number;
  activate: (sid: number) => Promise<void>;
  onMatterDeleted: (nextSessionId: number | null) => Promise<void>;
  close: () => void;
}) {
  const [name, set] = useState(""),
    [error, setError] = useState(""),
    [busy, setBusy] = useState(false),
    [confirmDelete, setConfirmDelete] = useState<{
      id: number;
      name: string;
    } | null>(null);

  async function open(m: number) {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const existing = studio.sessions.find((s) => s.matter === m);
      if (existing) {
        await activate(existing.id);
        return;
      }
      // Pratica senza conversazioni: ne apre una nuova invece di non reagire al click.
      const created = await api<{ id: number }>(`/matters/${m}/sessions`, "POST", {
        name: "Nuova conversazione",
      });
      await activate(created.id);
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function add() {
    if (busy) return;
    setBusy(true);
    setError("");
    try {
      const r = await api<{ session: number }>("/matters", "POST", { name });
      await activate(r.session);
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  async function removeMatter(mId: number) {
    setBusy(true);
    setError("");
    try {
      const r = await api<{ deleted: number; nextSession: number | null }>(
        `/matters/${mId}`,
        "DELETE",
      );
      setConfirmDelete(null);
      await onMatterDeleted(r.nextSession);
    } catch (e) {
      setError(err(e));
    } finally {
      setBusy(false);
    }
  }

  return (
    <>
      <Modal title="Pratiche" description="Apri una pratica o creane una nuova." onClose={() => { if (!busy) close(); }}>
        <div className="practice-list">
          {studio.matters.map((m) => (
            <div
              className={
                "practice-row " + (m.id === currentMatterId ? "active" : "")
              }
              key={m.id}
            >
              <button
                type="button"
                className="list-button"
                disabled={busy}
                onClick={() => void open(m.id)}
              >
                <Folder size={17} />
                <div className="practice-info">
                  <span>{m.name}</span>
                  <small>
                    {m.docCount ? `${m.docCount} doc · ` : ""}
                    {m.sessionCount || 0} chat · {m.folderCount || 0} cartelle retrieval
                  </small>
                </div>
                <ChevronRight size={16} />
              </button>
              <button
                type="button"
                className="icon-btn delete-row-btn"
                aria-label={"Elimina pratica " + m.name}
                title="Elimina pratica"
                disabled={busy}
                onClick={() => setConfirmDelete(m)}
              >
                <Trash2 size={15} />
              </button>
            </div>
          ))}
          {!studio.matters.length && (
            <p className="muted">Nessuna pratica presente. Creane una qui sotto.</p>
          )}
        </div>
        <form
          className="create-form"
          onSubmit={(e) => {
            e.preventDefault();
            void add();
          }}
        >
          <label>
            Nuova pratica
            <input
              data-dialog-focus={!studio.matters.length ? "true" : undefined}
              placeholder="Nome della pratica"
              maxLength={160}
              required
              value={name}
              onChange={(e) => set(e.target.value)}
            />
          </label>
          <button className="primary" disabled={busy || !name.trim()}>
            <FolderPlus size={15} />
            Crea pratica
          </button>
        </form>
        {error && <p role="alert">{error}</p>}
      </Modal>
      {confirmDelete && (
        <ConfirmModal
          title="Elimina pratica"
          message={`Vuoi eliminare definitivamente la pratica "${confirmDelete.name}", tutte le sue conversazioni, i documenti indicizzati e i collegamenti alle cartelle?`}
          confirmLabel="Elimina pratica"
          busy={busy}
          onConfirm={() => void removeMatter(confirmDelete.id)}
          onCancel={() => setConfirmDelete(null)}
        />
      )}
    </>
  );
}

const UPLOAD_MAX_BYTES = 32 * 1024 * 1024;
const UPLOAD_EXTENSIONS = [
  ".pdf", ".docx", ".eml", ".xlsx", ".csv", ".txt", ".md", ".png", ".jpg", ".jpeg",
];

type QueuedUpload = {
  key: string;
  file: File;
  status: "pending" | "uploading" | "done" | "error";
  issue: string;
};

/** Controlli locali prima di spedire: evitano un caricamento intero per un rifiuto del server. */
function uploadIssue(file: File): string {
  const ext = "." + (file.name.split(".").pop() || "").toLowerCase();
  if (!UPLOAD_EXTENSIONS.includes(ext)) {
    return "Formato non supportato.";
  }
  if (!file.size) return "Il file è vuoto.";
  if (file.size > UPLOAD_MAX_BYTES) {
    return "Supera i 32 MB (" + formatFileSize(file.size) + ").";
  }
  return "";
}

export function UploadPanel({
  session,
  complete,
  close,
}: {
  session: Session;
  complete: (s: Session, isFinal?: boolean) => void;
  close: () => void;
}) {
  const [queue, setQueue] = useState<QueuedUpload[]>([]),
    [pending, setPending] = useState(false);
  const ready = queue.filter((item) => item.status === "pending");
  const rejected = queue.filter((item) => item.status === "error");

  function addFiles(list: FileList | null) {
    const incoming = Array.from(list || []);
    if (!incoming.length) return;
    setQueue((current) => {
      const seen = new Set(current.map((item) => item.file.name + ":" + item.file.size));
      const added: QueuedUpload[] = [];
      for (const file of incoming) {
        const id = file.name + ":" + file.size;
        if (seen.has(id)) continue;
        seen.add(id);
        const issue = uploadIssue(file);
        added.push({
          key: crypto.randomUUID(),
          file,
          status: issue ? "error" : "pending",
          issue,
        });
      }
      return [...current, ...added];
    });
  }

  function update(key: string, patch: Partial<QueuedUpload>) {
    setQueue((current) =>
      current.map((item) => (item.key === key ? { ...item, ...patch } : item)),
    );
  }

  async function run() {
    if (pending || !ready.length) return;
    setPending(true);
    let failed = 0;
    let lastSession: Session | null = null;
    for (const item of ready) {
      update(item.key, { status: "uploading", issue: "" });
      try {
        const data = new FormData();
        data.set("file", item.file);
        data.set("attach", "true");
        const r = await api<{ session: Session }>(
          "/sessions/" + session.id + "/upload",
          "POST",
          data,
        );
        lastSession = r.session;
        complete(r.session, false);
        update(item.key, { status: "done" });
      } catch (e) {
        failed++;
        update(item.key, { status: "error", issue: err(e) });
      }
    }
    if (lastSession) complete(lastSession, true);
    setPending(false);
    if (!failed && !rejected.length) close();
  }

  return (
    <Modal
      title="Carica documenti"
      description="I documenti caricati vengono inseriti nel contesto della conversazione."
      onClose={() => {
        if (!pending) close();
      }}
    >
      <label
        className="file-drop"
        onDragOver={(e) => e.preventDefault()}
        onDrop={(e) => {
          e.preventDefault();
          if (!pending) addFiles(e.dataTransfer.files);
        }}
      >
        <Upload />
        <strong>Scegli o trascina i file</strong>
        <span>
          PDF, Word, email EML, Excel, CSV, Markdown, testo, JPG e PNG · 32 MB per file
        </span>
        <input
          type="file"
          multiple
          disabled={pending}
          accept=".pdf,.docx,.eml,.xlsx,.txt,.md,.csv,.png,.jpg,.jpeg"
          onChange={(e) => {
            addFiles(e.target.files);
            e.target.value = "";
          }}
        />
      </label>
      {queue.map((item) => (
        <div className={"upload-row upload-" + item.status} key={item.key}>
          <FileText size={15} />
          <span className="upload-row-name" title={item.file.name}>
            {item.file.name}
          </span>
          <small>{formatFileSize(item.file.size)}</small>
          <span className="upload-row-state">
            {item.status === "done" ? (
              <>
                <Check size={13} /> Caricato
              </>
            ) : item.status === "uploading" ? (
              "Caricamento…"
            ) : (
              item.issue
            )}
          </span>
          {item.status === "error" && !uploadIssue(item.file) && (
            <button
              type="button"
              className="icon-btn"
              aria-label={"Riprova caricamento " + item.file.name}
              title="Riprova"
              disabled={pending}
              onClick={() => update(item.key, { status: "pending", issue: "" })}
            >
              <RotateCcw size={13} />
            </button>
          )}
          {item.status !== "uploading" && item.status !== "done" && (
            <button
              type="button"
              className="icon-btn"
              aria-label={"Togli dalla coda " + item.file.name}
              title="Togli dalla coda"
              disabled={pending}
              onClick={() => setQueue((current) => current.filter((q) => q.key !== item.key))}
            >
              <Trash2 size={13} />
            </button>
          )}
        </div>
      ))}
      {rejected.length > 0 && !pending && (
        <p className="muted compact" role="status">
          {rejected.length === 1
            ? "1 file non può essere caricato: toglilo dalla coda o riprova."
            : rejected.length + " file non possono essere caricati: toglili dalla coda o riprova."}
        </p>
      )}
      <footer className="actions">
        <span className="muted upload-count">
          {ready.length === 1 ? "1 file pronto" : ready.length + " file pronti"}
        </span>
        <button
          type="button"
          className="primary"
          onClick={() => void run()}
          disabled={pending || !ready.length}
        >
          {pending ? "Caricamento…" : "Carica documenti"}
        </button>
      </footer>
    </Modal>
  );
}
