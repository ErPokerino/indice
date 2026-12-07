import { isValidElement, useEffect, useRef, useState } from "react";
import ReactMarkdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { ArrowUpRight, Check, Copy, Cpu, FileCheck2, FileText, Globe2, ListTree, Square, Volume2 } from "lucide-react";
import { ChartCard, CompiledDocumentCard, RichTable } from "./DataViews";
import { type ChartData, type Source, type StreamPhase, type Turn } from "./types";
import type { DraftValue } from "./DocumentWorkspace";

function parseChartCodeBlock(raw: string): ChartData | null {
  try {
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.title === "string" &&
        ["bar", "horizontal_bar", "line", "donut", "timeline"].includes(parsed.type) &&
        Array.isArray(parsed.data) && parsed.data.length > 0 &&
        parsed.data.every((point: ChartData["data"][number]) =>
          point && typeof point.label === "string" && Number.isFinite(point.value) &&
          [point.date, point.note, point.category].every((value) => value == null || typeof value === "string"),
        ) &&
        [parsed.subtitle, parsed.unit].every((optional) => optional == null || typeof optional === "string")) {
      return parsed as ChartData;
    }
  } catch {
    return null;
  }
  return null;
}

const STRATEGY_LABEL: Record<string, string> = {
  browse_library: "Catalogo Retrieval",
  get_outline: "Indice documento",
  search_text: "Ricerca testo",
  read_pages: "Lettura pagine",
  exact_clause: "Clausola esatta",
  cell_range: "Celle",
  semantic_concept: "Ricerca ibrida",
  document_summary: "Sintesi",
  full_document: "Documento intero",
  web_search: "Ricerca web",
};

export function strategyLabel(strategy: string) {
  return STRATEGY_LABEL[strategy] || strategy;
}

const STREAM_LABEL: Record<StreamPhase, string> = {
  preparing: "Preparazione della richiesta",
  planning: "Scelta degli strumenti",
  searching: "Ricerca sul web",
  retrieving: "Consultazione dell’archivio",
  generating: "Risposta in preparazione",
  verifying: "Verifica delle citazioni",
  retrying: "Nuova verifica delle fonti",
};

export function StreamingTurn({
  question,
  text,
  phase,
}: {
  question: string;
  text: string;
  phase: StreamPhase;
}) {
  const preview = text.replace(/\[[sw]\d+\]/g, "").replace(/\[[sw]\d*$/, "");
  return (
    <article className="turn">
      <div className="user-row"><div className="user-message">{question}</div></div>
      <div className="assistant-card streaming-card">
        <div className="assistant-head">
          <span className="assistant-monogram" aria-hidden="true">I</span>
          <span className="assistant-mode">Indice</span>
          {preview && <small className="plan-pill">Anteprima</small>}
          <span className="stream-phase" role="status">
            <span aria-hidden="true" />
            {STREAM_LABEL[phase]}
          </span>
        </div>
        {preview && (
          <div className="answer" aria-busy="true">
            <ReactMarkdown
              remarkPlugins={[remarkGfm]}
              components={{
                img: ({ alt }) => <span>{alt}</span>,
                a: ({ children }) => <span>{children}</span>,
                table: ({ children }) => <div className="table-scroll"><table>{children}</table></div>,
              }}
            >
              {preview}
            </ReactMarkdown>
          </div>
        )}
      </div>
    </article>
  );
}

export function Conversation({
  turn,
  activeSource,
  onSource,
  details,
  onRefineDocument,
  onOpenDocument,
  documentDocked,
  liveDraft,
  onPlay,
  playing = false,
}: {
  turn: Turn;
  activeSource?: Source | null;
  onSource: (s: Source) => void;
  details: () => void;
  onRefineDocument?: (turn: Turn) => void;
  onOpenDocument?: (turn: Turn) => void;
  documentDocked?: boolean;
  liveDraft?: DraftValue;
  onPlay?: (turn: Turn) => void;
  playing?: boolean;
}) {
  const [copyStatus, setCopyStatus] = useState<"ready" | "copied" | "failed">("ready");
  const copyTimer = useRef<number | null>(null);
  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);
  const webSources = turn.webSources ?? [];
  const markdown = turn.text.replace(/\[(Web )?(\d+)\](?!\()/g, (raw, web, n) =>
    web
      ? webSources.some((source) => source.id === Number(n)) ? `${raw}(#web-${n})` : raw
      : turn.sources[Number(n) - 1] ? `${raw}(#fonte-${n})` : raw,
  );

  const docSources = Array.from(
    turn.sources.reduce((acc, s) => {
      if (!acc.has(s.doc)) acc.set(s.doc, s);
      return acc;
    }, new Map<number, Source>()).values(),
  );

  async function copyAnswer() {
    try {
      await navigator.clipboard.writeText(turn.text);
      setCopyStatus("copied");
    } catch {
      setCopyStatus("failed");
    }
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyStatus("ready"), 1900);
  }

  return (
    <article className="turn">
      <div className="user-row">
        <div className="user-message">{turn.question}</div>
      </div>

      <div className="assistant-card">
        <div className="assistant-head">
          <span className="assistant-monogram" aria-hidden="true">
            I
          </span>
          <span className="assistant-mode">Indice</span>
          {turn.template && (
            <span className="assistant-tpl-pill">
              <FileCheck2 size={12} />
              {turn.template.name}
            </span>
          )}
          {turn.plan && turn.plan.length > 0 && (
            <div className="plan-pills">
              {turn.plan.slice(0, 3).map((p, idx) => (
                <span className="plan-pill" key={idx} title={p.reason}>
                  {strategyLabel(p.strategy)}
                  {p.docFilter ? ` · ${p.docFilter.replace(/\.[^.]+$/, "")}` : ""}
                </span>
              ))}
            </div>
          )}
        </div>

        <div className="answer">
          <ReactMarkdown
            remarkPlugins={[remarkGfm]}
            components={{
              h1: ({ children }) => <h2>{children}</h2>,
              img: ({ alt }) => <span>{alt}</span>,
              table: ({ children }) => (
                <div className="table-scroll">
                  <table>{children}</table>
                </div>
              ),
              pre: ({ children, ...props }) => {
                const child = Array.isArray(children) ? children[0] : children;
                if (isValidElement<{ className?: string; children?: unknown }>(child)) {
                  const lang = child.props.className || "";
                  if (lang.includes("language-chart")) {
                    const parsed = parseChartCodeBlock(String(child.props.children ?? "").trim());
                    if (parsed) return <ChartCard chart={parsed} />;
                  }
                }
                return <pre {...props}>{children}</pre>;
              },
              a: ({ href, children }) => {
                const web = href?.match(/^#web-(\d+)$/);
                const external = web && webSources.find((source) => source.id === Number(web[1]));
                if (external) {
                  return <sup><a className="web-citation" href={external.url} target="_blank" rel="noreferrer" aria-label={external.title}>{children}</a></sup>;
                }
                const n = href?.match(/^#fonte-(\d+)$/);
                const s = n && turn.sources[Number(n[1]) - 1];
                const isActive = Boolean(
                  s &&
                    activeSource &&
                    activeSource.doc === s.doc &&
                    activeSource.id === s.id &&
                    activeSource.page === s.page,
                );
                return s ? (
                  <sup>
                    <button
                      type="button"
                      className={isActive ? "active-inline-cite" : undefined}
                      onClick={() => onSource(s)}
                      aria-label={"Fonte " + n[1] + ", " + s.name}
                    >
                      [{n[1]}]
                    </button>
                  </sup>
                ) : (
                  <span>{children}</span>
                );
              },
            }}
          >
            {markdown}
          </ReactMarkdown>
        </div>

        {turn.document && (
          <CompiledDocumentCard
            doc={turn.document}
            liveDraft={liveDraft}
            onOpen={onOpenDocument ? () => onOpenDocument(turn) : undefined}
            onRefine={onRefineDocument && !documentDocked ? () => onRefineDocument(turn) : undefined}
            compact={documentDocked}
          />
        )}

        {turn.tables?.map((t, idx) => (
          <RichTable key={idx} table={t} sources={turn.sources} webSources={webSources} onSource={onSource} />
        ))}

        {turn.charts?.map((c, idx) => (
          <ChartCard key={idx} chart={c} />
        ))}

        {docSources.length > 0 && (
          <div className="citations">
            {docSources.map((s) => (
              <button
                type="button"
                key={s.doc}
                onClick={() => onSource(s)}
                className={
                  "source-link " + (
                    activeSource?.doc === s.doc ? "active-source" : ""
                  )
                }
              >
                <FileText />
                {s.name.replace(/\.[^.]+$/, "")}
              </button>
            ))}
          </div>
        )}

        {(turn.webQuery || turn.webError || (turn.webSources && turn.webSources.length > 0)) && (
          <section className="web-sources">
            <h3><Globe2 size={16} /> Fonti web</h3>
            {(turn.webQueries?.length || turn.webQuery) && (
              <p className="muted">{turn.webQueries?.join(" · ") || turn.webQuery}</p>
            )}
            {webSources.length ? (
              <ul>
                {webSources.map((source) => (
                  <li key={source.id}>
                    <a href={source.url} target="_blank" rel="noreferrer">
                      <span><small>Web {source.id} · {source.site}</small>{source.title}</span>
                      <ArrowUpRight size={15} />
                    </a>
                    {source.excerpt && <details><summary>Estratto</summary><p>{source.excerpt}</p></details>}
                  </li>
                ))}
              </ul>
            ) : turn.webError ? (
              <p className="web-error" role="status">{turn.webError}</p>
            ) : <p className="muted">Nessun risultato per questa ricerca.</p>}
          </section>
        )}

        <div className="turn-footer">
          <button type="button" className="turn-meta" onClick={details}>
            <ListTree size={13} />
            {turn.mode === "example"
              ? "Esempio della pratica"
              : turn.mode === "local"
                ? "Estratti locali"
                : turn.mode === "voice" ? turn.interrupted ? "Voce interrotta" : "Gemini Live" : "Gemini"}
            <span>·</span>Dettagli
          </button>
          {turn.plan && turn.plan.length > 0 && (
            <button
              type="button"
              className="turn-badge"
              onClick={details}
              title="Apri piano multi-retrieval"
            >
              <Cpu size={12} />
              {turn.plan.length} {turn.plan.length === 1 ? "strategia" : "strategie"}
            </button>
          )}
          {onPlay && (
            <button
              type="button"
              className="turn-meta"
              aria-label={playing ? "Interrompi lettura" : "Ascolta risposta"}
              onClick={() => onPlay(turn)}
            >
              {playing ? <Square size={12} /> : <Volume2 size={14} />}
              {playing ? "Ferma lettura" : "Ascolta"}
            </button>
          )}
          <button
            type="button"
            className="turn-meta copy-turn"
            onClick={() => void copyAnswer()}
            aria-label="Copia risposta"
          >
            {copyStatus === "copied" ? <Check size={12} /> : <Copy size={12} />}
            <span aria-live="polite">
              {copyStatus === "copied" ? "Copiata" : copyStatus === "failed" ? "Copia non riuscita" : "Copia"}
            </span>
          </button>
        </div>
      </div>
    </article>
  );
}
