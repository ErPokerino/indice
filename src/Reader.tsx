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

export function Reader({
  doc,
  source,
  expanded = false,
}: {
  doc: Doc;
  source: Source | null;
  expanded?: boolean;
}) {
  const [page, setPage] = useState(source?.page || 1);
  const [pageDraft, setPageDraft] = useState(String(source?.page || 1));
  const [zoom, setZoom] = useState(1);
  const [large, setLarge] = useState(false);
  const [parts, setParts] = useState<Source[]>([]);
  const [error, setError] = useState("");
  const box = useRef<HTMLDivElement>(null);
  const pdf = doc.mime === "application/pdf",
    image = doc.mime.startsWith("image/"),
    apiBase = doc.retrievalDocId ? "/retrieval-docs/" + doc.retrievalDocId : "/docs/" + doc.id,
    baseUrl = "/api" + apiBase;
  useEffect(() => {
    setPage(source?.page || 1);
  }, [doc.id, source]);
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
    setParts([]);
    setError("");
    if (pdf || image) return;
    const ctrl = new AbortController();
    api<Source[]>(
      apiBase + "/passages",
      "GET",
      undefined,
      ctrl.signal,
    )
      .then(setParts)
      .catch((e) => {
        if (!ctrl.signal.aborted) setError(err(e));
      });
    return () => ctrl.abort();
  }, [apiBase, pdf, image]);
  useEffect(() => {
    const el = box.current?.querySelector<HTMLElement>('[data-active="true"]');
    if (el && box.current) box.current.scrollTop = el.offsetTop - 10;
  }, [parts, source]);
  const body = (
    <>
      <div className={"reader-paper" + (pdf && zoom > 1 ? " zoomed" : "")}>
        {pdf ? (
          <Suspense fallback={<p className="muted">Apertura PDF…</p>}>
            <PdfPage
              key={doc.id}
              id={doc.id}
              page={page}
              source={source}
              url={baseUrl + "/original"}
              zoom={zoom}
            />
          </Suspense>
        ) : image ? (
          <img
            className="source-image"
            src={baseUrl + "/original"}
            alt={doc.name}
          />
        ) : /\.(xlsx|csv)$/i.test(doc.name) && !error ? (
          <SheetView parts={parts} source={source} />
        ) : (
          <div ref={box} className="extract">
            {parts.map((p) => (
              <div data-active={p.id === source?.id} key={p.id}>
                <small>{p.label}</small>
                <p>{p.quote}</p>
              </div>
            ))}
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
            href={baseUrl + "/original"}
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
          <Reader
            doc={doc}
            source={
              source && (!pdf || source.page === page)
                ? source
                : {
                    id: 0,
                    doc: doc.id,
                    name: doc.name,
                    label: "",
                    page,
                    quote: "",
                    rects: [],
                    visual: false,
                  }
            }
            expanded
          />
        </Modal>
      )}
    </>
  );
}
