import { useId, useState } from "react";
import { createPortal } from "react-dom";
import { ArrowLeft, ArrowRight, FilePenLine, FolderSearch, Info, Layers, SlidersHorizontal } from "lucide-react";
import { Modal } from "./ui";

export const GUIDE_STORAGE_KEY = "indice.guide.v1";

export function InfoTip({ label, text }: { label: string; text: string }) {
  const id = useId();
  const [position, setPosition] = useState<{ left: number; top: number; width: number; above: boolean } | null>(null);

  function show(anchor: HTMLButtonElement) {
    const rect = anchor.getBoundingClientRect();
    const width = Math.min(270, window.innerWidth - 24);
    const above = window.innerHeight - rect.bottom < 125;
    setPosition({
      left: Math.max(12, Math.min(rect.left, window.innerWidth - width - 12)),
      top: above ? rect.top - 8 : rect.bottom + 8,
      width,
      above,
    });
  }

  return (
    <>
      <button
        type="button"
        className="info-tip"
        aria-label={label}
        aria-describedby={position ? id : undefined}
        onMouseEnter={(event) => show(event.currentTarget)}
        onMouseLeave={(event) => {
          if (document.activeElement !== event.currentTarget) setPosition(null);
        }}
        onFocus={(event) => show(event.currentTarget)}
        onBlur={() => setPosition(null)}
        onKeyDown={(event) => {
          if (event.key === "Escape" && position) {
            event.stopPropagation();
            setPosition(null);
          }
        }}
      >
        <Info size={15} />
      </button>
      {position && createPortal(
        <div
          id={id}
          role="tooltip"
          className="info-bubble"
          data-above={position.above}
          style={{ top: position.top, left: position.left, width: position.width }}
        >
          {text}
        </div>,
        document.body,
      )}
    </>
  );
}

const STEPS = [
  {
    icon: Layers,
    title: "Fonti nel contesto",
    text: "Nel pannello Fonti → Contesto gestisci i file della chat e puoi associare una nota descrittiva a ciascun documento per spiegare all’assistente ruolo, versione o istruzioni utili.",
  },
  {
    icon: FolderSearch,
    title: "Retrieval e Ricerca web",
    text: "Collega cartelle locali in Retrieval (anche con una nota sul loro contenuto per guidare l’agente) ed esplorane i file direttamente. Sotto la chat attivi o disattivi Web e Retrieval.",
  },
  {
    icon: FilePenLine,
    title: "Modelli, Word e PDF originale",
    text: "Crea modelli da file esistenti con l’AI o allegando un fac-simile / PDF di base. Le bozze generate si modificano nell’editor e si esportano in Markdown, Word, PDF o direttamente nel PDF originale.",
  },
  {
    icon: SlidersHorizontal,
    title: "Voce e configurazione",
    text: "Avvia la modalità vocale con un clic, rinomina le conversazioni cliccando sul titolo e personalizza chiave Gemini, modello, livello di pensiero e tema chiaro/scuro in Configurazione.",
  },
];

export function WorkspaceGuide({ close }: { close: () => void }) {
  const [current, setCurrent] = useState(0);
  const step = STEPS[current];
  const Icon = step.icon;
  return (
    <Modal title="Guida rapida" onClose={close}>
      <section
        className="workspace-guide"
        aria-roledescription="carosello"
        aria-label="Guida alla chat"
        onKeyDown={(event) => {
          if (event.key === "ArrowLeft") setCurrent((n) => Math.max(0, n - 1));
          if (event.key === "ArrowRight") setCurrent((n) => Math.min(STEPS.length - 1, n + 1));
        }}
      >
        <div className="guide-slide" role="group" aria-label={`Passaggio ${current + 1} di ${STEPS.length}`} aria-live="polite">
          <span className="guide-mark"><Icon size={24} /></span>
          <h3>{step.title}</h3>
          <p>{step.text}</p>
        </div>
        <div className="guide-pagination" role="group" aria-label="Passaggi della guida">
          {STEPS.map((item, index) => (
            <button
              key={item.title}
              type="button"
              aria-label={item.title}
              aria-current={index === current ? "step" : undefined}
              onClick={() => setCurrent(index)}
            ><span /></button>
          ))}
        </div>
        <footer className="guide-actions">
          <button className="outline" type="button" onClick={close}>Salta</button>
          <div>
            {current > 0 && <button className="outline" type="button" onClick={() => setCurrent(current - 1)} aria-label="Indietro"><ArrowLeft size={16} /></button>}
            <button className="primary" type="button" onClick={() => current === STEPS.length - 1 ? close() : setCurrent(current + 1)}>
              {current === STEPS.length - 1 ? "Fine" : <>Avanti <ArrowRight size={16} /></>}
            </button>
          </div>
        </footer>
      </section>
    </Modal>
  );
}
