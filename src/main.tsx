import { lazy, Suspense, useEffect, useRef, useState, useSyncExternalStore } from "react";
import { createRoot } from "react-dom/client";
import {
  ArrowUp,
  AudioLines,
  BookOpenCheck,
  BookOpen,
  ChevronRight,
  ChevronsUpDown,
  FileCheck2,
  FilePlus2,
  FileSpreadsheet,
  FileStack,
  FileText,
  FolderOpen,
  FolderPlus,
  FolderSearch,
  Globe2,
  Image as ImageIcon,
  Menu,
  MessageSquare,
  Mic,
  PanelRight,
  PanelRightClose,
  Pencil,
  Plus,
  RefreshCw,
  Scale,
  Settings as Gear,
  SlidersHorizontal,
  Square,
  SquarePen,
  StickyNote,
  Table2,
  Trash2,
  X,
} from "lucide-react";
import {
  api,
  err,
  fmt,
  folderIndexingSummary,
  isFolderIndexing,
  nonceFor,
  streamReply,
  WebQueryReview,
  type ArchiveDestination,
  type Config,
  type Meter,
  type Session,
  type Source,
  type Studio,
  type StreamPhase,
  type DetachedDoc,
  type Folder,
  type Template,
  type Turn,
} from "./types";
import { Brand, ConfirmModal, IconButton, Modal, Picker, ProgressTrack } from "./ui";
import {
  DocumentModels,
  FolderIndexProgress,
  FoldersPanel,
  Practices,
  Settings,
  type SettingsTab,
  UploadPanel,
} from "./Panels";
import { Reader } from "./Reader";
import { Conversation, StreamingTurn, strategyLabel } from "./Conversation";
import { useDictation, useReplyVoice, VoicePanel } from "./Voice";
import { InlineTitleInput } from "./WorkspaceEditors";
import type { DraftValue } from "./DocumentWorkspace";
import { useTheme } from "./Theme";
import { GUIDE_STORAGE_KEY, WorkspaceGuide } from "./WorkspaceHelp";
import "./styles.css";

type Panel =
  | "settings"
  | "models"
  | "practices"
  | "folders"
  | "upload"
  | "voice"
  | "guide"
  | "document"
  | "context"
  | "nav"
  | "sources"
  | "source-unavailable"
  | "response"
  | "details"
  | null;

const MIN_INSPECTOR_WIDTH = 310;
const MAX_INSPECTOR_WIDTH = 620;
function watchViewport(update: () => void) {
  window.addEventListener("resize", update);
  return () => window.removeEventListener("resize", update);
}
const viewport = () => window.innerWidth;
const DocumentWorkspace = lazy(() => import("./DocumentWorkspace").then((module) => ({ default: module.DocumentWorkspace })));

function storageGet(key: string): string | null {
  try {
    return localStorage.getItem(key);
  } catch {
    return null;
  }
}

function storageSet(key: string, value: string) {
  try {
    localStorage.setItem(key, value);
  } catch {
    /* Storage unavailable */
  }
}

function storageRemove(key: string) {
  try {
    localStorage.removeItem(key);
  } catch {
    /* Storage unavailable */
  }
}

function canSaveDraft(value: DraftValue) {
  return Boolean(value.title.trim() && value.content.trim() && value.content.length <= 300000);
}

function fileExtBadge(name: string) {
  const ext = name.split(".").pop()?.toLowerCase() || "";
  if (ext === "pdf") return { label: "PDF", cls: "ext-pdf", icon: FileText };
  if (ext === "xlsx" || ext === "csv")
    return { label: ext.toUpperCase(), cls: "ext-xls", icon: FileSpreadsheet };
  if (ext === "docx" || ext === "doc")
    return { label: "DOCX", cls: "ext-doc", icon: FileText };
  if (ext === "png" || ext === "jpg" || ext === "jpeg")
    return { label: ext.toUpperCase(), cls: "ext-img", icon: ImageIcon };
  return { label: ext.toUpperCase() || "TXT", cls: "ext-txt", icon: FileText };
}

/**
 * Avanzamento dell'indicizzazione Retrieval: compare da sola quando parte il
 * lavoro in background e sparisce appena tutte le cartelle sono pronte.
 */
function RetrievalIndexingBar({
  folders,
  open,
}: {
  folders: Folder[];
  open: () => void;
}) {
  const { pending, done, total, ratio } = folderIndexingSummary(folders);
  if (!pending.length) return null;
  const title =
    pending.length === 1
      ? `Indicizzazione di «${pending[0].label}»`
      : `Indicizzazione di ${pending.length} cartelle Retrieval`;
  return (
    <button
      type="button"
      className="indexing-bar"
      title="Apri l'area Retrieval"
      onClick={open}
    >
      <span className="indexing-bar-text">
        <RefreshCw size={13} className="spin" aria-hidden="true" />
        <strong>{title}</strong>
        <small>
          {ratio === null
            ? "lettura dei file in corso…"
            : `${fmt(done)} di ${fmt(total)} file · ${Math.round(ratio * 100)}%`}
        </small>
      </span>
      <ProgressTrack ratio={ratio} label={title} className="indexing-progress" />
    </button>
  );
}

function App() {
  const { theme, setTheme } = useTheme();
  const [studio, setStudio] = useState<Studio | null>(null),
    [s, setSession] = useState<Session | null>(null),
    [panel, setPanel] = useState<Panel>(null);
  const [guideSeen, setGuideSeen] = useState(() => storageGet(GUIDE_STORAGE_KEY) === "1");
  const [editingHeaderTitle, setEditingHeaderTitle] = useState(false);
  const [editingTitleId, setEditingTitleId] = useState<number | null>(null);
  const [documentId, setDocumentId] = useState<number | null>(null);
  const [draftDocked, setDraftDocked] = useState(false);
  const [draftContext, setDraftContext] = useState<number | null>(null);
  const [draftVersion, setDraftVersion] = useState(0);
  const draftBuffers = useRef(new Map<number, { sessionId: number; initial: DraftValue; current: DraftValue }>());
  const [composerDrafts, setComposerDrafts] = useState<Record<number, string>>({});
  const text = s ? composerDrafts[s.id] ?? "" : "";
  const [webReview, setWebReview] = useState<{ question: string; query: string } | null>(null);
  function setText(value: string | ((previous: string) => string)) {
    if (!s) return;
    const id = s.id;
    setComposerDrafts((previous) => {
      const next = typeof value === "function" ? value(previous[id] ?? "") : value;
      if (next === (previous[id] ?? "")) return previous;
      const drafts = { ...previous };
      if (next) drafts[id] = next;
      else delete drafts[id];
      return drafts;
    });
  }
  const [tpl, setTpl] = useState<Template | null>(null),
    [keepTpl, setKeepTpl] = useState(true),
    [showFields, setShowFields] = useState(false),
    [fieldValues, setFieldValues] = useState<Record<string, string>>({}),
    [settingsTab, setSettingsTab] = useState<SettingsTab>("Assistente"),
    [inspectFolderId, setInspectFolderId] = useState<number | null>(null),
    [file, setFile] = useState<number | null>(null),
    [source, setSource] = useState<Source | null>(null);
  const [tab, setTab] = useState<"selected" | "retrieval">("selected"),
    [docFilter, setDocFilter] = useState(""),
    [editingDocNoteId, setEditingDocNoteId] = useState<number | null>(null),
    [docNoteDraft, setDocNoteDraft] = useState(""),
    [editingFolderNoteId, setEditingFolderNoteId] = useState<number | null>(null),
    [folderNoteDraft, setFolderNoteDraft] = useState(""),
    [savingNote, setSavingNote] = useState(false),
    [mobileReading, setMobileReading] = useState(false),
    [inspectorOpen, setInspectorOpen] = useState(true),
    [inspectorWidth, setInspectorWidth] = useState(400),
    [draftWidth, setDraftWidth] = useState(510),
    [meter, setMeter] = useState<Meter | null>(null),
    [meterError, setMeterError] = useState(""),
    [busy, setBusy] = useState(false),
    [streaming, setStreaming] = useState<number | null>(null),
    [preview, setPreview] = useState<{ session: number; question: string; text: string; phase: StreamPhase } | null>(null),
    [interrupted, setInterrupted] = useState<"" | "restored" | "kept">(""),
    [editing, setEditing] = useState(true),
    [error, setError] = useState(""),
    [detail, setDetail] = useState<Turn | null>(null),
    [version, setVersion] = useState<Config | null>(null),
    [versionError, setVersionError] = useState(""),
    [deleteSessionTarget, setDeleteSessionTarget] = useState<{
      id: number;
      title: string;
    } | null>(null),
    [deleteDocTarget, setDeleteDocTarget] = useState<DetachedDoc | null>(null),
    [newMatterName, setNewMatterName] = useState("");
  const rail = useRef<HTMLDivElement>(null),
    readerZoneRef = useRef<HTMLDivElement>(null),
    draft = useRef<HTMLTextAreaElement>(null),
    active = useRef(0),
    streamRequest = useRef<AbortController | null>(null),
    followStream = useRef(true),
    errorTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const viewing = useRef<number | null>(null);
  // block: azioni che scrivono. editing: navigazione, consentita anche mentre Gemini risponde.
  const block = busy || editing;
  const viewportWidth = useSyncExternalStore(watchViewport, viewport);
  const compactSources = viewportWidth <= 1050;
  const draftTurns = s?.turns.filter((turn) => Boolean(turn.document)) ?? [];
  const documentTurn = draftTurns.find((turn) => turn.id === documentId) ?? draftTurns.at(-1);
  const draftInChat = s?.turns.find((turn) => turn.id === draftContext)?.document;
  const showDraft = Boolean(draftDocked && documentTurn?.document && !compactSources);
  const minPaneWidth = showDraft ? 390 : MIN_INSPECTOR_WIDTH;
  const sidebarWidth = viewportWidth <= 1200 ? 220 : 248;
  const maxPaneWidth = showDraft
    ? Math.max(minPaneWidth, Math.min(700, Math.floor(viewportWidth * 0.46), viewportWidth - sidebarWidth - 6 - 420))
    : Math.max(minPaneWidth, Math.min(MAX_INSPECTOR_WIDTH, Math.floor(viewportWidth * 0.36)));
  const fitPaneWidth = (width: number) => Math.max(minPaneWidth, Math.min(maxPaneWidth, width));
  const visiblePaneWidth = fitPaneWidth(showDraft ? draftWidth : inspectorWidth);
  const setPaneWidth = showDraft ? setDraftWidth : setInspectorWidth;
  const voice = useReplyVoice(s?.id, report);
  const dictation = useDictation(s?.id, appendDictation, report);

  useEffect(() => {
    viewing.current = s?.id ?? null;
  }, [s?.id]);

  useEffect(() => () => {
    streamRequest.current?.abort();
    if (errorTimer.current) clearTimeout(errorTimer.current);
  }, []);

  useEffect(() => {
    function protectDrafts(event: BeforeUnloadEvent) {
      if (!draftBuffers.current.size) return;
      event.preventDefault();
      event.returnValue = "";
    }
    window.addEventListener("beforeunload", protectDrafts);
    return () => window.removeEventListener("beforeunload", protectDrafts);
  }, []);

  function report(e: unknown) {
    setError(typeof e === "string" ? e : err(e));
    if (errorTimer.current) clearTimeout(errorTimer.current);
    errorTimer.current = setTimeout(() => setError(""), 14000);
  }

  function appendDictation(value: string) {
    setText((previous) => (previous.trim() ? previous.trimEnd() + " " + value : value));
    setInterrupted("");
    requestAnimationFrame(() => draft.current?.focus());
  }

  async function refresh() {
    const st = await api<Studio>("/studio");
    setStudio(st);
    setComposerDrafts((drafts) => Object.fromEntries(
      Object.entries(drafts).filter(([id]) => st.sessions.some((item) => item.id === Number(id))),
    ));
    setTpl((cur) => {
      if (!cur) return null;
      const match = st.templates.find((t) => t.id === cur.id) ?? null;
      if (!match) {
        setFieldValues({});
        setShowFields(false);
      } else {
        const validFields = new Set(match.fields.split("\n").map((x) => x.trim()).filter(Boolean));
        setFieldValues((prev) =>
          Object.fromEntries(Object.entries(prev).filter(([k]) => validFields.has(k))),
        );
      }
      return match;
    });
    return st;
  }

  async function load(id: number) {
    const ticket = ++active.current;
    setEditing(true);
    try {
      const next = await api<Session>("/sessions/" + id);
      if (ticket !== active.current) return;
      storageSet("indice.session", String(id));
      setSession((current) =>
        current && current.id === next.id && current.revision > next.revision ? current : next,
      );
      setWebReview(null);
      setTpl(null);
      setFieldValues({});
      setShowFields(false);
      setError("");
      setInterrupted("");
      setMeter(null);
      setTab("selected");
      setDocFilter("");
      setEditingDocNoteId(null);
      setDocNoteDraft("");
      setEditingFolderNoteId(null);
      setFolderNoteDraft("");
      setInspectFolderId(null);
      setMobileReading(false);
      setDocumentId(null);
      setDraftDocked(false);
      setDraftContext(null);
      setEditingHeaderTitle(false);
      setEditingTitleId(null);
      setPanel(null);
      const readable = [...next.docs, ...(next.retrievalDocs || [])];
      const cited = next.turns.at(-1)?.sources.filter(
        (item) => readable.some((d) => d.id === item.doc),
      ).at(-1) ?? null;
      const previous = next.docs.find(
        (d) => next.selected.includes(d.id),
      );
      setFile(cited?.doc || previous?.id || null);
      setSource(cited);
      if (cited && cited.doc < 0) setTab("retrieval");
      requestAnimationFrame(() => {
        if (rail.current) {
          rail.current.scrollTop = next.turns.length ? rail.current.scrollHeight : 0;
        }
      });
    } finally {
      if (ticket === active.current) setEditing(false);
    }
  }

  async function reloadCurrentSession() {
    const ticket = active.current;
    const st = await refresh();
    if (s && st.sessions.some((x) => x.id === s.id)) {
      const next = await api<Session>("/sessions/" + s.id);
      if (ticket === active.current) {
        setSession((current) =>
          current && current.id === next.id && current.revision > next.revision ? current : next,
        );
        const readable = [...next.docs, ...(next.retrievalDocs || [])];
        if (file && !readable.some((d) => d.id === file)) {
          setFile(null);
          setSource(null);
          setMobileReading(false);
        }
      }
    }
  }

  async function boot() {
    setEditing(true);
    setError("");
    try {
      const st = await refresh();
      if (!st.sessions.length) {
        setSession(null);
        return;
      }
      const saved = Number(storageGet("indice.session"));
      await load(
        st.sessions.find((i) => i.id === saved)?.id || st.sessions.at(-1)!.id,
      );
    } catch (e) {
      report(e);
    } finally {
      setEditing(false);
    }
  }

  useEffect(() => {
    void boot();
  }, []);

  useEffect(() => {
    if (studio && !editing && (s || studio.sessions.length === 0) && !guideSeen && !panel) setPanel("guide");
  }, [studio, editing, s, guideSeen, panel]);

  function dismissGuide() {
    storageSet(GUIDE_STORAGE_KEY, "1");
    setGuideSeen(true);
    setPanel(null);
  }

  useEffect(() => {
    if (!compactSources && panel === "document") {
      setDraftDocked(true);
      setPanel(null);
    } else if (compactSources && draftDocked) {
      setDraftDocked(false);
      if (!panel) setPanel("document");
    }
  }, [compactSources, panel, draftDocked]);

  useEffect(() => {
    const el = draft.current;
    if (!el) return;
    el.style.height = "auto";
    el.style.height = Math.min(200, Math.max(40, el.scrollHeight)) + "px";
  }, [text, busy]);

  useEffect(() => {
    if (preview && followStream.current && rail.current) {
      rail.current.scrollTop = rail.current.scrollHeight;
    }
  }, [preview]);

  useEffect(() => {
    if (!s || busy) return;
    const ctrl = new AbortController();
    const rawDraft = draftForChat();
    const validDraft = rawDraft && canSaveDraft(rawDraft) ? rawDraft : undefined;
    setMeter(null);
    setMeterError("");
    const timer = setTimeout(
      () => {
        api<Meter>(
          "/sessions/" + s.id + "/context",
          "POST",
          {
            question: text,
            template: tpl?.id,
            field_values: fieldValues,
            draft_context: validDraft,
          },
          ctrl.signal,
        )
          .then(setMeter)
          .catch((e) => {
            if (!ctrl.signal.aborted) setMeterError(err(e));
          });
      },
      text ? 800 : 90,
    );
    return () => {
      clearTimeout(timer);
      ctrl.abort();
    };
  }, [
    s?.id,
    s?.revision,
    text,
    tpl?.id,
    fieldValues,
    draftContext,
    draftVersion,
    busy,
    studio?.settings.version,
    studio?.templates,
  ]);

  const hasPendingFolder = Boolean(s?.folders?.some(isFolderIndexing));
  useEffect(() => {
    if (!s || !hasPendingFolder || busy || editing) return;
    let cancelled = false;
    let activeCtrl: AbortController | null = null;
    const timer = setInterval(() => {
      if (document.hidden) return;
      activeCtrl?.abort();
      const ctrl = new AbortController();
      activeCtrl = ctrl;
      void api<Session>("/sessions/" + s.id, "GET", undefined, ctrl.signal)
        .then((next) => {
          if (cancelled || ctrl.signal.aborted) return;
          setSession((cur) => {
            if (!cur || cur.id !== next.id || cur.revision > next.revision) return cur;
            const prevFolders = cur.folders || [];
            const nextFolders = next.folders || [];
            const foldersChanged =
              prevFolders.length !== nextFolders.length ||
              nextFolders.some((nf, idx) => {
                const pf = prevFolders[idx];
                return (
                  !pf ||
                  pf.id !== nf.id ||
                  pf.indexStatus !== nf.indexStatus ||
                  pf.indexedFiles !== nf.indexedFiles ||
                  pf.indexedPages !== nf.indexedPages ||
                  pf.indexError !== nf.indexError ||
                  (pf.indexProgress?.done ?? -1) !== (nf.indexProgress?.done ?? -1) ||
                  (pf.indexProgress?.total ?? -1) !== (nf.indexProgress?.total ?? -1)
                );
              });
            return next.revision !== cur.revision || foldersChanged ? next : cur;
          });
        })
        .catch(() => undefined);
    }, 1500);
    return () => {
      cancelled = true;
      clearInterval(timer);
      activeCtrl?.abort();
    };
  }, [s?.id, hasPendingFolder, busy, editing]);

  useEffect(() => {
    if (panel !== "details" || !detail) return;
    const controller = new AbortController();
    setVersion(null);
    setVersionError("");
    void api<Config>("/config/" + detail.configVersion, "GET", undefined, controller.signal)
      .then((config) => {
        if (!controller.signal.aborted) setVersion(config);
      })
      .catch((e) => {
        if (!controller.signal.aborted) setVersionError(err(e));
      });
    return () => controller.abort();
  }, [panel, detail]);

  function startResize(e: React.PointerEvent<HTMLDivElement>) {
    e.preventDefault();
    e.currentTarget.focus();
    e.currentTarget.setPointerCapture(e.pointerId);
    const startX = e.clientX;
    const startW = visiblePaneWidth;
    function move(ev: PointerEvent) {
      if (ev.pointerId === e.pointerId) {
        setPaneWidth(fitPaneWidth(startW + startX - ev.clientX));
      }
    }
    function up() {
      window.removeEventListener("pointermove", move);
      window.removeEventListener("pointerup", up);
      window.removeEventListener("pointercancel", up);
    }
    window.addEventListener("pointermove", move);
    window.addEventListener("pointerup", up);
    window.addEventListener("pointercancel", up);
  }

  if (!studio || (!s && studio.sessions.length > 0)) {
    return (
      <main className="loading">
        <Brand />
        {error ? (
          <>
            <p role="alert">{error}</p>
            <button type="button" className="outline" onClick={() => void boot()}>Riprova</button>
          </>
        ) : (
          <p>Apertura dello studio…</p>
        )}
      </main>
    );
  }

  const st = studio;

  if (!s) {
    async function createFirstMatter() {
      if (!newMatterName.trim() || editing) return;
      setEditing(true);
      try {
        const r = await api<{ session: number }>("/matters", "POST", {
          name: newMatterName.trim(),
        });
        setNewMatterName("");
        await refresh();
        await load(r.session);
      } catch (e) {
        report(e);
      } finally {
        setEditing(false);
      }
    }
    return (
      <main className="empty-workspace">
        <Brand />
        <h1>Crea la prima pratica</h1>
        <p className="muted">
          Riunisci i documenti e le conversazioni di un fascicolo.
        </p>
        <form
          className="create-form inline-create"
          onSubmit={(e) => {
            e.preventDefault();
            void createFirstMatter();
          }}
        >
          <input
            aria-label="Nome della pratica"
            placeholder="Nome della nuova pratica"
            maxLength={160}
            value={newMatterName}
            onChange={(e) => setNewMatterName(e.target.value)}
            required
          />
          <button className="primary" disabled={editing || !newMatterName.trim()}>
            <FolderPlus size={16} />
            Crea pratica
          </button>
        </form>
        <div className="empty-links">
          <button type="button" className="outline" onClick={() => setPanel("guide")}>
            <BookOpenCheck size={15} /> Guida rapida
          </button>
          <button
            type="button"
            className="outline"
            onClick={() => {
              setSettingsTab("Assistente");
              setPanel("settings");
            }}
          >
            <Gear size={15} />
            Configurazione e chiave API
          </button>
          <button
            type="button"
            className="outline"
            onClick={() => setPanel("models")}
          >
            <FileStack size={15} />
            Modelli di documenti
          </button>
        </div>
        {error && <p role="alert">{error}</p>}
        {panel === "guide" && <WorkspaceGuide close={dismissGuide} />}
        {panel === "settings" && (
          <Settings
            studio={st}
            theme={theme}
            onThemeChange={setTheme}
            initialTab={settingsTab}
            done={refreshThenVoid}
            close={() => setPanel(null)}
          />
        )}
        {panel === "models" && (
          <DocumentModels
            studio={st}
            refresh={refreshThenVoid}
            close={() => setPanel(null)}
          />
        )}
      </main>
    );
  }

  const session = s;
  // La risposta in corso appartiene a una conversazione precisa.
  const generatingHere = busy && streaming === session.id;
  const generatingElsewhere = busy && !generatingHere;
  const streamingTitle = st.sessions.find((item) => item.id === streaming)?.title ?? "";
  const matter = st.matters.find((m) => m.id === session.matter) || {
    id: session.matter,
    name: "Pratica",
  };
  const allReadableDocs = [...session.docs, ...(session.retrievalDocs || [])];
  const doc = allReadableDocs.find((d) => d.id === file);
  const folders = session.folders || [];
  const disabledTools = session.disabledTools ?? [];
  const webToolOn = st.settings.tools.includes("web") && !disabledTools.includes("web");
  const retrievalToolOn = st.settings.tools.includes("retrieval") && !disabledTools.includes("retrieval");
  const selectedDocs = session.docs.filter((d) => session.selected.includes(d.id));
  const detachedDocs = session.detachedDocs ?? [];
  const qFilter = selectedDocs.length > 5 ? docFilter.trim().toLowerCase() : "";
  const docs = selectedDocs.filter(
    (d) =>
      !qFilter ||
      d.name.toLowerCase().includes(qFilter) ||
      (d.relPath || "").toLowerCase().includes(qFilter) ||
      (d.folderLabel || "").toLowerCase().includes(qFilter),
  );
  const tplFields = tpl
    ? tpl.fields
        .split("\n")
        .map((x) => x.trim())
        .filter(Boolean)
    : [];
  const pct = meter ? (100 * meter.used) / meter.limit : 0;
  const percent = meter
    ? (pct > 0 && pct < 0.1
        ? "< 0,1"
        : pct.toLocaleString("it-IT", { maximumFractionDigits: 1 })) + "%"
    : "…";

  const responsePreferences = (
    <>
      <Picker
        label="Modello Gemini"
        value={session.model}
        options={st.models}
        onChange={(model) => void update({ model }).catch(report)}
        disabled={block}
      />
      <Picker
        label="Livello di pensiero"
        value={session.level}
        options={st.levels}
        onChange={(level) => void update({ level }).catch(report)}
        disabled={block}
      />
    </>
  );

  function openSource(x: Source) {
    setSource({ ...x });
    if (!allReadableDocs.some((d) => d.id === x.doc)) {
      setFile(null);
      setPanel("source-unavailable");
      return;
    }
    setFile(x.doc);
    setDocFilter("");
    setTab(x.doc < 0 ? "retrieval" : "selected");
    if (compactSources) {
      setMobileReading(true);
      setPanel("sources");
    } else {
      setDraftDocked(false);
      setInspectorOpen(true);
      setPanel(null);
      requestAnimationFrame(() => readerZoneRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }));
    }
  }

  function chooseDoc(d: { id: number }) {
    setFile(d.id);
    setSource(null);
    setMobileReading(true);
  }

  function openSettings(initial: SettingsTab = "Assistente") {
    setSettingsTab(initial);
    setPanel("settings");
  }

  async function toggleTool(toolId: "web" | "retrieval") {
    if (block) return;
    if (toolId === "web" && !st.webSearch.configured) {
      openSettings("Integrazioni");
      return;
    }
    if (!st.settings.tools.includes(toolId)) {
      openSettings("Strumenti");
      return;
    }
    const next = disabledTools.includes(toolId)
      ? disabledTools.filter((tool) => tool !== toolId)
      : [...disabledTools, toolId];
    await update({ disabled_tools: next }).catch(report);
  }

  async function update(
    patch: Partial<Pick<Session, "selected" | "model" | "level">> & { disabled_tools?: string[] },
  ) {
    if (block) return;
    setEditing(true);
    try {
      const next = await api<Session>("/sessions/" + session.id, "PUT", {
        model: session.model,
        level: session.level,
        selected: session.selected,
        revision: session.revision,
        ...patch,
      });
      setSession(next);
    } catch (e) {
      throw await recoverRevisionConflict(e);
    } finally {
      setEditing(false);
    }
  }

  async function recoverRevisionConflict(e: unknown) {
    if (!err(e).startsWith("La sessione è cambiata")) return e;
    try {
      await reloadCurrentSession();
      return new Error("La conversazione è stata aggiornata. Riprova.");
    } catch {
      return e;
    }
  }

  async function attachDoc(id: number) {
    if (block) return;
    await update({ selected: [...session.selected, id] });
  }

  async function deleteDocForever(doc: DetachedDoc) {
    if (block) return;
    setEditing(true);
    try {
      await api(`/docs/${doc.id}`, "DELETE");
      setDeleteDocTarget(null);
      await reloadCurrentSession();
    } catch (e) {
      report(e);
    } finally {
      setEditing(false);
    }
  }

  async function toggleDoc(id: number) {
    await update({
      selected: session.selected.includes(id)
        ? session.selected.filter((i) => i !== id)
        : [...session.selected, id],
    });
  }

  async function activate(id: number) {
    await refresh();
    await load(id);
  }

  async function handleMatterDeleted(nextSessionId: number | null) {
    setPanel(null);
    const nextStudio = await refresh();
    const validSessions = new Set(nextStudio.sessions.map((item) => item.id));
    for (const [turnId, buf] of draftBuffers.current) {
      if (!validSessions.has(buf.sessionId)) draftBuffers.current.delete(turnId);
    }
    if (nextSessionId) {
      await load(nextSessionId);
    } else if (nextStudio.sessions.length) {
      await load(nextStudio.sessions[0].id);
    } else {
      storageRemove("indice.session");
      setSession(null);
    }
  }

  async function confirmDeleteSession() {
    if (!deleteSessionTarget) return;
    const targetId = deleteSessionTarget.id;
    setEditing(true);
    try {
      const r = await api<{ deleted: number; nextSession: number }>(
        `/sessions/${targetId}`,
        "DELETE",
      );
      for (const [turnId, buf] of draftBuffers.current) {
        if (buf.sessionId === targetId) draftBuffers.current.delete(turnId);
      }
      setDeleteSessionTarget(null);
      await refresh();
      if (targetId === session.id) {
        await load(r.nextSession);
      }
    } catch (e) {
      report(e);
    } finally {
      setEditing(false);
    }
  }

  async function newChat() {
    if (block) return;
    setEditing(true);
    try {
      const r = await api<{ id: number }>(
        "/matters/" + session.matter + "/sessions",
        "POST",
        { name: "Nuova conversazione" },
      );
      await activate(r.id);
      setTimeout(() => {
        if (!document.activeElement?.closest(".chat-title-row, .session-row, [role='dialog']")) {
          draft.current?.focus();
        }
      }, 100);
    } catch (e) {
      report(e);
    } finally {
      setEditing(false);
    }
  }

  async function send(review?: { question: string; query: string }) {
    const question = review?.question ?? text;
    if (block || streamRequest.current || !question.trim()) return;
    const draftInput = draftForChat();
    if (draftInput && !canSaveDraft(draftInput)) {
      report("Completa il titolo e il testo della bozza o rimuovila dal messaggio.");
      return;
    }
    setWebReview(null);
    const origin = session.id;
    const controller = new AbortController();
    streamRequest.current = controller;
    followStream.current = true;
    setBusy(true);
    setStreaming(origin);
    setError("");
    setInterrupted("");
    setPreview({ session: origin, question: question.trim(), text: "", phase: "preparing" });
    setText((current) => current === question ? "" : current);
    const token = nonceFor({
      question,
      template: tpl?.id ?? null,
      fields: fieldValues,
      draft: draftInput ?? null,
      turns: session.turns.length,
      revision: session.revision,
      reviewedWebQuery: review?.query,
    });
    try {
      const next = await streamReply(
        session.id,
        {
          question,
          reviewed_web_query: review?.query,
          template: tpl?.id,
          field_values: fieldValues,
          draft_context: draftInput,
          nonce: token,
          revision: session.revision,
        },
        (event) => {
          setPreview((current) => {
            if (!current) return current;
            if (event.event === "delta") return { ...current, text: current.text + event.value };
            // Una nuova consultazione dell'archivio o una nuova verifica fanno ripartire la generazione:
            // l'anteprima parziale non vale più e va azzerata.
            const restarts = event.value === "retrying" || event.value === "retrieving";
            return { ...current, phase: event.value, text: restarts ? "" : current.text };
          });
        },
        controller.signal,
      );
      setPreview(null);
      if (viewing.current !== origin) {
        // L'utente sta guardando un'altra conversazione: il turno e' salvato, qui aggiorno solo l'elenco.
        await refresh();
        return;
      }
      setSession((current) =>
        current && current.id === next.id && current.revision > next.revision ? current : next,
      );
      if (!keepTpl) {
        setTpl(null);
        setFieldValues({});
        setShowFields(false);
      }
      setDraftContext(null);
      const generated = next.turns.at(-1);
      if (generated?.document) {
        setDocumentId(generated.id);
        if (!compactSources) setDraftDocked(true);
      }
      const first = next.turns.at(-1)?.sources[0];
      if (first) {
        setSource(first);
        setFile(first.doc);
        setDocFilter("");
        setTab(first.doc < 0 ? "retrieval" : "selected");
      }
      // L'elenco conversazioni si aggiorna in sottofondo: il compositore torna subito libero.
      void refresh().catch(report);
    } catch (e) {
      setText((current) => current || question);
      if (viewing.current === origin) {
        // Se nel frattempo ha scritto il messaggio successivo, non glielo sovrascrivo.
        const typedAhead = (draft.current?.value ?? "").trim().length > 0;
        if (e instanceof WebQueryReview) setWebReview({ question, query: e.suggestion });
        else if (controller.signal.aborted) setInterrupted(typedAhead ? "kept" : "restored");
        else report(await recoverRevisionConflict(e));
      } else if (!controller.signal.aborted) {
        const originLabel = st.sessions.find((item) => item.id === origin)?.title;
        if (e instanceof WebQueryReview) {
          report(originLabel
            ? `La ricerca web richiede conferma nella conversazione «${originLabel}».`
            : "La ricerca web richiede conferma nella conversazione in cui è stata avviata.");
        } else {
          report(originLabel ? `Errore in «${originLabel}»: ${err(e)}` : e);
        }
      }
    } finally {
      streamRequest.current = null;
      setPreview(null);
      setBusy(false);
      setStreaming(null);
      requestAnimationFrame(() => {
        if (viewing.current !== origin) return;
        if (followStream.current && rail.current) {
          rail.current.scrollTop = rail.current.scrollHeight;
        }
        if (!document.activeElement?.closest('[role="dialog"]')) draft.current?.focus();
      });
    }
  }

  function details(t: Turn) {
    setDetail(t);
    setVersion(null);
    setPanel("details");
  }

  function handleRefineDocument(turn: Turn) {
    setDraftContext(turn.id);
    const targetTpl =
      (turn.template && st.templates.find((x) => x.id === turn.template?.id)) ||
      (turn.document?.templateName &&
        st.templates.find((x) => x.name === turn.document?.templateName)) ||
      null;
    if (targetTpl) {
      setTpl(targetTpl);
      setKeepTpl(true);
    }
    setText(
      (prev) => prev || "Aggiorna la bozza del documento con queste indicazioni: ",
    );
    if (compactSources) setPanel(null);
    else openDocument(turn);
    requestAnimationFrame(() => draft.current?.focus());
  }

  function draftForChat() {
    if (draftContext === null || !draftInChat) return undefined;
    const value = draftBuffers.current.get(draftContext)?.current ?? draftInChat;
    return { turn_id: draftContext, title: value.title.trim(), content: value.content };
  }

  function applyTemplate(t: Template) {
    setTpl(t);
    setKeepTpl(true);
    setFieldValues({});
    setShowFields(false);
    setPanel(null);
    setText((prev) => prev || `Prepara "${t.name}" con queste indicazioni: `);
    requestAnimationFrame(() => draft.current?.focus());
  }

  function selectConversation(id: number) {
    if (editing) return;
    if (id === session.id) {
      if (panel === "nav") setPanel(null);
      return;
    }
    void load(id).catch(report);
  }

  async function renameConversation(id: number, previousTitle: string, name: string) {
    const target = await api<Session>(`/sessions/${id}`);
    if (target.title !== previousTitle) {
      updateChatTitle(target);
      throw new Error("Il titolo della conversazione è cambiato. Riprova.");
    }
    updateChatTitle(await api<Session>(`/sessions/${target.id}/title`, "PATCH", { name, revision: target.revision }));
  }

  function updateChatTitle(next: Session) {
    setSession((current) => current?.id === next.id && current.revision <= next.revision ? next : current);
    setStudio((previous) => previous && {
      ...previous,
      sessions: previous.sessions.map((item) => item.id === next.id ? { ...item, title: next.title } : item),
    });
  }

  function openDocument(turn: Turn) {
    if (!turn.document) return;
    setDocumentId(turn.id);
    if (compactSources) setPanel("document");
    else setDraftDocked(true);
  }

  function rememberDraft(turnId: number, initial: DraftValue, current: DraftValue) {
    const existing = draftBuffers.current.get(turnId);
    const baseline = existing?.initial ?? initial;
    if (current.title === baseline.title && current.content === baseline.content) draftBuffers.current.delete(turnId);
    else draftBuffers.current.set(turnId, { sessionId: session.id, initial: baseline, current });
    setDraftVersion((v) => v + 1);
  }

  async function saveDocument(turnId: number, value: DraftValue, archive?: ArchiveDestination) {
    if (block || !canSaveDraft(value)) throw new Error("Verifica il titolo e il testo della bozza.");
    const buffer = draftBuffers.current.get(turnId);
    setEditing(true);
    try {
      const current = await api<Session>(`/sessions/${session.id}`);
      const saved = current.turns.find((turn) => turn.id === turnId)?.document;
      if (!saved) throw new Error("Bozza non trovata nella conversazione.");
      const baseline = buffer?.initial ?? session.turns.find((turn) => turn.id === turnId)?.document;
      if (baseline && (saved.title !== baseline.title || saved.content !== baseline.content) &&
          !(archive && saved.archived?.request === archive.request)) {
        throw new Error("La bozza è stata aggiornata in un’altra scheda. Copia le modifiche locali prima di ricaricare.");
      }
      const next = await api<Session>(`/sessions/${session.id}/turns/${turnId}/document`, "PATCH", { ...value, revision: current.revision, archive });
      setSession(next);
      if (archive) void refresh().catch(report);
      draftBuffers.current.delete(turnId);
      return next.turns.find((turn) => turn.id === turnId)!.document!;
    } finally {
      setEditing(false);
    }
  }

  const nav = (
    <>
      <div className="brand-row">
        <Brand dark />
      </div>
      <button
        type="button"
        className="new-chat"
        disabled={block}
        onClick={() => void newChat()}
      >
        <SquarePen size={16} />
        Nuova conversazione
      </button>

      <div className="nav-section-label">Studio</div>
      <nav className="navigation" aria-label="Studio">
        <button
          type="button"
          disabled={block}
          onClick={() => setPanel("practices")}
        >
          <FolderOpen />
          Pratiche
        </button>
        <button
          type="button"
          disabled={block}
          onClick={() => setPanel("models")}
        >
          <FileStack />
          Modelli di documenti
        </button>
        <button
          type="button"
          disabled={block}
          onClick={() => {
            setInspectFolderId(null);
            setPanel("folders");
          }}
        >
          <FolderSearch />
          Retrieval
        </button>
      </nav>

      <section className="active-matter">
        <div className="nav-section-label">Pratica aperta</div>
        <button
          type="button"
          className="matter-name"
          disabled={block}
          onClick={() => setPanel("practices")}
        >
          <span>{matter.name}</span>
          <ChevronsUpDown size={14} />
        </button>
        <nav className="session-list" aria-label="Conversazioni della pratica">
          {st.sessions
            .filter((i) => i.matter === session.matter)
            .map((i) => (
              <div
                key={i.id}
                className={
                  "session-row " + (i.id === session.id ? "active" : "")
                }
              >
                {editingTitleId === i.id ? (
                  <InlineTitleInput
                    title={i.title}
                    className="session-inline-input"
                    save={(name) => renameConversation(i.id, i.title, name)}
                    cancel={() => setEditingTitleId(null)}
                    onError={report}
                  />
                ) : (
                  <button
                    type="button"
                    disabled={editing}
                    aria-current={i.id === session.id ? "page" : undefined}
                    className="session-link"
                    title={i.title}
                    onClick={() => selectConversation(i.id)}
                    onKeyDown={(event) => {
                      if (event.key === "F2" && !block) {
                        event.preventDefault();
                        setEditingTitleId(i.id);
                      }
                    }}
                  >
                    <MessageSquare size={14} />
                    <span className="session-label">{i.title}</span>
                  </button>
                )}
                <button
                  type="button"
                  className="session-action session-edit"
                  aria-label={"Rinomina conversazione " + i.title}
                  title="Rinomina conversazione"
                  disabled={block}
                  onClick={() => setEditingTitleId(i.id)}
                >
                  <Pencil size={13} />
                </button>
                <button
                  type="button"
                  className="session-action session-del"
                  aria-label={"Elimina conversazione " + i.title}
                  title="Elimina conversazione"
                  disabled={block}
                  onClick={() => setDeleteSessionTarget(i)}
                >
                  <Trash2 size={13} />
                </button>
              </div>
            ))}
        </nav>
      </section>

      <div className="nav-bottom">
        <button type="button" disabled={editing} onClick={() => setPanel("guide")}>
          <BookOpenCheck size={16} /> Guida rapida
        </button>
        <button
          type="button"
          disabled={editing}
          onClick={() => openSettings("Assistente")}
        >
          <Gear size={16} />
          Configurazione
        </button>
        <div className={"connection " + (st.online ? "online" : "offline")}>
          <i className={st.online ? "connected" : ""} />
          <span>
            {st.online ? "Gemini configurato" : "Modalità locale"}
          </span>
        </div>
      </div>
    </>
  );

  const inspector = (
    <>
      <div className="inspector-heading">
        <div>
          <h2>Fonti</h2>
          <small className="inspector-sub">
            {selectedDocs.length} nel contesto · {folders.length} {folders.length === 1 ? "cartella" : "cartelle"} retrieval
          </small>
        </div>
        <div className="inline-actions">
          <IconButton
            label="Area Retrieval"
            disabled={block}
            onClick={() => {
              setInspectFolderId(null);
              setPanel("folders");
            }}
          >
            <FolderSearch />
          </IconButton>
          <IconButton
            label="Carica documenti"
            disabled={block}
            onClick={() => setPanel("upload")}
          >
            <FilePlus2 />
          </IconButton>
        </div>
      </div>

      <div className="source-tabs">
        <button
          type="button"
          aria-pressed={tab === "selected"}
          className={tab === "selected" ? "on" : ""}
          onClick={() => setTab("selected")}
        >
          Contesto <span>{selectedDocs.length}</span>
        </button>
        <button
          type="button"
          aria-pressed={tab === "retrieval"}
          className={tab === "retrieval" ? "on" : ""}
          onClick={() => setTab("retrieval")}
        >
          Retrieval <span>{folders.length}</span>
        </button>
      </div>

      {tab === "retrieval" ? (
        <div className="inspector-folders">
          <div className="retrieval-banner">
            <span className={"status-pill " + (retrievalToolOn ? "risk-low" : "risk-mid")}>
              {retrievalToolOn ? "Strumento attivo" : "Disattivato"}
            </span>
            <small>
              {retrievalToolOn ? (
                "Retrieval agentico attivo · consultazione progressiva locale"
              ) : (
                <>
                  <button
                    type="button"
                    className="text-btn"
                    disabled={block}
                    onClick={() => void toggleTool("retrieval")}
                  >
                    Attiva Retrieval
                  </button>{" "}
                  per consultare le cartelle collegate
                </>
              )}
            </small>
          </div>
          {folders.map((f) => (
            <div className="mini-folder-card" key={f.id}>
              <div className="mini-folder-top">
                <FolderSearch size={14} />
                <strong>{f.label}</strong>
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
                    ? "Assente"
                    : !f.enabled
                      ? "Pausa"
                      : f.indexStatus === "ready"
                        ? "Pronta"
                        : f.indexStatus === "partial" ? "Parziale"
                        : f.indexStatus === "error"
                          ? "Errore"
                          : "Indicizzazione…"}
                </span>
              </div>
              <button
                type="button"
                className="folder-path folder-path-btn mono-path"
                disabled={block || !f.exists}
                title={f.exists ? "Clicca per aprire il percorso e vedere i file" : "Cartella non trovata"}
                onClick={() => {
                  setInspectFolderId(f.id);
                  setPanel("folders");
                }}
              >
                <FolderOpen size={11} />
                <span>{f.path}</span>
              </button>
              {editingFolderNoteId === f.id ? (
                <div className="source-note-editor">
                  <textarea
                    rows={2}
                    maxLength={1000}
                    aria-label={"Descrizione per cartella " + f.label}
                    placeholder="Spiega all'assistente cosa contiene questa cartella e quando consultarla…"
                    value={folderNoteDraft}
                    disabled={savingNote || block}
                    onChange={(e) => setFolderNoteDraft(e.target.value)}
                    onKeyDown={(e) => {
                      if (e.key === "Escape") {
                        setEditingFolderNoteId(null);
                      } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                        e.preventDefault();
                        void saveFolderNote(f.id);
                      }
                    }}
                  />
                  <div className="source-note-actions">
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={savingNote}
                      onClick={() => setEditingFolderNoteId(null)}
                    >
                      Annulla
                    </button>
                    <button
                      type="button"
                      className="mini-btn primary-mini"
                      disabled={savingNote || block}
                      onClick={() => void saveFolderNote(f.id)}
                    >
                      {savingNote ? "Salvataggio…" : "Salva"}
                    </button>
                  </div>
                </div>
              ) : (
                f.note && (
                  <button
                    type="button"
                    className="source-note-preview"
                    disabled={block}
                    title="Clicca per modificare la nota"
                    onClick={() => {
                      setEditingFolderNoteId(f.id);
                      setFolderNoteDraft(f.note || "");
                    }}
                  >
                    <StickyNote size={11} />
                    <span>{f.note}</span>
                  </button>
                )
              )}
              <FolderIndexProgress folder={f} compact />
              <div className="mini-folder-foot">
                <span>
                  {f.indexStatus === "partial" ? `${f.indexedFiles} di ${f.fileCount} file indicizzati` : `${f.fileCount} file rilevati`}
                  {f.indexStatus === "ready" && (f.indexedPages ?? 0) > 0
                    ? ` · ${f.indexedPages} pagg.`
                    : ""}
                </span>
                <div className="inline-actions">
                  <button
                    type="button"
                    className="text-btn"
                    aria-label={"Nota per cartella " + f.label}
                    aria-expanded={editingFolderNoteId === f.id}
                    disabled={block}
                    onClick={() => {
                      if (editingFolderNoteId === f.id) {
                        setEditingFolderNoteId(null);
                      } else {
                        setEditingFolderNoteId(f.id);
                        setFolderNoteDraft(f.note || "");
                      }
                    }}
                  >
                    <StickyNote size={11} /> Nota
                  </button>
                  <button
                    type="button"
                    className="text-btn"
                    disabled={block}
                    onClick={() => void syncFromInspector(f.id)}
                  >
                    <RefreshCw size={11} /> {f.indexStatus === "partial" ? "Riprova" : "Aggiorna"}
                  </button>
                </div>
              </div>
              {f.indexError && <p className="index-errors">{f.indexError}</p>}
            </div>
          ))}
          <button
            type="button"
            className="outline full-width"
            onClick={() => {
              setInspectFolderId(null);
              setPanel("folders");
            }}
          >
            <FolderPlus size={14} />
            Gestisci cartelle Retrieval
          </button>
        </div>
      ) : (
        <>
          {selectedDocs.length > 5 && (
            <input
              aria-label="Filtra documenti"
              className="doc-filter-input"
              placeholder="Filtra per nome…"
              value={docFilter}
              onChange={(e) => setDocFilter(e.target.value)}
            />
          )}
          <div className="file-list">
            {docs.map((d) => {
              const badge = fileExtBadge(d.name);
              const Icon = badge.icon;
              const editingThisDoc = editingDocNoteId === d.id;
              return (
                <div
                  className={
                    "file-row " + (file === d.id ? "picked" : "")
                  }
                  key={d.id}
                >
                  <div className="file-row-main">
                    <button
                      type="button"
                      aria-pressed={file === d.id}
                      onClick={() => chooseDoc(d)}
                      title={"Leggi " + (d.relPath || d.name)}
                    >
                      <span className={"file-ext-badge " + badge.cls}>
                        <Icon size={12} />
                        {badge.label}
                      </span>
                      <div className="file-name-wrap">
                        <span>{d.folderId ? d.name.split("/").at(-1) : d.name}</span>
                        <small className="file-folder-tag">
                          {d.pages > 1 ? `${d.pages} pagine` : "Documento"}
                        </small>
                      </div>
                    </button>
                    <button
                      type="button"
                      className={"icon-btn file-note-btn" + (d.note ? " has-note" : "")}
                      aria-label={"Nota per " + d.name}
                      aria-expanded={editingThisDoc}
                      title={d.note ? "Modifica nota per l'assistente" : "Aggiungi nota per l'assistente"}
                      disabled={block}
                      onClick={() => {
                        if (editingThisDoc) {
                          setEditingDocNoteId(null);
                        } else {
                          setEditingDocNoteId(d.id);
                          setDocNoteDraft(d.note || "");
                        }
                      }}
                    >
                      <StickyNote size={13} />
                    </button>
                    <button
                      type="button"
                      className="icon-btn file-remove"
                      aria-label={"Rimuovi dal contesto " + d.name}
                      title="Rimuovi dal contesto"
                      disabled={block}
                      onClick={() => void toggleDoc(d.id).catch(report)}
                    >
                      <X size={13} />
                    </button>
                  </div>
                  {editingThisDoc ? (
                    <div className="source-note-editor">
                      <textarea
                        rows={2}
                        maxLength={1000}
                        aria-label={"Descrizione per " + d.name}
                        placeholder="Aggiungi contesto per l'assistente (es. versione firmata, ruolo del file)…"
                        value={docNoteDraft}
                        disabled={savingNote || block}
                        onChange={(e) => setDocNoteDraft(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === "Escape") {
                            setEditingDocNoteId(null);
                          } else if ((e.ctrlKey || e.metaKey) && e.key === "Enter") {
                            e.preventDefault();
                            void saveDocNote(d.id);
                          }
                        }}
                      />
                      <div className="source-note-actions">
                        <button
                          type="button"
                          className="mini-btn"
                          disabled={savingNote}
                          onClick={() => setEditingDocNoteId(null)}
                        >
                          Annulla
                        </button>
                        <button
                          type="button"
                          className="mini-btn primary-mini"
                          disabled={savingNote || block}
                          onClick={() => void saveDocNote(d.id)}
                        >
                          {savingNote ? "Salvataggio…" : "Salva"}
                        </button>
                      </div>
                    </div>
                  ) : (
                    d.note && (
                      <button
                        type="button"
                        className="source-note-preview"
                        disabled={block}
                        title="Clicca per modificare la nota"
                        onClick={() => {
                          setEditingDocNoteId(d.id);
                          setDocNoteDraft(d.note || "");
                        }}
                      >
                        <StickyNote size={11} />
                        <span>{d.note}</span>
                      </button>
                    )
                  )}
                </div>
              );
            })}
            {detachedDocs.length > 0 && (
              <details className="detached-docs">
                <summary>
                  Nella pratica, fuori dal contesto ({detachedDocs.length})
                </summary>
                <p className="muted compact">
                  Non vengono inviati all&apos;assistente. Puoi rimetterli nel contesto o
                  eliminarli dalla pratica.
                </p>
                {detachedDocs.map((d) => (
                  <div className="detached-row" key={d.id}>
                    <FileText size={14} />
                    <span className="detached-name" title={d.name}>
                      {d.name}
                    </span>
                    <button
                      type="button"
                      className="mini-btn"
                      disabled={block}
                      onClick={() => void attachDoc(d.id).catch(report)}
                    >
                      <Plus size={12} /> Nel contesto
                    </button>
                    <button
                      type="button"
                      className="icon-btn"
                      aria-label={"Elimina dalla pratica " + d.name}
                      title="Elimina dalla pratica"
                      disabled={block}
                      onClick={() => setDeleteDocTarget(d)}
                    >
                      <Trash2 size={13} />
                    </button>
                  </div>
                ))}
              </details>
            )}
            {!docs.length && (
              <p className="muted compact">
                {qFilter
                  ? "Nessun documento corrispondente."
                  : "Nessun documento nel contesto."}{" "}
                <button
                  type="button"
                  className="text-btn"
                  onClick={() =>
                    qFilter ? setDocFilter("") : setPanel("upload")
                  }
                >
                  {qFilter ? "Azzera filtro" : "Carica un file"}
                </button>
              </p>
            )}
          </div>
        </>
      )}
    </>
  );

  async function saveDocNote(docId: number) {
    if (block || savingNote) return;
    setSavingNote(true);
    try {
      await api(`/docs/${docId}`, "PATCH", { note: docNoteDraft });
      await reloadCurrentSession();
      setEditingDocNoteId(null);
    } catch (e) {
      report(e);
    } finally {
      setSavingNote(false);
    }
  }

  async function saveFolderNote(folderId: number) {
    if (block || savingNote) return;
    setSavingNote(true);
    try {
      await api(`/matters/${session.matter}/folders/${folderId}`, "PUT", {
        note: folderNoteDraft,
      });
      await reloadCurrentSession();
      setEditingFolderNoteId(null);
    } catch (e) {
      report(e);
    } finally {
      setSavingNote(false);
    }
  }

  async function syncFromInspector(id: number) {
    if (block) return;
    setEditing(true);
    try {
      const { sync } = await api<{ sync: { limited: boolean } }>(
        `/matters/${session.matter}/folders/${id}/sync`, "POST",
      );
      await reloadCurrentSession();
      if (sync.limited) {
        report("Sincronizzazione parziale: limite di scansione raggiunto.");
      }
    } catch (e) {
      report(e);
    } finally {
      setEditing(false);
    }
  }

  const reader = doc && (
    <div className="reader-zone" ref={readerZoneRef}>
      <div className="reader-label">
        <span>
          <BookOpen size={14} />
          <strong title={doc.name}>{doc.name}</strong>
        </span>
        {source && (
          <small className="cited-pill">
            {source.label ? `Fonte citata · ${source.label}` : "Fonte citata"}
          </small>
        )}
      </div>
      <div className="reader-stage">
        <Reader key={doc.id} doc={doc} source={source} />
      </div>
    </div>
  );

  const hasRightPane = !compactSources && (showDraft || (inspectorOpen && panel !== "sources"));
  const gridStyle = { "--inspector-w": visiblePaneWidth + "px" } as React.CSSProperties;
  const documentWorkspace = documentTurn?.document && (
    <Suspense fallback={<p className="document-loading">Apertura bozza…</p>}>
      <DocumentWorkspace
        key={documentTurn.id}
        document={documentTurn.document}
        initial={draftBuffers.current.get(documentTurn.id)?.current ?? documentTurn.document}
        change={(value) => rememberDraft(documentTurn.id, documentTurn.document!, value)}
        save={(value, archive) => saveDocument(documentTurn.id, value, archive)}
        folders={folders}
        matterName={matter.name}
        refine={() => handleRefineDocument(documentTurn)}
        blocked={block}
        focused={draftContext === documentTurn.id}
      />
    </Suspense>
  );

  return (
    <div
      className={
        `workspace${hasRightPane ? "" : " inspector-collapsed"}${showDraft ? " with-draft" : ""}`
      }
      style={gridStyle}
    >
      <a className="skip" href="#messaggio">
        Vai al messaggio
      </a>
      <aside className="sidebar" aria-label="Studio">{nav}</aside>
      <main className="chat-pane">
        <header className="chat-header">
          <div className="header-top-row">
            <div className="crumb">
              <button
                type="button"
                className="mobile-nav icon-btn"
                aria-label="Apri navigazione"
                aria-haspopup="dialog"
                onClick={() => setPanel("nav")}
              >
                <Menu />
              </button>
              <button
                type="button"
                onClick={() => setPanel("practices")}
                disabled={block}
              >
                Pratiche
              </button>
              <ChevronRight size={13} />
              <span className="crumb-matter">{matter.name}</span>
            </div>
            <div className="header-kpis">
              <button
                type="button"
                className="kpi-pill desktop-only"
                onClick={() => {
                  if (showDraft) {
                    setDraftDocked(false);
                    setInspectorOpen(true);
                  } else setInspectorOpen((open) => !open);
                }}
                aria-label={
                  inspectorOpen && !showDraft ? "Nascondi fonti" : "Mostra fonti"
                }
                aria-expanded={inspectorOpen && !showDraft}
              >
                {inspectorOpen && !showDraft ? (
                  <PanelRightClose size={14} />
                ) : (
                  <PanelRight size={14} />
                )}
                Fonti
              </button>
              {documentTurn?.document && (
                <button type="button" className="kpi-pill draft-toggle" aria-expanded={showDraft || panel === "document"}
                  onClick={() => { if (showDraft) setDraftDocked(false); else openDocument(documentTurn); }}>
                  <FileText size={15} /> Bozza
                </button>
              )}
              <button
                type="button"
                className="mobile-sources"
                aria-haspopup="dialog"
                onClick={() => {
                  setMobileReading(false);
                  setPanel("sources");
                }}
              >
                <PanelRight size={16} />
                Fonti
              </button>
            </div>
          </div>
          <div className="chat-title-row">
            {editingHeaderTitle ? (
              <InlineTitleInput
                title={session.title}
                className="title-inline-input"
                save={(name) => renameConversation(session.id, session.title, name)}
                cancel={() => setEditingHeaderTitle(false)}
                onError={report}
              />
            ) : (
              <>
                <h1>
                  <button
                    type="button"
                    className="title-inline-btn"
                    disabled={block}
                    title="Clicca per modificare il titolo"
                    onClick={() => setEditingHeaderTitle(true)}
                  >
                    {session.title}
                  </button>
                </h1>
                <IconButton
                  label="Rinomina conversazione"
                  disabled={block}
                  onClick={() => setEditingHeaderTitle(true)}
                >
                  <Pencil />
                </IconButton>
              </>
            )}
          </div>
          <RetrievalIndexingBar
            folders={folders}
            open={() => {
              setInspectFolderId(null);
              setPanel("folders");
            }}
          />
        </header>

        <div
          className="transcript"
          ref={rail}
          aria-label="Conversazione"
          onScroll={(e) => {
            const { scrollHeight, clientHeight, scrollTop } = e.currentTarget;
            followStream.current = scrollHeight - clientHeight - scrollTop < 80;
          }}
        >
          {session.turns.map((t) => (
            <Conversation
              key={t.id}
              turn={t}
              activeSource={source}
              onSource={openSource}
              details={() => details(t)}
              onPlay={voice.play}
              playing={voice.playing === t.id}
              onRefineDocument={handleRefineDocument}
              onOpenDocument={openDocument}
              documentDocked={showDraft && documentTurn?.id === t.id}
              liveDraft={draftBuffers.current.get(t.id)?.current}
            />
          ))}
          {!session.turns.length && !preview && (
            <div className="empty-chat">
              <div className="launchpad-hero">
                <span className="empty-symbol">
                  <Scale size={24} />
                </span>
                <div>
                  <h2>Da dove vuoi iniziare?</h2>
                  <p>
                    {selectedDocs.length
                      ? "Fai una domanda sui tuoi file, consulta le cartelle collegate o compila un documento."
                      : "Carica i file nel contesto, collega cartelle Retrieval o compila un modello."}
                  </p>
                </div>
              </div>
              {selectedDocs.length === 0 && (
                <button
                  type="button"
                  className="outline launchpad-upload"
                  disabled={block}
                  onClick={() => setPanel("upload")}
                >
                  <FilePlus2 size={16} /> Carica i primi documenti
                </button>
              )}
              <div className="launchpad-grid">
                <button
                  type="button"
                  className="launchpad-card"
                  disabled={block || !selectedDocs.length}
                  onClick={() => {
                    setText("Riassumi i punti principali dei documenti nel contesto evidenziando i dettagli chiave.");
                    draft.current?.focus();
                  }}
                >
                  <span className="lp-icon lp-blue">
                    <MessageSquare size={16} />
                  </span>
                  <strong>Analizza e sintetizza</strong>
                  <small>Fai domande sui file nel contesto con citazioni cliccabili.</small>
                </button>
                <button
                  type="button"
                  className="launchpad-card"
                  disabled={block || !selectedDocs.length}
                  onClick={() => {
                    setText(
                      "Confronta i documenti nel contesto e riassumi i punti principali in una tabella.",
                    );
                    draft.current?.focus();
                  }}
                >
                  <span className="lp-icon lp-emerald">
                    <Table2 size={16} />
                  </span>
                  <strong>Confronta o estrai dati</strong>
                  <small>Organizza confronti, elenchi o dati chiave in tabelle e grafici.</small>
                </button>
                <button
                  type="button"
                  className="launchpad-card"
                  disabled={block}
                  onClick={() => {
                    if ((!folders.length || !retrievalToolOn) && !webToolOn) {
                      setInspectFolderId(null);
                      setPanel("folders");
                    } else {
                      setText("Cerca nelle fonti disponibili informazioni su ");
                      draft.current?.focus();
                    }
                  }}
                >
                  <span className="lp-icon lp-amber">
                    <FolderSearch size={16} />
                  </span>
                  <strong>Cerca in archivio o sul web</strong>
                  <small>Esplora le cartelle collegate in Retrieval o verifica fonti online.</small>
                </button>
                <button
                  type="button"
                  className="launchpad-card"
                  disabled={block}
                  onClick={() => setPanel("models")}
                >
                  <span className="lp-icon lp-indigo">
                    <FileCheck2 size={16} />
                  </span>
                  <strong>Compila un modello</strong>
                  <small>Genera bozze da esportare in Word, PDF o direttamente sul PDF originale.</small>
                </button>
              </div>
            </div>
          )}
          {preview?.session === session.id && (
            <StreamingTurn question={preview.question} text={preview.text} phase={preview.phase} />
          )}
        </div>

        <div className="compose-area">
          {draftInChat && (
            <div className="draft-context-chip" title={draftInChat.title}>
              <FileText size={14} /> Bozza nel contesto
              <button type="button" aria-label="Rimuovi bozza dal contesto" title="Rimuovi bozza dal contesto" disabled={block} onClick={() => setDraftContext(null)}><X size={14} /></button>
            </div>
          )}
          {interrupted && (
            <p className="compose-notice" role="status">
              {interrupted === "restored"
                ? "Risposta interrotta. La domanda è tornata nel campo del messaggio."
                : "Risposta interrotta. Il messaggio che stavi scrivendo è rimasto nel campo."}
            </p>
          )}
          {generatingElsewhere && (
            <p className="compose-notice" role="status">
              Risposta in corso{streamingTitle ? ` in «${streamingTitle}»` : ""}. Attendi la fine per scrivere qui.
            </p>
          )}
          {error && (
            <div className="error-box" role="alert">
              {error}
              <IconButton label="Chiudi messaggio" onClick={() => setError("")}>
                <X />
              </IconButton>
            </div>
          )}

          {tpl && (
            <div className="active-doc-bar">
              <div className="active-doc-top">
                <span className="active-doc-badge">
                  <FileCheck2 size={14} />
                  Modello: <strong>{tpl.name}</strong>
                  {(tpl.examples?.length || 0) > 0 && (
                    <small>
                      ({tpl.examples!.length}{" "}
                      {tpl.examples!.length === 1 ? "esempio" : "esempi"})
                    </small>
                  )}
                </span>
                <div className="active-doc-controls">
                  {tplFields.length > 0 && (
                    <button
                      type="button"
                      className="mini-btn"
                      aria-expanded={showFields}
                      onClick={() => setShowFields(!showFields)}
                    >
                      <SlidersHorizontal size={12} />
                      Campi ({tplFields.filter((f) => (fieldValues[f] ?? "").trim()).length}/
                      {tplFields.length})
                    </button>
                  )}
                  <label className="keep-tpl-check">
                    <input
                      type="checkbox"
                      checked={keepTpl}
                      onChange={(e) => setKeepTpl(e.target.checked)}
                    />
                    Mantieni attivo
                  </label>
                  <button
                    type="button"
                    className="icon-btn"
                    aria-label="Rimuovi modello attivo"
                    onClick={() => {
                      setTpl(null);
                      setFieldValues({});
                      setShowFields(false);
                    }}
                  >
                    <X size={14} />
                  </button>
                </div>
              </div>
              {showFields && tplFields.length > 0 && (
                <div className="quick-fields-grid">
                  {tplFields.map((f) => (
                    <label key={f}>
                      <span>{f}</span>
                      <input
                        placeholder="Compila qui o scrivi in chat…"
                        value={fieldValues[f] || ""}
                        onChange={(e) =>
                          setFieldValues((prev) => ({
                            ...prev,
                            [f]: e.target.value,
                          }))
                        }
                      />
                    </label>
                  ))}
                </div>
              )}
            </div>
          )}

          <form
            className="composer"
            onSubmit={(e) => {
              e.preventDefault();
              void send();
            }}
          >
            <textarea
              id="messaggio"
              ref={draft}
              aria-label="Messaggio"
              aria-busy={generatingHere}
              maxLength={100000}
              placeholder={
                tpl
                  ? `Fornisci indicazioni per compilare "${tpl.name}" (es. Destinatario: ..., Oggetto: ...)…`
                  : generatingHere
                    ? "Puoi già scrivere il messaggio successivo…"
                    : "Scrivi una domanda sui documenti…"
              }
              value={text}
              disabled={editing}
              onChange={(e) => {
                setText(e.target.value);
                setInterrupted("");
              }}
              onKeyDown={(e) => {
                if (
                  e.key === "Enter" &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing
                ) {
                  e.preventDefault();
                  void send();
                }
              }}
            />
            <div className="compose-tools">
              <IconButton
                label="Allega documenti"
                disabled={block}
                onClick={() => setPanel("upload")}
              >
                <Plus />
              </IconButton>
              <IconButton
                label="Scegli modello di documento"
                disabled={block}
                onClick={() => setPanel("models")}
              >
                <FileStack />
              </IconButton>
              <div className="compose-options">
                <div className="compose-preferences">{responsePreferences}</div>
                <IconButton
                  className="mobile-preferences"
                  label="Parametri assistente"
                  aria-haspopup="dialog"
                  disabled={block}
                  onClick={() => setPanel("response")}
                >
                  <SlidersHorizontal />
                </IconButton>
              </div>
              <div className="compose-submit">
                {dictation.supported && st.online && (
                  <IconButton
                    label={
                      dictation.state === "recording"
                        ? "Ferma dettatura"
                        : dictation.state === "sending"
                          ? "Trascrizione in corso…"
                          : "Dettatura vocale"
                    }
                    className={dictation.state === "recording" ? "dictating" : ""}
                    aria-pressed={dictation.state === "recording"}
                    disabled={editing || dictation.state === "sending"}
                    onClick={dictation.toggle}
                  >
                    {dictation.state === "recording" ? <Square size={14} fill="currentColor" /> : <Mic />}
                  </IconButton>
                )}
                <IconButton
                  label="Modalità vocale"
                  disabled={block}
                  onClick={() => {
                    voice.stop();
                    setPanel("voice");
                  }}
                >
                  <AudioLines />
                </IconButton>
                {generatingHere ? (
                  <button
                    key="stop"
                    type="button"
                    className="send stop-response"
                    aria-label="Interrompi risposta"
                    title="Interrompi risposta"
                    onClick={(e) => {
                      e.preventDefault();
                      streamRequest.current?.abort();
                    }}
                  >
                    <Square size={14} fill="currentColor" />
                  </button>
                ) : (
                  <button key="send" type="submit" className="send" aria-label="Invia messaggio" disabled={block || !text.trim()}>
                    <ArrowUp size={18} />
                  </button>
                )}
              </div>
            </div>
          </form>

          <div className="composer-footer">
            <button
              type="button"
              className="context-btn"
              title="Dettaglio del contesto"
              onClick={() => setPanel("context")}
            >
              <span className="ctx-bar" aria-hidden="true">
                <span style={{ width: Math.min(100, Math.max(2, pct)) + "%" }} />
              </span>
              Contesto {meterError ? "indisponibile" : percent}
              {meter?.estimated && <small>stima</small>}
            </button>
            <div className="retrieval-controls">
              <span className="tools-scope">
                In questa chat
              </span>
              <button
                type="button"
                className={"archive-toggle " + (webToolOn && st.webSearch.configured ? "on" : "")}
                aria-label="Strumento Ricerca web in questa chat"
                aria-pressed={webToolOn && st.webSearch.configured}
                title={
                  (!st.webSearch.configured
                    ? "Configura Gemini o Tavily per abilitare la ricerca web"
                    : webToolOn
                      ? st.webSearch.provider === "tavily"
                        ? "Ricerca web attiva: l'orchestratore cerca su Tavily quando serve"
                        : "Ricerca web attiva: l'orchestratore cerca con Google Search (Gemini) quando serve"
                      : "Ricerca web disattivata") +
                  (st.settings.tools.includes("web") ? " · In questa chat" : " · Abilita in Configurazione")
                }
                disabled={block}
                onClick={() => void toggleTool("web")}
              >
                <Globe2 size={14} />
                Web
              </button>
              <button
                type="button"
                className={"archive-toggle " + (retrievalToolOn ? "on" : "")}
                aria-label="Strumento Retrieval in questa chat"
                aria-pressed={retrievalToolOn}
                title={
                  (retrievalToolOn
                    ? "Strumento Retrieval attivo: l'agente esplora le cartelle collegate quando serve"
                    : "Strumento Retrieval disattivato") +
                  (st.settings.tools.includes("retrieval") ? " · In questa chat" : " · Abilita in Configurazione")
                }
                disabled={block}
                onClick={() => void toggleTool("retrieval")}
              >
                <FolderSearch size={14} />
                Cartelle
              </button>
            </div>
          </div>
        </div>
      </main>

      {hasRightPane && (
        <>
          <div
            className="resizer"
            role="separator"
            tabIndex={0}
            aria-orientation="vertical"
            aria-label={showDraft ? "Ridimensiona pannello bozza" : "Ridimensiona pannello fonti"}
            aria-valuemin={minPaneWidth}
            aria-valuemax={maxPaneWidth}
            aria-valuenow={visiblePaneWidth}
            onPointerDown={startResize}
            onKeyDown={(e) => {
              if (e.key !== "ArrowLeft" && e.key !== "ArrowRight") return;
              e.preventDefault();
              const delta = e.key === "ArrowLeft" ? 24 : -24;
              setPaneWidth(fitPaneWidth(visiblePaneWidth + delta));
            }}
          />
          {showDraft ? (
            <aside className="document-pane" aria-label="Bozza del documento">
              <header className="document-pane-header">
                <h2><FileText size={17} /> Bozza</h2>
                <div className="document-pane-actions">
                  {draftTurns.length > 1 && documentTurn && (
                    <select
                      aria-label="Seleziona bozza"
                      className="document-switcher"
                      value={documentTurn.id}
                      onChange={(e) => setDocumentId(Number(e.target.value))}
                    >
                      {draftTurns.map((t, idx) => (
                        <option key={t.id} value={t.id}>
                          {`v${idx + 1} · ${(t.document?.title || "Bozza").slice(0, 28)}`}
                        </option>
                      ))}
                    </select>
                  )}
                  <IconButton
                    label="Vedi documenti e citazioni"
                    onClick={() => {
                      setDraftDocked(false);
                      setInspectorOpen(true);
                    }}
                  >
                    <PanelRight />
                  </IconButton>
                  <IconButton label="Chiudi pannello bozza" onClick={() => setDraftDocked(false)}><X /></IconButton>
                </div>
              </header>
              {documentWorkspace}
            </aside>
          ) : <aside className="inspector" aria-label="Fonti">{inspector}{reader}</aside>}
        </>
      )}

      {panel === "nav" && (
        <Modal title="Studio" sheet onClose={() => setPanel(null)}>
          <div className="mobile-navigation">{nav}</div>
        </Modal>
      )}
      {panel === "guide" && (
        <WorkspaceGuide close={dismissGuide} />
      )}
      {panel === "document" && !showDraft && documentWorkspace && (
        <Modal title="Bozza del documento" sheet className="document-sheet" onClose={() => setPanel(null)}>
          {documentWorkspace}
        </Modal>
      )}
      {panel === "sources" && (
        <Modal
          title={mobileReading && doc ? "Anteprima fonte" : "Documenti"}
          sheet
          onClose={() => setPanel(null)}
        >
          {mobileReading && reader ? (
            <>
              {reader}
              <button
                type="button"
                className="outline full-width"
                onClick={() => setMobileReading(false)}
              >
                <FileStack size={15} /> Mostra elenco documenti
              </button>
            </>
          ) : (
            <>{inspector}</>
          )}
        </Modal>
      )}
      {panel === "source-unavailable" && source && (
        <Modal title="Fonte non disponibile" onClose={() => setPanel(null)}>
          <p><strong>{source.name}</strong> · {source.label}</p>
          <p className="muted">L’originale di questa citazione non è più disponibile nel contesto.</p>
          {source.quote && <blockquote className="source-quote">{source.quote}</blockquote>}
          {source.copyDocId && <a className="outline" href={"/api/docs/" + source.copyDocId + "/original"} target="_blank" rel="noreferrer">Apri versione citata</a>}
        </Modal>
      )}
      {webReview && <Modal title="Verifica la ricerca web" onClose={() => setWebReview(null)}>
        <form className="web-query-review" onSubmit={(event) => {
          event.preventDefault();
          if (webReview.query.trim()) void send({ ...webReview, query: webReview.query.trim() });
        }}>
          <div className="web-query-head">
            <label htmlFor="review-query">Testo da inviare al motore di ricerca</label>
            <small className="muted">{webReview.query.length}/300</small>
          </div>
          <p>Rimuovi nomi di clienti e riferimenti riservati prima di confermare.</p>
          <textarea
            id="review-query"
            data-dialog-focus
            maxLength={300}
            value={webReview.query}
            onChange={(event) => setWebReview({ ...webReview, query: event.target.value })}
            onKeyDown={(event) => {
              if ((event.ctrlKey || event.metaKey) && event.key === "Enter" && webReview.query.trim() && !block) {
                event.preventDefault();
                void send({ ...webReview, query: webReview.query.trim() });
              }
            }}
          />
          <div className="inline-actions">
            <button type="button" className="outline" onClick={() => setWebReview(null)}>Annulla</button>
            <button type="submit" className="primary" disabled={block || !webReview.query.trim()}>Cerca sul web</button>
          </div>
        </form>
      </Modal>}
      {panel === "settings" && (
        <Settings
          studio={st}
          theme={theme}
          onThemeChange={setTheme}
          initialTab={settingsTab}
          done={refreshThenVoid}
          close={() => setPanel(null)}
        />
      )}
      {panel === "models" && (
        <DocumentModels
          studio={st}
          refresh={refreshThenVoid}
          close={() => setPanel(null)}
          useTemplate={applyTemplate}
        />
      )}
      {panel === "folders" && (
        <FoldersPanel
          session={session}
          initialInspectFolderId={inspectFolderId}
          onReload={reloadCurrentSession}
          close={() => {
            setInspectFolderId(null);
            setPanel(null);
          }}
        />
      )}
      {panel === "practices" && (
        <Practices
          studio={st}
          currentMatterId={session.matter}
          activate={activate}
          onMatterDeleted={handleMatterDeleted}
          close={() => setPanel(null)}
        />
      )}
      {panel === "upload" && (
        <UploadPanel
          session={session}
          complete={(next, isFinal = true) => {
            setSession(next);
            setTab("selected");
            setDocFilter("");
            if (isFinal) void refresh().catch(report);
          }}
          close={() => setPanel(null)}
        />
      )}
      {panel === "voice" && (
        <VoicePanel sessionId={session.id} online={st.online} close={() => setPanel(null)}
          configure={() => openSettings("Assistente")}
          saved={() => { void api<Session>(`/sessions/${session.id}`).then(updateChatTitle).catch(report); }} />
      )}
      {panel === "context" && (
        <Modal
          title="Contesto del prossimo turno"
          onClose={() => setPanel(null)}
        >
          <h3>
            {meter
              ? percent + " della finestra di input"
              : meterError ? "Stima non disponibile" : "Stima in corso"}
          </h3>
          <p>
            {meter
              ? fmt(meter.used) +
                " token su " +
                fmt(meter.limit) +
                " · " +
                (meter.estimated ? "stima locale" : "conteggio Gemini")
              : meterError || "Preparazione della richiesta…"}
          </p>
          <p className="muted">
            La stima usa le istruzioni, la cronologia e le fonti previste. Con Gemini
            il conteggio effettivo si aggiorna all’invio.
          </p>
        </Modal>
      )}
      {panel === "response" && (
        <Modal title="Parametri assistente" description="Scegli modello e livello di pensiero per questa conversazione." onClose={() => setPanel(null)}>
          <div className="response-options">
            <div aria-hidden="true">
              <span>Modello Gemini</span>
              <span>Livello di pensiero</span>
            </div>
            <div>{responsePreferences}</div>
          </div>
        </Modal>
      )}
      {panel === "details" && detail && (
        <Modal title="Dettagli della risposta" wide onClose={() => setPanel(null)}>
          <dl className="detail-metrics">
            <div>
              <dt>Origine</dt>
              <dd>
                {detail.mode === "example"
                  ? "Esempio della pratica"
                  : detail.mode === "local"
                    ? "Ricerca locale"
                    : detail.mode === "voice" ? `Gemini Live · ${detail.model}` : `Gemini ${st.models[detail.model || ""] || detail.model}`}
              </dd>
            </div>
            <div>
              <dt>{detail.mode === "voice" ? "Passaggi consultati" : "Fonti citate"}</dt>
              <dd>{detail.sources.length + (detail.webSources?.length ?? 0)}</dd>
            </div>
            {detail.meter && (
              <div>
                <dt>Token di input</dt>
                <dd>{fmt(detail.meter.used)}{detail.meter.estimated ? " (stima)" : ""}</dd>
              </div>
            )}
            {detail.meter?.cached != null && (
              <div>
                <dt>Token dalla cache Gemini</dt>
                <dd>{fmt(detail.meter.cached)}</dd>
              </div>
            )}
          </dl>
          <dl className="detail-trace">
            {detail.mode === "gemini" && (
              <>
                <dt>Livello di pensiero</dt>
                <dd>{st.levels[detail.level]}</dd>
              </>
            )}
            <dt>Strumenti utilizzati</dt>
            <dd>{detail.trace.join("\n") || "Nessuno strumento richiamato"}</dd>
            {detail.plan && detail.plan.length > 0 && (
              <>
                <dt>Azioni dell&apos;orchestratore</dt>
                <dd>
                  <ul className="plan-detail-list">
                    {detail.plan.map((p, idx) => (
                      <li key={idx}>
                        <strong>{strategyLabel(p.strategy)}</strong>
                        <small>{p.hits} {p.hits === 1 ? "risultato" : "risultati"}</small>
                        <span>«{p.query}»{p.docFilter && ` · ${p.docFilter}`}</span>
                        <span className="plan-reason">{p.reason}</span>
                      </li>
                    ))}
                  </ul>
                </dd>
              </>
            )}
            {detail.template && (
              <>
                <dt>Modello di documento</dt>
                <dd>
                  {detail.template.name} · v{detail.template.version}
                </dd>
              </>
            )}
          </dl>
          <details className="system-prompt">
            <summary>Prompt di sistema · v{detail.configVersion}</summary>
            <p>{version?.prompt || versionError || "Caricamento…"}</p>
          </details>
        </Modal>
      )}

      {deleteDocTarget && (
        <ConfirmModal
          title="Elimina documento"
          message={`Vuoi eliminare definitivamente "${deleteDocTarget.name}" dalla pratica? Le citazioni già presenti nelle risposte resteranno, ma non sarà più possibile aprirne l'originale.`}
          confirmLabel="Elimina documento"
          busy={editing}
          onConfirm={() => void deleteDocForever(deleteDocTarget)}
          onCancel={() => setDeleteDocTarget(null)}
        />
      )}
      {deleteSessionTarget && (
        <ConfirmModal
          title="Elimina conversazione"
          message={`Vuoi eliminare definitivamente la conversazione "${deleteSessionTarget.title}"?`}
          confirmLabel="Elimina conversazione"
          busy={editing}
          onConfirm={() => void confirmDeleteSession()}
          onCancel={() => setDeleteSessionTarget(null)}
        />
      )}
    </div>
  );

  async function refreshThenVoid() {
    await refresh();
  }
}

createRoot(document.getElementById("root")!).render(<App />);
