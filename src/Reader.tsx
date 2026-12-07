import { lazy, Suspense, useEffect, useRef, useState } from "react";
import {
  ChevronLeft,
  ChevronRight,
  ExternalLink,
  Maximize2,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { api, err, type Doc, type Source } from "./types";
import { IconButton, Modal } from "./ui";
import { SheetView } from "./SheetView";
const PdfPage = lazy(() => import("./PdfPage"));

function CitationExcerpt({ source, original }: { source: Source; original?: string }) {
  return <section className="citation-excerpt" aria-label="Passaggio citato">
    <strong>{source.name} · {source.label}</strong>
    {source.quote ? <blockquote>{source.quote}</blockquote> : <p>Fonte visiva. Verifica la pagina originale.</p>}
    {original && <a className="text-btn" href={original} target="_blank" rel="noreferrer">Apri originale <ExternalLink size={14} /></a>}
  </section>;
}

export function Reader({ doc, source }: { doc: Doc; source: Source | null }) {
  if (doc.retrievalDocId && source) {
    return <RetrievalCitation key={doc.id + ":" + (source.digest ?? "legacy")} doc={doc} source={source} />;
  }
  return <DocumentReader doc={doc} source={source} />;
}

function RetrievalCitation({ doc, source }: { doc: Doc; source: Source }) {
  type Version = { matches: boolean; indexed: boolean; available: boolean };
  const [version, setVersion] = useState<Version | null>(null);
  const [issue, setIssue] = useState("");
  const base = "/retrieval-docs/" + doc.retrievalDocId;
  const suffix = source.digest ? "?digest=" + encodeURIComponent(source.digest) : "";
  useEffect(() => {
    if (!suffix) return;
    const ctrl = new AbortController();
    setVersion(null);
    setIssue("");
    api<Version>(base + "/version" + suffix, "GET", undefined, ctrl.signal)
      .then(setVersion).catch((e) => { if (!ctrl.signal.aborted) setIssue(err(e)); });
    return () => ctrl.abort();
  }, [base, suffix, source]);
  if (version?.matches && version.indexed) return <DocumentReader doc={doc} source={source} version={suffix} />;
  if (suffix && !version && !issue) return <p role="status">Verifica della versione citata…</p>;
  return <div className="citation-version">
    <p role="status">{issue || (!suffix ? "Questa citazione è precedente al controllo di versione."
      : version?.matches ? "L’indice della cartella si riferisce a una versione diversa."
      : "Il file sul disco è cambiato o non è più disponibile.")}</p>
    <CitationExcerpt source={source} />
    {version?.matches || source.copyDocId ? <a className="outline" target="_blank" rel="noreferrer"
      href={version?.matches ? "/api" + base + "/original" + suffix : "/api/docs/" + source.copyDocId + "/original"}>
      Apri versione citata</a> : (version?.available || !suffix) && <a className="outline" target="_blank" rel="noreferrer" href={"/api" + base + "/original"}>Apri file attuale</a>}
  </div>;
}

function DocumentReader({
  doc,
  source,
  expanded = false,
  version = "",
  initialPage,
}: {
  doc: Doc;
  source: Source | null;
  expanded?: boolean;
  version?: string;
  initialPage?: number;
}) {
  const [page, setPage] = useState(source?.page || initialPage || 1);
  const [pageDraft, setPageDraft] = useState(String(source?.page || initialPage || 1));
  const [zoom, setZoom] = useState(1);
  const [large, setLarge] = useState(false);
  const [parts, setParts] = useState<Source[] | null>(null);
  const [error, setError] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const pdf = doc.mime === "application/pdf",
    image = doc.mime.startsWith("image/"),
    apiBase = doc.retrievalDocId ? "/retrieval-docs/" + doc.retrievalDocId : "/docs/" + doc.id,
    baseUrl = "/api" + apiBase;
  useEffect(() => {
    if (source?.page) setPage(source.page);
    else if (!expanded) setPage(1);
  }, [doc.id, source, expanded]);
  useEffect(() => {
    setPageDraft(String(page));
  }, [page]);
  useEffect(() => {
    setZoom(1);
  }, [doc.id]);

  function goToPage(value: string) {
    const requested = Number.parseInt(value, 10);
    if (!Number.isFinite(requested)) {
      setPageDraft(String(page));
      return;
    }
    setPage(Math.min(doc.pages, Math.max(1, requested)));
  }
  useEffect(() => {
    setParts(null);
    setError("");
    if (pdf || image) return;
    const ctrl = new AbortController();
    api<Source[]>(
      apiBase + "/passages" + version,
      "GET",
      undefined,
      ctrl.signal,
    )
      .then(setParts)
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(err(e));
      });
    return () => ctrl.abort();
  }, [apiBase, pdf, image, version]);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (el && box.current) box.current.scrollTop = el.offsetTop - 10;
  }, [parts, source]);
  const body = (
    <>
      {source && !expanded && <div className="mobile-source-excerpt">
        <CitationExcerpt source={source} original={baseUrl + "/original" + version + (pdf && source.page ? "#page=" + source.page : "")} />
      </div>}
      <div className={"reader-paper" + (pdf && zoom > 1 ? " zoomed" : "")}>
        {pdf ? (
          <Suspense fallback={<p className="muted">Apertura PDF…</p>}>
            <PdfPage
              key={doc.id}
              id={doc.id}
              page={page}
              source={source}
              url={baseUrl + "/original" + version}
              zoom={zoom}
            />
          </Suspense>
        ) : image ? (
          <img
            className="source-image"
            src={baseUrl + "/original" + version}
            alt={doc.name}
          />
        ) : !parts && !error ? (
          <p role="status">Apertura del documento…</p>
        ) : parts && /\.(xlsx|csv)$/i.test(doc.name) && !doc.retrievalDocId ? (
          <SheetView parts={parts} source={source} />
        ) : (
          <div ref={box} className="extract">
            {parts?.map((p) => (
              <div data-active={Boolean(source && (p.id === source.id || (doc.retrievalDocId && p.page === source.page)))} key={p.id}>
                <small>{p.label}</small>
                <p>{p.quote}</p>
              </div>
            ))}
            {parts?.length === 0 && <p>Il documento non contiene testo estraibile.</p>}
            {error && <p role="alert">{error}</p>}
          </div>
        )}
      </div>
      <div className="reader-controls">
        {pdf ? (
          <span className="reader-page-jump">
            Pagina
            <input
              type="number"
              min={1}
              max={doc.pages}
              inputMode="numeric"
              aria-label={"Vai alla pagina, da 1 a " + doc.pages}
              value={pageDraft}
              onChange={(e) => setPageDraft(e.target.value)}
              onBlur={(e) => goToPage(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter") {
                  e.preventDefault();
                  goToPage(e.currentTarget.value);
                }
              }}
            />
            di {doc.pages}
          </span>
        ) : (
          <span>{image ? "Immagine originale" : "Contenuto estratto"}</span>
        )}
        <div>
          {pdf && (
            <>
              <IconButton
                label="Riduci lo zoom"
                disabled={zoom <= 1}
                onClick={() => setZoom((z) => Math.max(1, Math.round((z - 0.25) * 100) / 100))}
              >
                <ZoomOut />
              </IconButton>
              <button
                type="button"
                className="reader-zoom-value"
                title="Ripristina lo zoom"
                aria-label={"Zoom al " + Math.round(zoom * 100) + " per cento, clicca per ripristinare"}
                onClick={() => setZoom(1)}
              >
                {Math.round(zoom * 100)}%
              </button>
              <IconButton
                label="Aumenta lo zoom"
                disabled={zoom >= 3}
                onClick={() => setZoom((z) => Math.min(3, Math.round((z + 0.25) * 100) / 100))}
              >
                <ZoomIn />
              </IconButton>
              <IconButton
                label="Pagina precedente"
                disabled={page <= 1}
                onClick={() => setPage((n) => n - 1)}
              >
                <ChevronLeft />
              </IconButton>
              <IconButton
                label="Pagina successiva"
                disabled={page >= doc.pages}
                onClick={() => setPage((n) => n + 1)}
              >
                <ChevronRight />
              </IconButton>
            </>
          )}
          {!expanded && (
            <IconButton
              label="Ingrandisci documento"
              onClick={() => setLarge(true)}
            >
              <Maximize2 />
            </IconButton>
          )}
          <a
            className="icon-btn"
            href={baseUrl + "/original" + version}
            target="_blank"
            rel="noreferrer"
            aria-label="Apri originale"
            title="Apri originale"
          >
            <ExternalLink />
          </a>
        </div>
      </div>
      {(doc.visualPages.includes(page) || image) && (
        <p className="muted">Questa fonte richiede verifica visiva.</p>
      )}
    </>
  );
  return (
    <>
      {large ? (
        <p className="muted reader-paused">Documento aperto nella finestra ingrandita.</p>
      ) : (
        body
      )}
      {large && (
        <Modal title={doc.name} wide onClose={() => setLarge(false)}>
          <DocumentReader
            doc={doc}
            version={version}
            initialPage={page}
            source={source && (!pdf || source.page === page) ? source : null}
            expanded
          />
        </Modal>
      )}
    </>
  );
}
