import { useRef, useState } from "react";
import { ChevronLeft, FileText, Folder, FolderOpen } from "lucide-react";
import { api, err, type ArchiveDestination, type Folder as MatterFolder } from "./types";
import { Modal } from "./ui";

type Directory = {
  current: string;
  parent: string;
  entries: { name: string; path: string }[];
  files?: { name: string; ext: string; size: number; supported: boolean }[];
  shortcuts: { label: string; path: string }[];
  entriesCount?: number;
  entriesTruncated?: boolean;
};
const defaultFolder = "Documenti della pratica";

export function ArchiveDialog({ title, folders, matterName, lastFolder, save, close }: {
  title: string;
  folders: MatterFolder[];
  matterName: string;
  lastFolder?: number;
  save: (destination: ArchiveDestination) => Promise<void>;
  close: () => void;
}) {
  const available = folders.filter((f) => f.enabled && f.exists);
  const standardAny = folders.find((f) => f.label.toLowerCase() === defaultFolder.toLowerCase());
  const standard = available.find((f) => f.id === standardAny?.id);
  const [choice, setChoice] = useState(
    String(
      available.find((f) => f.id === lastFolder)?.id ??
        standard?.id ??
        (standardAny ? (available[0]?.id ?? "new") : "default"),
    ),
  );
  const [name, setName] = useState(title.replace(/[<>:"/\\|?*]/g, " ").trim().slice(0, 175));
  const [newFolder, setNewFolder] = useState("");
  const [directory, setDirectory] = useState<Directory | null>(null);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState("");
  const request = useRef(crypto.randomUUID());
  const serial = useRef(0);
  const linked = available.find((f) => String(f.id) === choice);
  const destination = linked?.path || (choice === "disk" ? directory?.current :
    [matterName, choice === "new" ? newFolder.trim() : defaultFolder].filter(Boolean).join(" / "));
  const filename = name.trim().replace(/\.docx$/i, "");

  async function browse(path: string) {
    const token = ++serial.current;
    setLoading(true);
    setError("");
    try {
      const data = await api<Directory>("/fs/browse?path=" + encodeURIComponent(path));
      if (serial.current === token) setDirectory(data);
    } catch (e) {
      if (serial.current === token) setError(err(e));
    } finally {
      if (serial.current === token) setLoading(false);
    }
  }

  async function submit(event: React.FormEvent) {
    event.preventDefault();
    if (busy || !filename || (choice === "new" && !newFolder.trim()) || (choice === "disk" && !directory?.current)) return;
    setBusy(true);
    setError("");
    try {
      await save({ filename, request: request.current, folder_id: linked?.id,
        new_folder: choice === "new" ? newFolder.trim() : undefined,
        directory: choice === "disk" ? directory?.current : undefined });
      close();
    } catch (e) { setError(err(e)); }
    finally { setBusy(false); }
  }

  return <Modal className="archive-dialog form-dialog" title="Archivia con nome" icon={<FolderOpen size={20} />}
    description="Salva la bozza in chat e archivia una copia Word nella cartella Retrieval selezionata." onClose={() => { if (!busy) close(); }}>
    <form onSubmit={submit}>
      <fieldset disabled={busy}>
        <label>Nome del file
          <span className="filename-field"><input data-dialog-focus required maxLength={185} value={name} onChange={(e) => setName(e.target.value)} /><span aria-hidden="true">.docx</span></span>
        </label>
        <label>Cartella di destinazione
          <select value={choice} onChange={(e) => {
            setChoice(e.target.value); setError("");
            if (e.target.value === "disk" && !directory) void browse("");
          }}>
            {!standardAny && <option value="default">{defaultFolder}</option>}
            {available.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
            <option value="new">Crea una cartella nella pratica…</option>
            <option value="disk">Sfoglia il computer…</option>
          </select>
        </label>
        {standardAny && !standard && (
          <p className="muted compact">
            La cartella «Documenti della pratica» è in pausa o non disponibile: riattivala in Area Retrieval oppure scegli un’altra destinazione.
          </p>
        )}
        {choice === "new" && <label>Nome della nuova cartella
          <input required maxLength={100} value={newFolder} onChange={(e) => setNewFolder(e.target.value)} />
        </label>}
        {choice === "disk" && <div className="archive-browser" aria-label="Cartelle del computer" aria-busy={loading}>
          <div className="archive-browser-top">
            <button type="button" className="icon-btn" aria-label="Cartella superiore" disabled={!directory?.current || loading}
              onClick={() => void browse(directory?.parent || "")}><ChevronLeft size={16} /></button>
            <span>{loading ? "Apertura…" : directory?.current || "Risorse del computer"}</span>
          </div>
          {directory?.shortcuts && directory.shortcuts.length > 0 && (
            <div className="browser-shortcuts">
              {directory.shortcuts.map((s) => (
                <button type="button" key={s.path} className="mini-btn" disabled={loading} onClick={() => void browse(s.path)}>
                  {s.label}
                </button>
              ))}
            </div>
          )}
          <div className="archive-browser-list">
            {directory?.entries.map((item) =>
              <button type="button" key={item.path} disabled={loading} onClick={() => void browse(item.path)}><Folder size={15} />{item.name}</button>)}
            {directory?.files?.map((file) =>
              <div className="archive-browser-file" key={file.name}><FileText size={14} /><span>{file.name}</span></div>)}
            {directory?.current && !directory.entries.length && !(directory.files?.length) && <small>Cartella vuota</small>}
            {directory?.entriesTruncated && (
              <small role="status">
                Elenco parziale: mostrate {directory.entries.length} cartelle su{" "}
                {directory.entriesCount ?? directory.entries.length}. Apri una sottocartella per
                restringere.
              </small>
            )}
          </div>
        </div>}
        <div className="archive-preview"><FileText size={21} aria-hidden="true" /><div>
          <small>{destination || "Seleziona la cartella"}</small><strong>{filename || "Nome del file"}.docx</strong>
        </div></div>
      </fieldset>
      {error && (
        <p role="alert">
          {error}{" "}
          {choice === "disk" && (
            <button type="button" className="text-btn" disabled={loading} onClick={() => void browse(directory?.current || "")}>
              Riprova
            </button>
          )}
        </p>
      )}
      <footer className="actions">
        <button type="button" className="outline" onClick={close} disabled={busy}>Annulla</button>
        <button className="primary" type="submit" disabled={busy || !filename || (choice === "disk" && (loading || !directory?.current)) || (choice === "new" && !newFolder.trim())}>
          {busy ? "Archiviazione…" : "Archivia documento"}
        </button>
      </footer>
    </form>
  </Modal>;
}
