import { useEffect, useId, useRef, useState } from "react";
import { EditorContent, useEditor } from "@tiptap/react";
import { Extension } from "@tiptap/core";
import { Plugin } from "@tiptap/pm/state";
import { Decoration, DecorationSet } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { Markdown } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import { Image } from "@tiptap/extension-image";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import { Bold, Check, Code2, Copy, FileText, FolderCheck, FolderInput, Heading2, Heading3, Italic, List, ListOrdered, MessageSquarePlus, Quote, Redo2, Strikethrough, Undo2 } from "lucide-react";
import { DraftExportMenu } from "./DataViews";
import { formatDraftLayout } from "./DraftLayout";
import { err, type ArchiveDestination, type CompiledDocument, type Folder } from "./types";
import { ArchiveDialog } from "./ArchiveDialog";

export type DraftValue = Pick<CompiledDocument, "title" | "content">;

const Extensions = [
  StarterKit.configure({ link: { openOnClick: false }, underline: false }),
  Markdown.configure({ markedOptions: { gfm: true } }),
  TableKit,
  TaskList,
  TaskItem.configure({ nested: true }),
  Image.extend({
    renderHTML({ node }) {
      return ["span", { class: "draft-image-label", role: "img", "aria-label": node.attrs.alt || "Immagine" }, node.attrs.alt || "Immagine"];
    },
  }),
  Extension.create({
    name: "draftFields",
    addProseMirrorPlugins() {
      return [new Plugin({ props: {
        decorations({ doc }) {
          const marks: Decoration[] = [];
          doc.descendants((node, position) => {
            if (!node.text || node.marks.some((mark) => mark.type.name === "code")) return;
            for (const match of node.text.matchAll(/\[DA COMPLETARE:[^\]\n]+\]/g)) {
              const start = position + match.index;
              marks.push(Decoration.inline(start, start + match[0].length, { class: "draft-field" }));
            }
          });
          return DecorationSet.create(doc, marks);
        },
      } })];
    },
  }),
];

function VisualDraft({ content, onChange }: { content: string; onChange: (content: string) => void }) {
  const original = useRef(content);
  const editor = useEditor({
    extensions: Extensions,
    content: formatDraftLayout(original.current),
    contentType: "markdown",
    shouldRerenderOnTransaction: true,
    editorProps: { attributes: { role: "textbox", "aria-label": "Testo della bozza", "aria-multiline": "true", spellcheck: "true" } },
    onUpdate({ editor }) {
      const value = editor.getMarkdown();
      onChange(editor.isEmpty ? "" : value);
    },
  });

  if (!editor) return null;
  const headings: { position: number; label: string }[] = [];
  editor.state.doc.descendants((node, position) => {
    if (node.type.name === "heading" && node.textContent.trim()) headings.push({ position: position + 1, label: node.textContent });
  });
  const actions = [
    { label: "Grassetto", icon: Bold, active: editor.isActive("bold"), run: () => editor.chain().focus().toggleBold().run() },
    { label: "Corsivo", icon: Italic, active: editor.isActive("italic"), run: () => editor.chain().focus().toggleItalic().run() },
    { label: "Barrato", icon: Strikethrough, active: editor.isActive("strike"), run: () => editor.chain().focus().toggleStrike().run() },
    { label: "Titolo", icon: Heading2, active: editor.isActive("heading", { level: 2 }), run: () => editor.chain().focus().toggleHeading({ level: 2 }).run() },
    { label: "Sottotitolo", icon: Heading3, active: editor.isActive("heading", { level: 3 }), run: () => editor.chain().focus().toggleHeading({ level: 3 }).run() },
    { label: "Elenco puntato", icon: List, active: editor.isActive("bulletList"), run: () => editor.chain().focus().toggleBulletList().run() },
    { label: "Elenco numerato", icon: ListOrdered, active: editor.isActive("orderedList"), run: () => editor.chain().focus().toggleOrderedList().run() },
    { label: "Citazione", icon: Quote, active: editor.isActive("blockquote"), run: () => editor.chain().focus().toggleBlockquote().run() },
    { label: "Annulla ultima modifica", icon: Undo2, unavailable: !editor.can().undo(), run: () => editor.chain().focus().undo().run() },
    { label: "Ripeti ultima modifica", icon: Redo2, unavailable: !editor.can().redo(), run: () => editor.chain().focus().redo().run() },
  ];

  return <>
    <div className="document-format" role="group" aria-label="Formattazione della bozza">
      <div className="document-format-actions">
        {actions.map(({ label, icon: Icon, active, unavailable, run }) => (
          <button type="button" key={label} title={label} aria-label={label} aria-pressed={active} disabled={unavailable}
            onMouseDown={(event) => event.preventDefault()} onClick={run}><Icon size={16} /></button>
        ))}
      </div>
      {headings.length > 1 && (
        <select aria-label="Vai a sezione" className="document-outline" value="" onChange={(event) => {
          if (event.target.value) editor.chain().focus().setTextSelection(Number(event.target.value)).scrollIntoView().run();
        }}>
          <option value="">Vai a sezione</option>
          {headings.map(({ label, position }) => <option key={position} value={position}>{label}</option>)}
        </select>
      )}
    </div>
    <div className="document-scroll">
      <EditorContent editor={editor} className="document-paper" />
    </div>
  </>;
}

export function DocumentWorkspace({ document, initial, change, save, refine, blocked, focused, folders, matterName }: {
  document: CompiledDocument;
  initial: DraftValue;
  change: (value: DraftValue) => void;
  save: (value: DraftValue, archive?: ArchiveDestination) => Promise<DraftValue>;
  folders: Folder[];
  matterName: string;
  refine: () => void;
  blocked: boolean;
  focused: boolean;
}) {
  const [value, setValue] = useState(initial);
  const [mode, setMode] = useState<"visual" | "markdown">("visual");
  const [issue, setIssue] = useState("");
  const [exportInfo, setExportInfo] = useState("");
  const [copyState, setCopyState] = useState<"ready" | "copied" | "failed">("ready");
  const copyTimer = useRef<number | null>(null);
  const [saving, setSaving] = useState(false);
  const [archiving, setArchiving] = useState(false);
  const titleId = useId();
  const title = value.title.trim().replace(/\s+/g, " ");
  const changed = title !== document.title || value.content !== document.content;
  const tooLong = value.content.length > 300000;

  useEffect(() => () => {
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
  }, []);

  function update(next: DraftValue) {
    setValue(next);
    change(next);
  }

  async function copyDraft() {
    try {
      await navigator.clipboard.writeText(value.content);
      setCopyState("copied");
    } catch {
      setCopyState("failed");
    }
    if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
    copyTimer.current = window.setTimeout(() => setCopyState("ready"), 1800);
  }

  async function commit() {
    if (!title || !value.content.trim() || tooLong || !changed || saving || blocked) return;
    setSaving(true);
    setIssue("");
    try {
      const saved = await save({ title, content: value.content });
      setValue(saved);
    } catch (error) {
      setIssue(err(error));
    } finally {
      setSaving(false);
    }
  }

  return (
    <><form className="document-workspace" onSubmit={(event) => { event.preventDefault(); void commit(); }}>
      <div className="document-controls">
        <div className="document-controls-top">
          <label htmlFor={titleId}>Titolo della bozza</label>
          <div className="document-mode" role="group" aria-label="Visualizzazione bozza">
            <button type="button" aria-label="Editor visuale" title="Editor visuale" aria-pressed={mode === "visual"} onClick={() => setMode("visual")}><FileText size={14} /> Visuale</button>
            <button type="button" aria-label="Sorgente Markdown" title="Sorgente Markdown" aria-pressed={mode === "markdown"} onClick={() => setMode("markdown")}><Code2 size={14} /> Markdown</button>
          </div>
        </div>
        <input id={titleId} value={value.title} maxLength={200} onChange={(event) => update({ ...value, title: event.target.value })} readOnly={saving} />
      </div>
      <fieldset className="document-content" disabled={saving} inert={saving}>
        {mode === "visual" ? <VisualDraft content={value.content} onChange={(content) => update({ ...value, content })} /> : (
          <div className="document-scroll">
            <textarea className="document-source" aria-label="Sorgente Markdown" spellCheck={false} value={value.content}
              maxLength={300000} onChange={(event) => update({ ...value, content: event.target.value })} />
          </div>
        )}
      </fieldset>
      <footer className="document-footer">
        <div className="document-status" role={issue || tooLong ? "alert" : "status"}>
          {issue || (tooLong ? "La bozza supera 300.000 caratteri." : exportInfo || (changed ? "Modifiche da salvare" : "Bozza salvata in chat"))}
          {document.archived && <span className="archive-receipt" title={document.archived.path}>
            <FolderCheck size={14} /> Ultima copia · {document.archived.folder} / {document.archived.filename}
          </span>}
        </div>
        <button type="button" className="mini-btn" onClick={() => void copyDraft()} disabled={!value.content.trim()}>
          {copyState === "copied" ? <Check size={13} /> : <Copy size={13} />}
          {copyState === "copied" ? "Copiato" : copyState === "failed" ? "Copia non riuscita" : "Copia"}
        </button>
        <DraftExportMenu
          doc={{
            title: title || document.title,
            content: value.content,
            templateId: document.templateId,
            sourcePdfExampleId: document.sourcePdfExampleId,
            sourcePdfName: document.sourcePdfName,
            compiledFields: changed ? [] : document.compiledFields,
          }}
          disabled={blocked || saving || tooLong}
          onInfo={setExportInfo}
          onError={setIssue}
        />
        <button type="button" className="mini-btn" onClick={refine} aria-pressed={focused} disabled={blocked || !title || !value.content.trim() || tooLong}>
          <MessageSquarePlus size={15} /> Affina in chat
        </button>
        {changed && <button type="submit" className="mini-btn" disabled={blocked || saving || !title || !value.content.trim() || tooLong}>
          {saving ? "Salvataggio…" : "Salva in chat"}
        </button>}
        <button type="button" className="primary" disabled={blocked || saving || !title || !value.content.trim() || tooLong}
          onClick={() => setArchiving(true)}><FolderInput size={15} /> Archivia con nome…
        </button>
      </footer>
    </form>
    {archiving && <ArchiveDialog title={title} folders={folders} matterName={matterName} lastFolder={document.archived?.folderId}
      close={() => setArchiving(false)} save={async (destination) => {
        const saved = await save({ title, content: value.content }, destination);
        setValue(saved);
        setIssue("");
      }} />}
    </>
  );
}
