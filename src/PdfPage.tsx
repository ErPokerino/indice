import { useEffect, useRef, useState } from "react";
import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import worker from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import type { Source } from "./types";
GlobalWorkerOptions.workerSrc = worker;

export default function PdfPage({
  id,
  page,
  source,
  url,
  zoom = 1,
}: {
  id: number;
  page: number;
  source?: Source | null;
  url?: string;
  zoom?: number;
}) {
  const originalUrl = url || "/api/docs/" + id + "/original";
  const canvas = useRef<HTMLCanvasElement>(null);
  const [pdf, setPdf] = useState<PDFDocumentProxy>();
  const [ratio, setRatio] = useState(400 / 505);
  const [issue, setIssue] = useState("");
  const [rendered, setRendered] = useState(false);
  useEffect(() => {
    let active = true;
    setPdf(undefined);
    setIssue("");
    const assets = import.meta.env.DEV
      ? "/node_modules/pdfjs-dist/"
      : "/pdfjs/";
    const task = getDocument({
      url: originalUrl,
      useSystemFonts: true,
      cMapUrl: assets + "cmaps/",
      cMapPacked: true,
      standardFontDataUrl: assets + "standard_fonts/",
      wasmUrl: assets + "wasm/",
      iccUrl: assets + "iccs/",
    });
    task.promise
      .then((doc) => {
        if (active) setPdf(doc);
      })
      .catch(() => {
        if (active) setIssue("Impossibile leggere il PDF.");
      });
    return () => {
      active = false;
      void task.destroy();
    };
  }, [originalUrl]);
  useEffect(() => {
    let active = true;
    let render: RenderTask | undefined;
    setIssue("");
    setRendered(false);
    if (pdf && canvas.current) {
      const el = canvas.current;
      pdf
        .getPage(page)
        .then(async (item) => {
          if (!active) return;
          const frame = item.getViewport({ scale: 1 });
          const width = Math.min(
            3600,
            Math.max(620, el.parentElement?.clientWidth || 0) *
              Math.min(window.devicePixelRatio || 1, 2) *
              zoom,
          );
          const vp = item.getViewport({ scale: width / frame.width });
          el.width = Math.ceil(vp.width);
          el.height = Math.ceil(vp.height);
          setRatio(vp.width / vp.height);
          render = item.render({ canvas: el, viewport: vp });
          await render.promise;
          if (active) setRendered(true);
        })
        .catch(() => {
          if (active) setIssue("Pagina non disponibile.");
        });
    }
    return () => {
      active = false;
      render?.cancel();
    };
  }, [pdf, page, zoom]);
  if (issue)
    return (
      <p role="alert">
        {issue}{" "}
        <a
          href={originalUrl}
          target="_blank"
          rel="noreferrer"
        >
          Apri originale
        </a>
      </p>
    );
  return (
    <div
      className="pdf-page"
      style={zoom === 1 ? { aspectRatio: ratio } : { aspectRatio: ratio, width: zoom * 100 + "%" }}
    >
      <canvas ref={canvas} aria-label={"Documento originale, pagina " + page} />
      {!rendered && <p className="pdf-loading" role="status">Caricamento della pagina…</p>}
      {rendered &&
        source?.page === page &&
        source.rects.map(([x, y, x2, y2], i) => (
          <span
            aria-hidden="true"
            className="highlight"
            key={i}
            style={{
              left: x * 100 + "%",
              top: y * 100 + "%",
              width: (x2 - x) * 100 + "%",
              height: (y2 - y) * 100 + "%",
            }}
          />
        ))}
    </div>
  );
}
