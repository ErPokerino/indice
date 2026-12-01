import { useEffect, useId, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ArrowUpDown,
  BarChart3,
  Check,
  ChevronDown,
  Copy,
  Download,
  FileCheck2,
  FileText,
  MessageSquarePlus,
  Search,
  Table2,
} from "lucide-react";
import {
  downloadBlob,
  downloadText,
  type ChartData,
  type ChartDatum,
  type CompiledDocument,
  type RichTableData,
  type Source,
} from "./types";
import { DraftMarkdown, formatDraftLayout } from "./DraftLayout";

const PALETTE = Array.from({ length: 6 }, (_, index) => `var(--chart-${index + 1})`);

function csvEscape(v: string) {
  return `"${String(v ?? "").replaceAll('"', '""')}"`;
}

function renderCellWithCitations(
  cell: string,
  sources: Source[],
  onSource: (s: Source) => void,
) {
  const badgeMatch = cell.trim().match(/^(alto|critico|medio|attenzione|basso|conforme)$/i);
  if (badgeMatch) {
    const val = badgeMatch[1].toLowerCase();
    const cls =
      val === "alto" || val === "critico"
        ? "risk-high"
        : val === "medio" || val === "attenzione"
          ? "risk-mid"
          : "risk-low";
    return <span className={"status-pill " + cls}>{cell}</span>;
  }
  const parts = cell.split(/(\[\d+\])/g);
  return parts.map((p, idx) => {
    const m = p.match(/^\[(\d+)\]$/);
    const s = m && sources[Number(m[1]) - 1];
    if (m && s) {
      return (
        <sup key={idx}>
          <button
            type="button"
            className="inline-cite"
            onClick={() => onSource(s)}
            aria-label={"Fonte " + m[1] + ", " + s.name}
          >
            [{m[1]}]
          </button>
        </sup>
      );
    }
    return <span key={idx}>{p}</span>;
  });
}

export function RichTable({
  table,
  sources,
  onSource,
}: {
  table: RichTableData;
  sources: Source[];
  onSource: (s: Source) => void;
}) {
  const [filter, setFilter] = useState("");
  const [sortCol, setSortCol] = useState<number | null>(null);
  const [sortAsc, setSortAsc] = useState(true);
  const [copied, setCopied] = useState(false);

  const filtered = useMemo(() => {
    const q = filter.trim().toLowerCase();
    let list = table.rows;
    if (q) {
      list = list.filter((row) =>
        row.some((c) => c.toLowerCase().includes(q)),
      );
    }
    if (sortCol !== null) {
      list = [...list].sort((a, b) => {
        const av = a[sortCol] || "";
        const bv = b[sortCol] || "";
        const an = Number(av.replace(",", "."));
        const bn = Number(bv.replace(",", "."));
        const cmp =
          !Number.isNaN(an) && !Number.isNaN(bn) && av.trim() !== "" && bv.trim() !== ""
            ? an - bn
            : av.localeCompare(bv, "it");
        return sortAsc ? cmp : -cmp;
      });
    }
    return list;
  }, [table.rows, filter, sortCol, sortAsc]);

  function exportCsv() {
    const lines = [
      table.columns.map(csvEscape).join(";"),
      ...filtered.map((r) => r.map(csvEscape).join(";")),
    ];
    downloadText("\ufeff" + lines.join("\n"), `${table.title || "tabella"}.csv`, "text/csv;charset=utf-8");
  }

  async function copyMd() {
    const sep = "| " + table.columns.map(() => "---").join(" | ") + " |";
    const body = filtered.map((r) => "| " + r.join(" | ") + " |").join("\n");
    const md = "| " + table.columns.join(" | ") + " |\n" + sep + "\n" + body;
    await navigator.clipboard.writeText(md);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  return (
    <section className="data-card">
      <div className="data-card-head">
        <div className="data-card-title">
          <Table2 size={16} />
          <div>
            <strong>{table.title}</strong>
            {table.description && <small>{table.description}</small>}
          </div>
        </div>
        <div className="data-card-actions">
          <span className="count-pill">{filtered.length} righe</span>
          <button type="button" className="mini-btn" onClick={() => void copyMd()}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? "Copiata" : "Copia"}
          </button>
          <button type="button" className="mini-btn" onClick={exportCsv}>
            <Download size={13} />
            CSV
          </button>
        </div>
      </div>
      {table.rows.length >= 4 && (
        <div className="table-filter">
          <Search size={13} />
          <input
            aria-label={"Filtra " + table.title}
            placeholder="Filtra righe…"
            value={filter}
            onChange={(e) => setFilter(e.target.value)}
          />
        </div>
      )}
      <div className="table-scroll">
        <table className="rich-table">
          <thead>
            <tr>
              {table.columns.map((col, idx) => (
                <th
                  key={idx}
                  scope="col"
                  aria-sort={
                    sortCol === idx ? (sortAsc ? "ascending" : "descending") : "none"
                  }
                >
                  <button
                    type="button"
                    className="sort-col"
                    onClick={() => {
                      if (sortCol === idx) setSortAsc(!sortAsc);
                      else {
                        setSortCol(idx);
                        setSortAsc(true);
                      }
                    }}
                  >
                    {col}
                    <ArrowUpDown size={11} />
                  </button>
                </th>
              ))}
            </tr>
          </thead>
          <tbody>
            {filtered.map((row, rIdx) => (
              <tr key={rIdx}>
                {table.columns.map((_, cIdx) => (
                  <td key={cIdx}>
                    {renderCellWithCitations(row[cIdx] ?? "", sources, onSource)}
                  </td>
                ))}
              </tr>
            ))}
            {!filtered.length && (
              <tr>
                <td colSpan={table.columns.length} className="muted">
                  Nessuna riga corrisponde al filtro.
                </td>
              </tr>
            )}
          </tbody>
        </table>
      </div>
    </section>
  );
}

function pointLabel(chart: ChartData, point: ChartDatum) {
  const value =
    point.value.toLocaleString("it-IT") + (chart.unit ? " " + chart.unit : "");
  return [point.label, point.date, value, point.note].filter(Boolean).join(" · ");
}

/** Menu a comparsa per raggruppare azioni secondarie (si chiude con Escape o un click fuori). */
function ActionMenu({
  label,
  disabled,
  children,
}: {
  label: string;
  disabled?: boolean;
  children: ReactNode;
}) {
  const [open, setOpen] = useState(false);
  const [up, setUp] = useState(false);
  const box = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!open) return;
    function onPointerDown(event: PointerEvent) {
      if (!box.current?.contains(event.target as Node)) setOpen(false);
    }
    function onKeyDown(event: KeyboardEvent) {
      if (event.key === "Escape") setOpen(false);
    }
    document.addEventListener("pointerdown", onPointerDown);
    document.addEventListener("keydown", onKeyDown);
    return () => {
      document.removeEventListener("pointerdown", onPointerDown);
      document.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  useEffect(() => {
    if (disabled) setOpen(false);
  }, [disabled]);

  return (
    <div className="action-menu" ref={box} onClick={() => setOpen(false)}>
      <button
        type="button"
        className="mini-btn"
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          event.stopPropagation();
          // Apre verso l'alto se in basso non c'e' spazio (card a fondo chat).
          const rect = event.currentTarget.getBoundingClientRect();
          setUp(window.innerHeight - rect.bottom < 230 && rect.top > 230);
          setOpen((current) => !current);
        }}
      >
        <Download size={13} />
        {label}
        <ChevronDown size={12} />
      </button>
      {open && (
        <div className="action-menu-list" role="menu" data-up={up ? "true" : undefined}>
          {children}
        </div>
      )}
    </div>
  );
}

export function ChartCard({ chart }: { chart: ChartData }) {
  const svgRef = useRef<SVGSVGElement>(null);
  const [active, setActive] = useState<number | null>(null);
  const titleId = useId();
  const descId = useId();
  const hasDate = chart.data.some((point) => point.date);
  const hasNote = chart.data.some((point) => point.note);
  const activeNote = (active !== null && chart.data[active]?.note) || "";
  const chartLabels = (
    <>
      <title id={titleId}>{chart.title}</title>
      <desc id={descId}>
        {(chart.subtitle ? chart.subtitle + ". " : "") +
          chart.data.length +
          (chart.data.length === 1 ? " valore: " : " valori: ") +
          chart.data.map((point) => pointLabel(chart, point)).join("; ")}
      </desc>
    </>
  );
  const svgProps = {
    role: "img" as const,
    "aria-labelledby": titleId,
    "aria-describedby": descId,
  };
  /** Rende un punto del grafico raggiungibile da tastiera e toccabile. */
  const pointProps = (index: number, point: ChartDatum) => ({
    tabIndex: 0,
    role: "img" as const,
    "aria-label": pointLabel(chart, point),
    onMouseEnter: () => setActive(index),
    onMouseLeave: () => setActive(null),
    onFocus: () => setActive(index),
    onBlur: () => setActive(null),
    onClick: () => setActive((current) => (current === index ? null : index)),
  });
  // Scala che comprende sempre lo zero: i valori negativi scendono sotto la linea di base.
  const topVal = Math.max(0, ...chart.data.map((d) => d.value));
  const bottomVal = Math.min(0, ...chart.data.map((d) => d.value));
  const span = Math.max(1e-9, topVal - bottomVal);
  const hasNegative = bottomVal < 0;
  const totalVal = Math.max(
    1,
    chart.data.reduce((acc, d) => acc + Math.max(0, d.value), 0),
  );

  function downloadSvg() {
    const original = svgRef.current;
    if (!original) return;
    const exported = original.cloneNode(true) as SVGSVGElement;
    const sourceNodes = original.querySelectorAll("text, circle, rect, line, path, polyline");
    const exportNodes = exported.querySelectorAll("text, circle, rect, line, path, polyline");
    sourceNodes.forEach((node, index) => {
      const style = getComputedStyle(node);
      const properties = node.tagName === "text" ? ["fill", "font-family", "font-size", "font-weight"] : ["fill", "stroke"];
      properties.forEach((property) => exportNodes[index].setAttribute(property, style.getPropertyValue(property)));
    });
    const { width, height } = original.viewBox.baseVal;
    exported.setAttribute("width", String(width));
    exported.setAttribute("height", String(height));
    const background = document.createElementNS("http://www.w3.org/2000/svg", "rect");
    background.setAttribute("width", String(width));
    background.setAttribute("height", String(height));
    background.setAttribute("fill", getComputedStyle(original).getPropertyValue("--surface").trim());
    exported.prepend(background);
    const xml = new XMLSerializer().serializeToString(exported);
    downloadBlob(
      new Blob([xml], { type: "image/svg+xml;charset=utf-8" }),
      `${chart.title || "grafico"}.svg`,
    );
  }

  return (
    <section className="data-card">
      <div className="data-card-head">
        <div className="data-card-title">
          <BarChart3 size={16} />
          <div>
            <strong>{chart.title}</strong>
            {chart.subtitle && <small>{chart.subtitle}</small>}
          </div>
        </div>
        <div className="data-card-actions">
          {chart.type !== "timeline" && (
            <button type="button" className="mini-btn" onClick={downloadSvg}>
              <Download size={13} />
              SVG
            </button>
          )}
        </div>
      </div>

      {chart.type === "timeline" ? (
        <ol className="timeline-list">
          {chart.data.map((d, i) => (
            <li key={i} className="timeline-item">
              <span className="timeline-dot" />
              <div className="timeline-body">
                {d.date && <span className="timeline-date">{d.date}</span>}
                <strong>{d.label}</strong>
                {d.note && <p>{d.note}</p>}
              </div>
            </li>
          ))}
        </ol>
      ) : chart.type === "donut" ? (
        <div className="donut-wrap">
          <svg
            ref={svgRef}
            viewBox="0 0 220 220"
            className="chart-svg donut-svg"
            {...svgProps}
          >
            {chartLabels}
            {(() => {
              const r = 72;
              const c = 2 * Math.PI * r;
              let offset = 0;
              return chart.data.map((d, i) => {
                const frac = Math.max(0, d.value) / totalVal;
                const dash = frac * c;
                const el = (
                  <circle
                    key={i}
                    cx="110"
                    cy="110"
                    r={r}
                    fill="none"
                    stroke={PALETTE[i % PALETTE.length]}
                    strokeWidth={active === i ? 30 : 26}
                    strokeDasharray={`${dash} ${c - dash}`}
                    strokeDashoffset={-offset}
                    transform="rotate(-90 110 110)"
                    {...pointProps(i, d)}
                  />
                );
                offset += dash;
                return el;
              });
            })()}
            <text x="110" y="106" textAnchor="middle" className="svg-total">
              {active !== null
                ? chart.data[active].value.toLocaleString("it-IT")
                : totalVal.toLocaleString("it-IT")}
            </text>
            <text x="110" y="124" textAnchor="middle" className="svg-sub">
              {active !== null ? chart.data[active].label.slice(0, 18) : chart.unit || "Totale"}
            </text>
          </svg>
          {hasNegative && (
            <p className="muted compact chart-negative-note" role="status">
              I valori negativi non sono rappresentabili come quote: leggili nella tabella dei dati.
            </p>
          )}
          <ul className="chart-legend">
            {chart.data.map((d, i) => (
              <li
                key={i}
                className={active === i ? "on" : ""}
                onMouseEnter={() => setActive(i)}
                onMouseLeave={() => setActive(null)}
                onClick={() => setActive((current) => (current === i ? null : i))}
              >
                <i style={{ background: PALETTE[i % PALETTE.length] }} />
                <span>{d.label}</span>
                <strong>
                  {d.value.toLocaleString("it-IT")}
                  {chart.unit ? ` ${chart.unit}` : ""}
                </strong>
              </li>
            ))}
          </ul>
        </div>
      ) : chart.type === "horizontal_bar" ? (
        <svg
          ref={svgRef}
          viewBox={`0 0 560 ${Math.max(120, chart.data.length * 46 + 24)}`}
          className="chart-svg"
          {...svgProps}
        >
          {chartLabels}
          {(() => {
            const zeroX = 195 + ((0 - bottomVal) / span) * 290;
            return (
              <>
                {hasNegative && (
                  <line
                    x1={zeroX}
                    y1="8"
                    x2={zeroX}
                    y2={Math.max(112, chart.data.length * 44 + 12)}
                    stroke="var(--line-strong)"
                  />
                )}
                {chart.data.map((d, i) => {
                  const y = 18 + i * 44;
                  const length = Math.max(2, (Math.abs(d.value) / span) * 290);
                  const barX = d.value < 0 ? zeroX - length : zeroX;
                  return (
                    <g key={i} {...pointProps(i, d)}>
                      <text x="6" y={y + 18} className="svg-label">
                        {d.label.length > 26 ? d.label.slice(0, 25) + "…" : d.label}
                      </text>
                      <rect x="195" y={y + 4} width="290" height="20" rx="4" fill="var(--rail)" />
                      <rect
                        x={barX}
                        y={y + 4}
                        width={length}
                        height="20"
                        rx="4"
                        fill={PALETTE[i % PALETTE.length]}
                        opacity={active === null || active === i ? 1 : 0.55}
                      />
                      <text x="492" y={y + 19} className="svg-val">
                        {d.value.toLocaleString("it-IT")}
                        {chart.unit ? ` ${chart.unit}` : ""}
                      </text>
                    </g>
                  );
                })}
              </>
            );
          })()}
        </svg>
      ) : chart.type === "line" ? (
        <svg
          ref={svgRef}
          viewBox="0 0 560 220"
          className="chart-svg"
          {...svgProps}
        >
          {chartLabels}
          <line x1="46" y1="20" x2="46" y2="174" stroke="var(--line-strong)" />
          <line
            x1="46"
            y1={174 - ((0 - bottomVal) / span) * 128}
            x2="532"
            y2={174 - ((0 - bottomVal) / span) * 128}
            stroke="var(--line-strong)"
          />
          {(() => {
            const pts = chart.data.map((d, i) => {
              const x =
                chart.data.length === 1
                  ? 280
                  : 68 + (i * 440) / Math.max(1, chart.data.length - 1);
              const y = 164 - ((d.value - bottomVal) / span) * 128;
              return { x, y, d };
            });
            const poly = pts.map((p) => `${p.x},${p.y}`).join(" ");
            return (
              <>
                <polyline
                  fill="none"
                  stroke={PALETTE[0]}
                  strokeWidth="2.5"
                  points={poly}
                />
                {pts.map((p, i) => (
                  <g key={i} {...pointProps(i, p.d)}>
                    <circle
                      cx={p.x}
                      cy={p.y}
                      r={active === i ? 6 : 4.5}
                      fill={PALETTE[0]}
                      stroke="var(--surface)"
                      strokeWidth="2"
                    />
                    <text x={p.x} y={p.y - 10} textAnchor="middle" className="svg-val">
                      {p.d.value.toLocaleString("it-IT")}
                    </text>
                    <text x={p.x} y="194" textAnchor="middle" className="svg-label">
                      {p.d.label.length > 14 ? p.d.label.slice(0, 13) + "…" : p.d.label}
                    </text>
                  </g>
                ))}
              </>
            );
          })()}
        </svg>
      ) : (
        <svg
          ref={svgRef}
          viewBox="0 0 560 230"
          className="chart-svg"
          {...svgProps}
        >
          {chartLabels}
          {[0.25, 0.5, 0.75, 1].map((f) => {
            const y = 172 - f * 136;
            return (
              <line key={f} x1="42" y1={y} x2="540" y2={y} stroke="var(--line)" />
            );
          })}
          {(() => {
            const zeroY = 172 - ((0 - bottomVal) / span) * 136;
            return (
              <>
                <line x1="42" y1={zeroY} x2="540" y2={zeroY} stroke="var(--line-strong)" />
                {chart.data.map((d, i) => {
                  const slot = 480 / Math.max(1, chart.data.length);
                  const barW = Math.min(68, slot * 0.56);
                  const x = 52 + i * slot + (slot - barW) / 2;
                  const h = Math.max(2, (Math.abs(d.value) / span) * 136);
                  const y = d.value < 0 ? zeroY : zeroY - h;
                  return (
                    <g key={i} {...pointProps(i, d)}>
                      <rect
                        x={x}
                        y={y}
                        width={barW}
                        height={h}
                        rx="5"
                        fill={PALETTE[i % PALETTE.length]}
                        opacity={active === null || active === i ? 1 : 0.6}
                      />
                      <text
                        x={x + barW / 2}
                        y={d.value < 0 ? y + h + 13 : y - 7}
                        textAnchor="middle"
                        className="svg-val"
                      >
                        {d.value.toLocaleString("it-IT")}
                        {chart.unit ? ` ${chart.unit}` : ""}
                      </text>
                      <text x={x + barW / 2} y="192" textAnchor="middle" className="svg-label">
                        {d.label.length > 18 ? d.label.slice(0, 17) + "…" : d.label}
                      </text>
                    </g>
                  );
                })}
              </>
            );
          })()}
        </svg>
      )}
      {hasNote && (
        <p
          className="chart-tooltip"
          data-empty={activeNote ? undefined : "true"}
          title={activeNote || undefined}
        >
          {activeNote || "\u00a0"}
        </p>
      )}
      {chart.type !== "timeline" && (
        <details className="chart-data">
          <summary>Dati del grafico</summary>
          <div className="table-scroll">
            <table className="rich-table chart-data-table">
              <thead>
                <tr>
                  <th scope="col">Voce</th>
                  {hasDate && <th scope="col">Data</th>}
                  <th scope="col">{chart.unit ? "Valore (" + chart.unit + ")" : "Valore"}</th>
                  {hasNote && <th scope="col">Nota</th>}
                </tr>
              </thead>
              <tbody>
                {chart.data.map((point, i) => (
                  <tr key={i}>
                    <td>{point.label}</td>
                    {hasDate && <td>{point.date || "—"}</td>}
                    <td>{point.value.toLocaleString("it-IT")}</td>
                    {hasNote && <td>{point.note || "—"}</td>}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </details>
      )}
    </section>
  );
}

export function CompiledDocumentCard({
  doc,
  onOpen,
  onRefine,
  compact = false,
}: {
  doc: CompiledDocument;
  onOpen?: () => void;
  onRefine?: () => void;
  compact?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState<null | "docx" | "pdf" | "original-pdf">(null);
  const [exportErr, setExportErr] = useState("");
  const [exportInfo, setExportInfo] = useState("");

  async function copyText() {
    await navigator.clipboard.writeText(doc.content);
    setCopied(true);
    setTimeout(() => setCopied(false), 1800);
  }

  async function exportDocx() {
    setExporting("docx");
    setExportErr("");
    setExportInfo("");
    try {
      const res = await fetch("/api/export/docx", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: doc.title, content: doc.content }),
      });
      if (!res.ok) throw new Error("Esportazione DOCX non riuscita.");
      const blob = await res.blob();
      downloadBlob(blob, `${doc.title || "documento"}.docx`);
    } catch (e) {
      setExportErr(e instanceof Error ? e.message : "Errore esportazione.");
    } finally {
      setExporting(null);
    }
  }

  async function exportPdf() {
    setExporting("pdf");
    setExportErr("");
    setExportInfo("");
    try {
      const res = await fetch("/api/export/pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ title: doc.title, content: doc.content }),
      });
      if (!res.ok) throw new Error("Esportazione PDF non riuscita.");
      const blob = await res.blob();
      downloadBlob(blob, `${doc.title || "documento"}.pdf`);
    } catch (e) {
      setExportErr(e instanceof Error ? e.message : "Errore esportazione PDF.");
    } finally {
      setExporting(null);
    }
  }

  async function exportOriginalPdf() {
    if (!doc.templateId) return;
    setExporting("original-pdf");
    setExportErr("");
    setExportInfo("");
    try {
      const res = await fetch("/api/export/fill-template-pdf", {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          template_id: doc.templateId,
          example_id: doc.sourcePdfExampleId ?? null,
          title: doc.title,
          content: doc.content,
          compiled_fields: doc.compiledFields || [],
        }),
      });
      if (!res.ok) {
        const msg = await res.json().catch(() => null);
        throw new Error(
          msg && typeof msg.detail === "string"
            ? msg.detail
            : "Compilazione del PDF originale non riuscita.",
        );
      }
      const filledCount = Number(res.headers.get("X-Filled-Count") || "0");
      const blob = await res.blob();
      downloadBlob(blob, `${doc.title || "documento"}_compilato.pdf`);
      setExportInfo(
        filledCount > 0
          ? `PDF originale compilato (${filledCount} campi inseriti).`
          : "PDF originale esportato.",
      );
    } catch (e) {
      setExportErr(e instanceof Error ? e.message : "Errore compilazione PDF originale.");
    } finally {
      setExporting(null);
    }
  }

  const compiledCount = doc.compiledFields?.length || 0;
  const missingCount = doc.missingFields?.length || 0;
  const canFillOriginalPdf = Boolean(doc.templateId && doc.sourcePdfExampleId);

  return (
    <section className={`doc-card${compact ? " doc-card-docked" : ""}`}>
      <div className="doc-card-head">
        <div className="data-card-title">
          <FileCheck2 size={18} />
          <div>
            <strong>{onOpen ? <button type="button" className="document-card-link" onClick={onOpen} aria-label={`Apri bozza ${doc.title}`}>{doc.title}</button> : doc.title}</strong>
            <small>
              {doc.templateName ? `${doc.templateName} · ` : ""}
              {doc.editedAt
                ? "Modificata a mano"
                : compiledCount ? `${compiledCount} campi compilati` : "Bozza"}
              {missingCount > 0 && ` · ${missingCount} da completare`}
            </small>
            {doc.archived && <small className="archive-receipt" title={doc.archived.path}>
              Ultima copia · {doc.archived.folder} / {doc.archived.filename}
            </small>}
          </div>
        </div>
        <div className="data-card-actions">
          <button type="button" className="mini-btn" onClick={() => void copyText()}>
            {copied ? <Check size={13} /> : <Copy size={13} />}
            {copied ? "Copiato" : "Copia"}
          </button>
          <ActionMenu
            label={exporting ? "Esportazione…" : "Esporta"}
            disabled={exporting !== null}
          >
            <button
              type="button"
              role="menuitem"
              className="action-menu-item"
              onClick={() =>
                downloadText(doc.content, `${doc.title || "documento"}.md`, "text/markdown;charset=utf-8")
              }
            >
              <FileText size={14} />
              Markdown (.md)
            </button>
            <button
              type="button"
              role="menuitem"
              className="action-menu-item"
              onClick={() => void exportDocx()}
            >
              <Download size={14} />
              Word (.docx)
            </button>
            <button
              type="button"
              role="menuitem"
              className="action-menu-item"
              onClick={() => void exportPdf()}
            >
              <Download size={14} />
              PDF
            </button>
            {canFillOriginalPdf && (
              <button
                type="button"
                role="menuitem"
                className="action-menu-item"
                title={`Compila i dati sul modulo PDF originale (${doc.sourcePdfName || "PDF"})`}
                onClick={() => void exportOriginalPdf()}
              >
                <FileCheck2 size={14} />
                PDF originale compilato
              </button>
            )}
          </ActionMenu>
          {onRefine && (
            <button type="button" className="mini-btn" onClick={onRefine}>
              <MessageSquarePlus size={13} />
              Affina in chat
            </button>
          )}
        </div>
      </div>

      {exportInfo && <p className="doc-export-info" role="status">{exportInfo}</p>}
      {!compact && missingCount > 0 && (
        <div className="doc-missing-banner">
          Da completare · {doc.missingFields!.join(", ")}
        </div>
      )}
      {exportErr && <p role="alert">{exportErr}</p>}
      {!compact && <div className="doc-preview-body"><DraftMarkdown content={formatDraftLayout(doc.content)} /></div>}
    </section>
  );
}
