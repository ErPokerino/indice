export type Source = {
  id: number;
  doc: number;
  retrievalDocId?: number;
  digest?: string;
  copyDocId?: number;
  name: string;
  label: string;
  page: number | null;
  quote: string;
  rects: number[][];
  visual: boolean;
};

export type WebSource = {
  id: number;
  title: string;
  url: string;
  site: string;
  excerpt: string;
};

export type Doc = {
  id: number;
  retrievalDocId?: number;
  name: string;
  mime: string;
  pages: number;
  visualPages: number[];
  note?: string;
  folderId?: number | null;
  folderLabel?: string | null;
  relPath?: string | null;
  folderEnabled?: boolean;
};

export type Folder = {
  id: number;
  matter: number;
  label: string;
  path: string;
  recursive: boolean;
  enabled: boolean;
  lastSync: string | null;
  fileCount: number;
  exists: boolean;
  note?: string;
  indexStatus?: "idle" | "indexing" | "ready" | "partial" | "error";
  indexedFiles?: number;
  indexedPages?: number;
  indexError?: string;
  /** Avanzamento vivo, presente solo mentre il worker sta indicizzando. */
  indexProgress?: { done: number; total: number } | null;
};

export type Meter = { used: number; limit: number; estimated: boolean; cached?: number };

export type TemplateAttr = { key: string; value: string };

export type TemplateExample = {
  id: number;
  name: string;
  mime?: string | null;
  notes: string;
  preview: string;
  length: number;
};

export type Template = {
  id: number;
  version: number;
  name: string;
  purpose: string;
  sections: string;
  fields: string;
  instructions: string;
  category: string;
  tone: string;
  audience: string;
  jurisdiction: string;
  output_format: string;
  clause_rules: string;
  custom_attrs: TemplateAttr[];
  examples?: TemplateExample[];
  examplesCount?: number;
};

export type RichTableData = {
  title: string;
  description?: string;
  columns: string[];
  rows: string[][];
};

export type ChartDatum = {
  label: string;
  value: number;
  date?: string;
  note?: string;
  category?: string;
};

export type ChartData = {
  title: string;
  subtitle?: string;
  type: "bar" | "horizontal_bar" | "line" | "donut" | "timeline";
  unit?: string;
  data: ChartDatum[];
};

export type CompiledDocument = {
  title: string;
  templateName?: string;
  templateId?: number;
  sourcePdfExampleId?: number;
  sourcePdfName?: string;
  content: string;
  compiledFields?: { field: string; value: string }[];
  missingFields?: string[];
  editedAt?: string;
  archived?: { doc?: number; folderId: number; folder: string; filename: string; path: string; at: string; request: string };
};

export type ArchiveDestination = { filename: string; folder_id?: number; new_folder?: string; directory?: string; request: string };

export type PlanStep = {
  strategy: string;
  query: string;
  docFilter?: string;
  reason: string;
  hits: number;
};

export type Turn = {
  id: number;
  question: string;
  text: string;
  sources: Source[];
  webQuery?: string;
  webQueries?: string[];
  webSources?: WebSource[];
  webError?: string;
  trace: string[];
  plan?: PlanStep[];
  configVersion: number;
  template?: Template;
  model: string | null;
  level: string;
  mode: "example" | "local" | "gemini" | "voice";
  interrupted?: boolean;
  meter?: Meter;
  tables?: RichTableData[];
  charts?: ChartData[];
  document?: CompiledDocument;
};

export type DetachedDoc = {
  id: number;
  name: string;
  mime: string;
  pages: number;
  note?: string;
};

export type Session = {
  id: number;
  matter: number;
  title: string;
  model: string;
  level: string;
  revision: number;
  selected: number[];
  disabledTools: string[];
  docs: Doc[];
  detachedDocs?: DetachedDoc[];
  retrievalDocs?: Doc[];
  folders?: Folder[];
  turns: Turn[];
};

export type Config = {
  version: number;
  prompt: string;
  model: string;
  level: string;
  tools: string[];
};

export type ApiKeyStatus = {
  configured: boolean;
  source: "app" | "env" | "dotenv" | "none";
  masked: string;
  provider?: "tavily" | "gemini" | "none";
  tavilyConfigured?: boolean;
};

export type MatterSummary = {
  id: number;
  name: string;
  docCount?: number;
  sessionCount?: number;
  folderCount?: number;
};

export type Studio = {
  matters: MatterSummary[];
  sessions: { id: number; matter: number; title: string }[];
  settings: Config;
  templates: Template[];
  online: boolean;
  apiKey: ApiKeyStatus;
  webSearch: ApiKeyStatus;
  models: Record<string, string>;
  levels: Record<string, string>;
  tools: Record<string, string>;
};

async function apiResponse(
  url: string,
  method = "GET",
  body?: unknown,
  signal?: AbortSignal,
): Promise<Response> {
  const form = body instanceof FormData;
  const res = await fetch("/api" + url, {
    method,
    headers: body && !form ? { "Content-Type": "application/json" } : undefined,
    body: body === undefined ? undefined : form ? body : JSON.stringify(body),
    signal,
  });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    let detail = "";
    if (typeof data.detail === "string") {
      detail = data.detail;
    } else if (Array.isArray(data.detail)) {
      const msgs = data.detail
        .map((item: { msg?: unknown }) => (typeof item?.msg === "string" ? item.msg : ""))
        .filter(Boolean);
      detail = msgs.length ? msgs.join("; ") : "Dati non validi (422).";
    }
    throw new Error(detail || "Richiesta non riuscita (" + res.status + ").");
  }
  return res;
}

export async function api<T>(...args: Parameters<typeof apiResponse>): Promise<T> {
  return (await apiResponse(...args)).json();
}

export type StreamPhase =
  | "preparing"
  | "planning"
  | "searching"
  | "retrieving"
  | "generating"
  | "verifying"
  | "retrying";
type PreviewEvent =
  | { event: "phase"; value: StreamPhase }
  | { event: "delta"; value: string };
export class WebQueryReview extends Error {
  constructor(readonly suggestion: string) {
    super("Verifica il testo della ricerca web.");
  }
}

type ReplyEvent = PreviewEvent
  | { event: "done"; value: Session }
  | { event: "error"; value: string | { code: "review_web_query"; suggestion: string } };

export async function streamReply(
  session: number,
  payload: unknown,
  preview: (event: PreviewEvent) => void,
  signal: AbortSignal,
): Promise<Session> {
  const response = await apiResponse(`/sessions/${session}/send-stream`, "POST", payload, signal);
  const reader = response.body?.pipeThrough(new TextDecoderStream()).getReader();
  if (!reader) throw new Error("Flusso di risposta non disponibile.");
  let buffer = "";
  const parseFrame = (raw: string): ReplyEvent => {
    try {
      return JSON.parse(raw) as ReplyEvent;
    } catch {
      throw new Error("Risposta del server non valida. Riprova.");
    }
  };
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      const frames = (buffer + value).split("\n");
      buffer = frames.pop() ?? "";
      for (const frame of frames) {
        if (!frame.trim()) continue;
        const message = parseFrame(frame);
        if (message.event === "done") return message.value;
        if (message.event === "error") {
          if (typeof message.value === "string") throw new Error(message.value);
          if (message.value.code === "review_web_query") throw new WebQueryReview(message.value.suggestion);
          throw new Error("Richiesta non riuscita.");
        }
        preview(message);
      }
    }
    if (buffer.trim()) {
      const message = parseFrame(buffer);
      if (message.event === "done") return message.value;
      if (message.event === "error") {
        if (typeof message.value === "string") throw new Error(message.value);
        if (message.value.code === "review_web_query") throw new WebQueryReview(message.value.suggestion);
        throw new Error("Richiesta non riuscita.");
      }
      preview(message);
    }
    throw new Error("La risposta si è interrotta. Riprova.");
  } finally {
    await reader.cancel().catch(() => undefined);
    reader.releaseLock();
  }
}

/**
 * Chiave di idempotenza ricavata dal contenuto del messaggio: un reinvio identico
 * dopo un errore riusa la stessa chiave (il server non duplica il turno), mentre un
 * contenuto diverso - o un turno in piu' in conversazione - ne produce una nuova.
 */
export function nonceFor(payload: unknown): string {
  const text = JSON.stringify(payload) ?? "";
  let hash = 0x811c9dc5;
  let mix = 0x01000193;
  for (let i = 0; i < text.length; i++) {
    const code = text.charCodeAt(i);
    hash = Math.imul(hash ^ code, 0x01000193) >>> 0;
    mix = Math.imul(mix ^ (code + i), 0x85ebca6b) >>> 0;
  }
  return hash.toString(16).padStart(8, "0") + mix.toString(16).padStart(8, "0");
}

/** Una cartella e' "in lavorazione" quando il worker la deve ancora finire. */
export function isFolderIndexing(f: Folder) {
  return Boolean(
    f.enabled && f.exists && (f.indexStatus === "idle" || f.indexStatus === "indexing"),
  );
}

/** Avanzamento complessivo delle cartelle in lavorazione: null quando non e' ancora misurabile. */
export function folderIndexingSummary(folders: Folder[]) {
  const pending = folders.filter(isFolderIndexing);
  let done = 0;
  let total = 0;
  for (const f of pending) {
    const p = f.indexProgress;
    if (p && p.total > 0) {
      done += Math.min(p.done, p.total);
      total += p.total;
    }
  }
  return {
    pending,
    done,
    total,
    ratio: total > 0 ? Math.min(1, done / total) : null,
  };
}

export const err = (e: unknown) =>
  e instanceof Error ? e.message : "Operazione non riuscita.";

export const fmt = (n: number) => n.toLocaleString("it-IT");

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadText(text: string, filename: string, mime = "text/plain;charset=utf-8") {
  downloadBlob(new Blob([text], { type: mime }), filename);
}
