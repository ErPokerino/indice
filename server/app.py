import asyncio
import hashlib
import json
import logging
import queue
import re
import sqlite3
from contextlib import aclosing, asynccontextmanager
from datetime import datetime, timezone
from pathlib import Path
from typing import Literal
from urllib.parse import quote, urlparse
from uuid import uuid4

import httpx
from fastapi import FastAPI, Form, HTTPException, Request, UploadFile, WebSocket
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field
from starlette.concurrency import run_in_threadpool
from starlette.middleware.trustedhost import TrustedHostMiddleware

from . import gemini, orchestrator, pdf_filler, retrieval, template_builder, web_search
from .assistant import answer_events, prepare
from .archive import ArchiveDestination, archive_copy
from .live_voice import live_call
from .demo import initialize
from .documents import (
    browse_directories,
    delete_doc,
    export_markdown_to_docx,
    export_markdown_to_pdf,
    extract_plain_text,
    ingest,
    sync_folder,
)
from .search import public
from .store import (
    LEVELS,
    MODELS,
    ROOT,
    TOOLS,
    cleanup_orphan_files,
    data_dir,
    db,
    dump,
    key,
    new_session,
    normalize_config,
    public_key_info,
    rows,
    save_api_key,
    settings,
)


@asynccontextmanager
async def lifespan(app):
    initialize()
    retrieval.schedule_pending_folders()
    try:
        yield
    finally:
        retrieval.stop_all_indexing()


app = FastAPI(title="Indice", lifespan=lifespan, docs_url=None, redoc_url=None)
logger = logging.getLogger(__name__)
app.add_middleware(
    TrustedHostMiddleware,
    allowed_hosts=["localhost", "127.0.0.1", "[::1]", "testserver"],
)


@app.middleware("http")
async def local_writes(request: Request, call_next):
    origin = request.headers.get("origin")
    if (
        request.method not in ("GET", "HEAD", "OPTIONS")
        and origin
        and urlparse(origin).hostname not in ("localhost", "127.0.0.1", "::1")
    ):
        return JSONResponse({"detail": "Origine non autorizzata."}, status_code=403)
    return await call_next(request)


class Name(BaseModel):
    name: str = Field(min_length=1, max_length=160, pattern=r"\S")


class Prefs(BaseModel):
    model: Literal["gemini-4-hydrogen", "gemini-4-neon"]
    level: Literal["low", "medium", "high", "xhigh"]


class EditSession(Prefs):
    selected: list[int]
    revision: int
    disabled_tools: list[Literal["web", "retrieval"]] | None = None


class EditTitle(Name):
    revision: int


class DocumentText(BaseModel):
    title: str = Field(min_length=1, max_length=200, pattern=r"\S")
    content: str = Field(min_length=1, max_length=300000, pattern=r"\S")


class EditDocument(DocumentText):
    revision: int
    archive: ArchiveDestination | None = None


class DraftContext(DocumentText):
    turn_id: int = Field(gt=0)


class Config(Prefs):
    prompt: str = Field(min_length=1, max_length=40000)
    tools: list[Literal["retrieval", "web"]]
    version: int


class ApiKeyPayload(BaseModel):
    apiKey: str = Field(default="", max_length=500)


class CustomAttr(BaseModel):
    key: str = Field(min_length=1, max_length=120)
    value: str = Field(default="", max_length=500)


class Template(Name):
    purpose: str = ""
    sections: str = ""
    fields: str = ""
    instructions: str = ""
    category: str = "Generale"
    tone: str = ""
    audience: str = ""
    jurisdiction: str = ""
    output_format: str = ""
    clause_rules: str = ""
    custom_attrs: list[CustomAttr] = Field(default_factory=list)
    version: int = 0


class Draft(BaseModel):
    question: str = Field(default="", max_length=100000)
    template: int | None = None
    field_values: dict[str, str] = Field(default_factory=dict)
    draft_context: DraftContext | None = None


class Send(Draft):
    nonce: str = Field(min_length=8, max_length=120)
    revision: int
    reviewed_web_query: str | None = Field(default=None, min_length=1, max_length=300, pattern=r"\S")


class FolderCreate(BaseModel):
    path: str = Field(min_length=1, max_length=1000, pattern=r"\S")
    label: str = Field(default="", max_length=160)
    note: str = Field(default="", max_length=1000)
    recursive: bool = True
    enabled: bool = True


class FolderUpdate(BaseModel):
    label: str | None = Field(default=None, max_length=160)
    note: str | None = Field(default=None, max_length=1000)
    recursive: bool | None = None
    enabled: bool | None = None


class DocUpdate(BaseModel):
    note: str = Field(default="", max_length=1000)


class DocxExport(BaseModel):
    title: str = Field(default="Documento legale", max_length=200)
    content: str = Field(min_length=1, max_length=300000)


class FillTemplatePdfExport(BaseModel):
    template_id: int
    example_id: int | None = None
    title: str = Field(default="Documento compilato", max_length=200)
    content: str = Field(min_length=1, max_length=300000)
    compiled_fields: list[dict] = Field(default_factory=list)


def must(con, table, i):
    r = con.execute(f"SELECT * FROM {table} WHERE id=?", (i,)).fetchone()
    if not r:
        raise HTTPException(404, "Elemento non trovato.")
    return dict(r)


def conversation_title(value):
    first = value.strip().splitlines()[0] if value and value.strip() else ""
    first = re.sub(r"^#{1,6}\s+", "", first).strip(" *")
    if not first or re.fullmatch(r"(?:ciao|salve|buongiorno|buonasera)[.!?]*", first, re.I):
        return "Nuova conversazione"
    return first[:65]


def default_selection(con, matter):
    return [
        r[0]
        for r in con.execute(
            "SELECT id FROM docs WHERE matter=? AND folder_id IS NULL ORDER BY id",
            (matter,),
        ).fetchall()
    ]


def prune_cached_files(filenames):
    if filenames:
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            cleanup_orphan_files(con, filenames)


def _clear_ai_caches():
    orchestrator.interpret.cache_clear()
    gemini.input_limit.cache_clear()
    gemini.uploaded_uri.cache_clear()


def _serialize_template(con, r: dict) -> dict:
    out = dict(r)
    try:
        out["custom_attrs"] = json.loads(out.get("custom_attrs") or "[]")
    except ValueError:
        out["custom_attrs"] = []
    exs = rows(
        con,
        "SELECT id, name, mime, notes, extracted_text FROM template_examples WHERE template_id=? ORDER BY id",
        (out["id"],),
    )
    out["examples"] = [
        {
            "id": e["id"],
            "name": e["name"],
            "mime": e["mime"],
            "notes": e["notes"],
            "preview": e["extracted_text"][:280],
            "length": len(e["extracted_text"]),
        }
        for e in exs
    ]
    return out


def _serialize_folder(r: dict) -> dict:
    p = Path(r["path"])
    progress = retrieval.index_progress(r["id"])
    return {
        "id": r["id"],
        "matter": r["matter"],
        "label": r["label"],
        "path": r["path"],
        "recursive": bool(r["recursive"]),
        "enabled": bool(r["enabled"]),
        "lastSync": r["last_sync"],
        "fileCount": r["file_count"],
        "exists": p.exists() and p.is_dir(),
        "indexStatus": r.get("index_status") or "idle",
        "indexedFiles": int(r.get("indexed_files") or 0),
        "indexedPages": int(r.get("indexed_pages") or 0),
        "indexError": r.get("index_error") or "",
        "note": r.get("note") or "",
        # Avanzamento vivo: presente solo mentre il worker sta esaminando i file.
        "indexProgress": (
            {"done": progress[0], "total": progress[1]} if progress else None
        ),
    }


@app.get("/api/studio")
def studio():
    with db() as con:
        matters_raw = rows(con, "SELECT * FROM matters ORDER BY id")
        matters = []
        for m in matters_raw:
            mid = m["id"]
            matters.append(
                {
                    **m,
                    "docCount": con.execute(
                        "SELECT COUNT(*) FROM docs WHERE matter=? AND folder_id IS NULL", (mid,)
                    ).fetchone()[0],
                    "sessionCount": con.execute(
                        "SELECT COUNT(*) FROM sessions WHERE matter=?", (mid,)
                    ).fetchone()[0],
                    "folderCount": con.execute(
                        "SELECT COUNT(*) FROM matter_folders WHERE matter=?", (mid,)
                    ).fetchone()[0],
                }
            )
        templates = [
            _serialize_template(con, t)
            for t in rows(con, "SELECT * FROM templates ORDER BY name")
        ]
        return {
            "matters": matters,
            "sessions": [
                {
                    "id": row["id"], "matter": row["matter"],
                    "title": row["title"] if row["title_custom"] else conversation_title(row["title"]),
                }
                for row in rows(con, "SELECT id,matter,title,title_custom FROM sessions ORDER BY id DESC")
            ],
            "settings": settings(con),
            "templates": templates,
            "online": bool(key()),
            "apiKey": public_key_info(),
            "webSearch": web_search.status(),
            "models": MODELS,
            "levels": LEVELS,
            "tools": TOOLS,
        }


@app.put("/api/config/api-key")
def update_api_key(form: ApiKeyPayload):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        save_api_key(con, form.apiKey)
    _clear_ai_caches()
    return {"online": bool(key()), "apiKey": public_key_info()}


@app.put("/api/config/web-search-key")
def update_web_search_key(form: ApiKeyPayload):
    cleaned = form.apiKey.strip()
    if cleaned and web_search.is_gemini_like_key(cleaned, key("gemini")):
        raise HTTPException(
            400,
            "Hai inserito una chiave Gemini nel campo Tavily. Le chiavi Tavily iniziano con tvly-. "
            "Con Gemini già configurato la ricerca web funziona già tramite Google Search senza chiave Tavily.",
        )
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        save_api_key(con, cleaned, "tavily")
    _clear_ai_caches()
    return {"webSearch": web_search.status()}


@app.post("/api/config/web-search-key/test")
def test_web_search_key(form: ApiKeyPayload):
    return web_search.test_connection(form.apiKey)


@app.post("/api/config/api-key/test")
def test_api_key(form: ApiKeyPayload):
    candidate = form.apiKey.strip() or key()
    if not candidate:
        raise HTTPException(400, "Inserisci una chiave API Gemini per verificare la connessione.")
    try:
        res = httpx.get(
            gemini.BASE + "gemini-4-hydrogen",
            headers={"x-goog-api-key": candidate},
            timeout=20,
        )
    except httpx.RequestError as e:
        raise HTTPException(
            503, "Gemini non raggiungibile. Verifica la connessione internet e riprova."
        ) from e
    if res.is_error:
        if res.status_code in (401, 403):
            raise HTTPException(400, "Chiave Gemini non valida o priva di autorizzazione.")
        raise HTTPException(502, f"Verifica Gemini non riuscita (HTTP {res.status_code}).")
    return {"ok": True, "detail": "Connessione Gemini verificata correttamente."}


@app.post("/api/matters")
def create_matter(form: Name):
    with db() as con:
        m = con.execute(
            "INSERT INTO matters(name) VALUES(?)", (form.name.strip(),)
        ).lastrowid
        return {"id": m, "session": new_session(con, m, "Nuova conversazione")}


@app.delete("/api/matters/{m}")
def delete_matter(m: int):
    with db() as con:
        folder_ids = [r[0] for r in con.execute("SELECT id FROM matter_folders WHERE matter=?", (m,)).fetchall()]
    for fid in folder_ids:
        retrieval.stop_folder_index(fid)
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "matters", m)
        doc_rows = con.execute(
            "SELECT id, file FROM docs WHERE matter=?", (m,)
        ).fetchall()
        files_to_check = [r["file"] for r in doc_rows]
        for dr in doc_rows:
            cids = [
                c[0]
                for c in con.execute(
                    "SELECT id FROM chunks WHERE doc=?", (dr["id"],)
                ).fetchall()
            ]
            for cid in cids:
                con.execute("DELETE FROM search_index WHERE rowid=?", (cid,))
            con.execute("DELETE FROM chunks WHERE doc=?", (dr["id"],))
        con.execute("DELETE FROM docs WHERE matter=?", (m,))
        con.execute(
            "DELETE FROM retrieval_fts WHERE rowid IN "
            "(SELECT p.id FROM retrieval_pages p JOIN retrieval_docs d ON d.id=p.doc_id WHERE d.matter=?)",
            (m,),
        )
        con.execute(
            "DELETE FROM retrieval_pages WHERE doc_id IN (SELECT id FROM retrieval_docs WHERE matter=?)",
            (m,),
        )
        con.execute("DELETE FROM retrieval_docs WHERE matter=?", (m,))
        con.execute("DELETE FROM matter_folders WHERE matter=?", (m,))
        sids = [
            r[0]
            for r in con.execute(
                "SELECT id FROM sessions WHERE matter=?", (m,)
            ).fetchall()
        ]
        for sid in sids:
            con.execute("DELETE FROM turns WHERE session=?", (sid,))
        con.execute("DELETE FROM sessions WHERE matter=?", (m,))
        con.execute("DELETE FROM matters WHERE id=?", (m,))
        next_row = con.execute(
            "SELECT id FROM sessions ORDER BY id DESC LIMIT 1"
        ).fetchone()
    prune_cached_files(files_to_check)
    return {"deleted": m, "nextSession": next_row[0] if next_row else None}


@app.post("/api/matters/{m}/sessions")
def create_session(m: int, form: Name):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "matters", m)
        return {
            "id": new_session(con, m, form.name.strip(), default_selection(con, m))
        }


@app.delete("/api/sessions/{sid}")
def delete_session(sid: int):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        s = must(con, "sessions", sid)
        matter_id = s["matter"]
        con.execute("DELETE FROM turns WHERE session=?", (sid,))
        remaining = con.execute(
            "SELECT id FROM sessions WHERE matter=? AND id<>? ORDER BY id DESC LIMIT 1",
            (matter_id, sid),
        ).fetchone()
        if remaining:
            next_id = remaining[0]
        else:
            next_id = new_session(
                con,
                matter_id,
                "Nuova conversazione",
                default_selection(con, matter_id),
            )
        con.execute("DELETE FROM sessions WHERE id=?", (sid,))
        return {"deleted": sid, "nextSession": next_id}


def session_data(con, sid):
    s = must(con, "sessions", sid)
    if not s.pop("title_custom"):
        s["title"] = conversation_title(s["title"])
    s["selected"] = json.loads(s["selected"])
    s["disabledTools"] = json.loads(s.pop("disabled_tools"))
    s["turns"] = [
        dict(id=r["id"], question=r["request"], **json.loads(r["result"]))
        for r in con.execute("SELECT * FROM turns WHERE session=? ORDER BY id", (sid,))
    ]
    tpl_ids = sorted({
        turn["template"]["id"]
        for turn in s["turns"]
        if isinstance(turn.get("document"), dict)
        and isinstance(turn.get("template"), dict)
        and isinstance(turn["template"].get("id"), int)
    })
    pdf_examples_by_tpl: dict[int, dict] = {}
    if tpl_ids:
        marks = ",".join("?" for _ in tpl_ids)
        for ex in rows(
            con,
            f"""SELECT id, template_id, name
                FROM template_examples
                WHERE template_id IN ({marks}) AND mime='application/pdf' AND file IS NOT NULL
                ORDER BY id DESC""",
            tpl_ids,
        ):
            pdf_examples_by_tpl.setdefault(ex["template_id"], ex)
    for turn in s["turns"]:
        doc_obj = turn.get("document")
        if isinstance(doc_obj, dict) and doc_obj.get("editedAt"):
            doc_obj["compiledFields"] = []
        tpl_obj = turn.get("template")
        if isinstance(doc_obj, dict) and isinstance(tpl_obj, dict):
            tid = tpl_obj.get("id")
            ex = pdf_examples_by_tpl.get(tid) if isinstance(tid, int) else None
            if ex:
                doc_obj["templateId"] = tid
                doc_obj["sourcePdfExampleId"] = ex["id"]
                doc_obj["sourcePdfName"] = ex["name"]
    selected_set = set(s["selected"])
    cited_ids = {
        src["doc"]
        for turn in s["turns"]
        for src in (turn.get("sources") or [])
        if isinstance(src, dict) and isinstance(src.get("doc"), int)
    }
    visible_ids = selected_set | cited_ids
    all_docs = rows(
        con,
        """SELECT d.id, d.name, d.mime, d.pages, d.file,
                  d.folder_id AS folderId, d.rel_path AS relPath,
                  COALESCE(d.note, '') AS note,
                  f.label AS folderLabel,
                  COALESCE(f.enabled, 1) AS folderEnabled
           FROM docs d
           LEFT JOIN matter_folders f ON f.id = d.folder_id
           WHERE d.matter=? ORDER BY d.id""",
        (s["matter"],),
    )
    copies = {doc.pop("file"): doc["id"] for doc in all_docs}
    for turn in s["turns"]:
        for source in turn.get("sources") or []:
            if source.get("retrievalDocId") and source.get("digest"):
                copy_id = copies.get(source["digest"] + Path(source["name"]).suffix.lower())
                if copy_id is not None:
                    source["copyDocId"] = copy_id
    s["docs"] = [d for d in all_docs if d["id"] in visible_ids]
    # Caricati nella pratica ma non nel contesto: restano raggiungibili dall'interfaccia.
    s["detachedDocs"] = [
        {
            "id": d["id"],
            "name": d["name"],
            "mime": d["mime"],
            "pages": d["pages"],
            "note": d["note"],
        }
        for d in all_docs
        if d["folderId"] is None and d["id"] not in selected_set
    ]
    for d in s["docs"]:
        d["folderEnabled"] = bool(d["folderEnabled"])
    visual_pages = rows(
        con,
        "SELECT DISTINCT c.doc,c.page FROM chunks c JOIN docs d ON d.id=c.doc WHERE d.matter=? AND c.visual=1",
        (s["matter"],),
    )
    for doc in s["docs"]:
        doc["visualPages"] = [p["page"] for p in visual_pages if p["doc"] == doc["id"]]
    s["folders"] = [
        _serialize_folder(f)
        for f in rows(
            con,
            "SELECT * FROM matter_folders WHERE matter=? ORDER BY id",
            (s["matter"],),
        )
    ]
    cited_retrieval_ids = sorted({
        -src["doc"]
        for turn in s["turns"]
        for src in (turn.get("sources") or [])
        if isinstance(src, dict) and isinstance(src.get("doc"), int) and src["doc"] < 0
    })
    s["retrievalDocs"] = []
    if cited_retrieval_ids:
        marks = ",".join("?" for _ in cited_retrieval_ids)
        rdoc_rows = rows(
            con,
            f"""SELECT d.*, f.label AS folder_label
                FROM retrieval_docs d
                LEFT JOIN matter_folders f ON f.id = d.folder_id
                WHERE d.matter=? AND d.id IN ({marks}) ORDER BY d.id""",
            [s["matter"], *cited_retrieval_ids],
        )
        vis_rows = rows(
            con,
            f"SELECT doc_id, page FROM retrieval_pages WHERE doc_id IN ({marks}) AND visual=1 ORDER BY page",
            cited_retrieval_ids,
        )
        for rd in rdoc_rows:
            s["retrievalDocs"].append(
                {
                    "id": -rd["id"],
                    "retrievalDocId": rd["id"],
                    "name": rd["name"],
                    "mime": rd["mime"],
                    "pages": max(1, int(rd["pages"] or 1)),
                    "folderId": rd["folder_id"],
                    "folderLabel": rd["folder_label"],
                    "relPath": rd["rel_path"],
                    "folderEnabled": True,
                    "visualPages": [v["page"] for v in vis_rows if v["doc_id"] == rd["id"]],
                }
            )
    return s


@app.get("/api/sessions/{sid}")
def get_session(sid: int):
    with db() as con:
        return session_data(con, sid)


@app.put("/api/sessions/{sid}")
def edit_session(sid: int, form: EditSession):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        s = must(con, "sessions", sid)
        if s["revision"] != form.revision:
            raise HTTPException(409, "La sessione è cambiata. Aggiorna la pagina.")
        valid = {
            r[0]
            for r in con.execute("SELECT id FROM docs WHERE matter=?", (s["matter"],))
        }
        if set(form.selected) - valid:
            raise HTTPException(422, "Documento esterno alla pratica.")
        disabled_tools = s["disabled_tools"]
        if form.disabled_tools is not None:
            disabled_tools = dump(sorted(set(form.disabled_tools)))
        con.execute(
            "UPDATE sessions SET model=?,level=?,selected=?,disabled_tools=?,revision=revision+1 WHERE id=?",
            (form.model, form.level, dump(list(dict.fromkeys(form.selected))), disabled_tools, sid),
        )
        return session_data(con, sid)


@app.patch("/api/sessions/{sid}/title")
def edit_conversation_title(sid: int, form: EditTitle):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        session = must(con, "sessions", sid)
        if session["revision"] != form.revision:
            raise HTTPException(409, "La conversazione è cambiata. Riapri la rinomina.")
        title = " ".join(form.name.split())
        con.execute(
            "UPDATE sessions SET title=?,title_custom=1,revision=revision+1 WHERE id=?",
            (title, sid),
        )
        return session_data(con, sid)


@app.patch("/api/sessions/{sid}/turns/{turn_id}/document")
def edit_turn_document(sid: int, turn_id: int, form: EditDocument):
    archived_folder_id: int | None = None
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        session = must(con, "sessions", sid)
        turn = con.execute(
            "SELECT result FROM turns WHERE id=? AND session=?", (turn_id, sid)
        ).fetchone()
        result = json.loads(turn["result"]) if turn else {}
        document = result.get("document")
        if not isinstance(document, dict):
            raise HTTPException(404, "Bozza non trovata nella conversazione.")
        if form.archive and document.get("archived", {}).get("request") == form.archive.request:
            return session_data(con, sid)
        if session["revision"] != form.revision:
            raise HTTPException(409, "La conversazione è cambiata. Riapri l’editor.")
        if document.get("title") != " ".join(form.title.split()) or document.get("content") != form.content:
            document["editedAt"] = datetime.now(timezone.utc).isoformat(timespec="seconds")
            document["compiledFields"] = []
        document.update(
            title=" ".join(form.title.split()),
            content=form.content,
            missingFields=list(dict.fromkeys(
                value.strip()
                for value in re.findall(r"\[DA COMPLETARE:\s*([^\]\n]+)\]", form.content)
                if value.strip()
            )),
        )
        with archive_copy(con, session["matter"], form.archive, document) as archived:
            if archived:
                archived_folder_id = archived["folderId"]
                document["archived"] = archived
                con.execute("UPDATE sessions SET revision=revision+1 WHERE matter=?", (session["matter"],))
            else:
                con.execute("UPDATE sessions SET revision=revision+1 WHERE id=?", (sid,))
            con.execute("UPDATE turns SET result=? WHERE id=?", (dump(result), turn_id))
            response = session_data(con, sid)
            con.commit()
    if archived_folder_id:
        orchestrator.interpret.cache_clear()
        retrieval.schedule_folder_index(archived_folder_id)
    return response


@app.post("/api/sessions/{sid}/upload")
def upload(sid: int, file: UploadFile, attach: bool = Form(True)):
    raw = file.file.read(32 * 1024 * 1024 + 1)
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        s = must(con, "sessions", sid)
        i = ingest(con, s["matter"], file.filename or "", raw)
        selected = json.loads(s["selected"])
        if attach and i not in selected:
            selected.append(i)
        con.execute(
            "UPDATE sessions SET selected=?,revision=revision+1 WHERE id=?",
            (dump(selected), sid),
        )
        return {"doc": i, "session": session_data(con, sid)}


@app.patch("/api/docs/{i}")
def update_doc(i: int, form: DocUpdate):
    cleaned_note = form.note.strip()
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        d = must(con, "docs", i)
        con.execute("UPDATE docs SET note=? WHERE id=?", (cleaned_note, i))
        con.execute(
            "UPDATE sessions SET revision=revision+1 WHERE matter=?", (d["matter"],)
        )
    orchestrator.interpret.cache_clear()
    return {"id": i, "note": cleaned_note}


@app.delete("/api/docs/{i}")
def remove_doc(i: int):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        d = must(con, "docs", i)
        filename = delete_doc(con, i)
        if d["folder_id"]:
            count = con.execute(
                "SELECT COUNT(*) FROM docs WHERE folder_id=?", (d["folder_id"],)
            ).fetchone()[0]
            con.execute(
                "UPDATE matter_folders SET file_count=? WHERE id=?",
                (count, d["folder_id"]),
            )
        con.execute(
            "UPDATE sessions SET revision=revision+1 WHERE matter=?", (d["matter"],)
        )
    prune_cached_files([filename])
    return {"deleted": i}


@app.get("/api/docs/{i}/original")
def original(i: int):
    with db() as con:
        r = must(con, "docs", i)
    return FileResponse(
        data_dir() / "files" / r["file"],
        media_type=r["mime"],
        filename=r["name"],
        content_disposition_type="inline",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@app.get("/api/docs/{i}/passages")
def passages(i: int):
    with db() as con:
        r = must(con, "docs", i)
        return [
            public(dict(c, name=r["name"]))
            for c in con.execute("SELECT * FROM chunks WHERE doc=? ORDER BY id", (i,))
        ]


def _cited_file_bytes(path: Path, digest: str) -> bytes | None:
    try:
        raw = retrieval.read_index_file(path)
    except (OSError, ValueError):
        return None
    return raw if hashlib.sha256(raw).hexdigest() == digest else None


@app.get("/api/retrieval-docs/{rid}/version")
def retrieval_version(rid: int, digest: str, response: Response):
    with db() as con:
        r = must(con, "retrieval_docs", rid)
    path = Path(r["abs_path"])
    response.headers["Cache-Control"] = "no-store"
    matches = _cited_file_bytes(path, digest) is not None
    return {"matches": matches, "indexed": r["digest"] == digest, "available": path.is_file()}


@app.get("/api/retrieval-docs/{rid}/original")
def retrieval_original(rid: int, digest: str | None = None):
    with db() as con:
        r = must(con, "retrieval_docs", rid)
    target = Path(r["abs_path"])
    if digest is not None:
        raw = _cited_file_bytes(target, digest)
        if raw is None:
            raise HTTPException(409, "Il file sul disco è cambiato o non è disponibile.")
        return Response(content=raw, media_type=r["mime"], headers={
            "Content-Disposition": f"inline; filename*=UTF-8''{quote(r['name'])}",
            "X-Content-Type-Options": "nosniff",
            "Cache-Control": "no-store",
        })
    if not target.is_file():
        raise HTTPException(404, "File originale non più disponibile su disco.")
    return FileResponse(
        target,
        media_type=r["mime"],
        filename=r["name"],
        content_disposition_type="inline",
        headers={"X-Content-Type-Options": "nosniff"},
    )


@app.get("/api/retrieval-docs/{rid}/passages")
def retrieval_passages(rid: int, digest: str | None = None):
    with db() as con:
        con.execute("BEGIN")
        r = must(con, "retrieval_docs", rid)
        if digest is not None and r["digest"] != digest:
            raise HTTPException(409, "L’indice contiene una versione diversa da quella citata.")
        return [
            {
                "id": retrieval.RETRIEVAL_CHUNK_OFFSET + p["id"],
                "doc": -r["id"],
                "retrievalDocId": r["id"],
                "page": p["page"],
                "label": p["label"],
                "name": r["name"],
                "quote": p["text"],
                "rects": [],
                "visual": bool(p["visual"]),
            }
            for p in con.execute(
                "SELECT * FROM retrieval_pages WHERE doc_id=? ORDER BY page", (rid,)
            )
        ]


@app.get("/api/fs/browse")
def fs_browse(path: str = "", q: str = ""):
    return browse_directories(path, q)


@app.get("/api/matters/{m}/folders")
def list_folders(m: int):
    with db() as con:
        must(con, "matters", m)
        return [
            _serialize_folder(f)
            for f in rows(
                con, "SELECT * FROM matter_folders WHERE matter=? ORDER BY id", (m,)
            )
        ]


@app.post("/api/matters/{m}/folders")
def add_folder(m: int, form: FolderCreate):
    target = Path(form.path.strip()).expanduser()
    try:
        resolved = str(target.resolve())
    except OSError as e:
        raise HTTPException(400, f"Percorso non valido: {e}") from e
    if not Path(resolved).exists() or not Path(resolved).is_dir():
        raise HTTPException(404, f"Cartella non trovata: {form.path}")
    label = form.label.strip() or Path(resolved).name or resolved
    note = form.note.strip()
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "matters", m)
        try:
            fid = con.execute(
                "INSERT INTO matter_folders(matter,label,path,recursive,enabled,note) VALUES(?,?,?,?,?,?)",
                (m, label, resolved, int(form.recursive), int(form.enabled), note),
            ).lastrowid
        except sqlite3.IntegrityError as e:
            raise HTTPException(
                409, "Questa cartella è già collegata alla pratica."
            ) from e
        folder_row = must(con, "matter_folders", fid)
        summary, old_files = sync_folder(con, folder_row)
        folder = _serialize_folder(must(con, "matter_folders", fid))
    prune_cached_files(old_files)
    orchestrator.interpret.cache_clear()
    retrieval.schedule_folder_index(fid)
    return {"folder": folder, "sync": summary}


@app.put("/api/matters/{m}/folders/{fid}")
def update_folder(m: int, fid: int, form: FolderUpdate):
    resync_recursive = False
    needs_reindex = False
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "matters", m)
        folder = must(con, "matter_folders", fid)
        if folder["matter"] != m:
            raise HTTPException(404, "Cartella non appartenente alla pratica.")
        label = form.label.strip() if form.label is not None and form.label.strip() else folder["label"]
        note = form.note.strip() if form.note is not None else (folder.get("note") or "")
        recursive = int(form.recursive) if form.recursive is not None else folder["recursive"]
        enabled = int(form.enabled) if form.enabled is not None else folder["enabled"]
        con.execute(
            "UPDATE matter_folders SET label=?, recursive=?, enabled=?, note=? WHERE id=?",
            (label, recursive, enabled, note, fid),
        )
        if enabled == 0 and folder["enabled"] == 1:
            # Mettere in pausa ferma anche l'indicizzazione in corso. Quella interrotta
            # a meta' torna "da fare", così riparte quando la cartella viene riattivata.
            retrieval.stop_folder_index(fid, wait_seconds=0)
            con.execute(
                "UPDATE matter_folders SET index_status='idle' WHERE id=? AND index_status='indexing'",
                (fid,),
            )
        resync_recursive = recursive != folder["recursive"]
        reenabled_pending = (
            enabled == 1
            and folder["enabled"] == 0
            and Path(folder["path"]).is_dir()
            and (folder.get("index_status") in (None, "", "idle", "error"))
        )
        needs_reindex = resync_recursive or reenabled_pending
        old_files = []
        if resync_recursive and Path(folder["path"]).is_dir():
            _, old_files = sync_folder(con, must(con, "matter_folders", fid))
        if enabled != folder["enabled"] or label != folder["label"] or note != (folder.get("note") or "") or resync_recursive:
            con.execute("UPDATE sessions SET revision=revision+1 WHERE matter=?", (m,))
        updated = _serialize_folder(must(con, "matter_folders", fid))
    prune_cached_files(old_files)
    orchestrator.interpret.cache_clear()
    if needs_reindex:
        retrieval.schedule_folder_index(fid)
    return updated


@app.post("/api/matters/{m}/folders/{fid}/sync")
def sync_matter_folder(m: int, fid: int):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "matters", m)
        folder = must(con, "matter_folders", fid)
        if folder["matter"] != m:
            raise HTTPException(404, "Cartella non appartenente alla pratica.")
        summary, old_files = sync_folder(con, folder)
        # Sincronizzazione chiesta a mano: si rilegge tutto, senza fidarsi di data e dimensione.
        retrieval.request_full_recheck(con, fid)
        updated_folder = _serialize_folder(must(con, "matter_folders", fid))
    prune_cached_files(old_files)
    retrieval.schedule_folder_index(fid)
    return {"folder": updated_folder, "sync": summary}


@app.delete("/api/matters/{m}/folders/{fid}")
def remove_folder(m: int, fid: int):
    retrieval.stop_folder_index(fid)
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "matters", m)
        folder = must(con, "matter_folders", fid)
        if folder["matter"] != m:
            raise HTTPException(404, "Cartella non appartenente alla pratica.")
        doc_ids = [
            r[0]
            for r in con.execute(
                "SELECT id FROM docs WHERE folder_id=?", (fid,)
            ).fetchall()
        ]
        old_files = [delete_doc(con, did) for did in doc_ids]
        con.execute(
            "DELETE FROM retrieval_fts WHERE rowid IN "
            "(SELECT p.id FROM retrieval_pages p JOIN retrieval_docs d ON d.id=p.doc_id WHERE d.folder_id=?)",
            (fid,),
        )
        con.execute(
            "DELETE FROM retrieval_pages WHERE doc_id IN (SELECT id FROM retrieval_docs WHERE folder_id=?)",
            (fid,),
        )
        con.execute("DELETE FROM retrieval_docs WHERE folder_id=?", (fid,))
        con.execute("DELETE FROM matter_folders WHERE id=?", (fid,))
        con.execute("UPDATE sessions SET revision=revision+1 WHERE matter=?", (m,))
    prune_cached_files(old_files)
    orchestrator.interpret.cache_clear()
    return {"deleted": fid, "removedDocs": len(doc_ids)}


@app.post("/api/sessions/{sid}/context")
def context(sid: int, form: Draft):
    with db() as con:
        work = prepare(con, sid, form, preview=True)
        return gemini.estimate(work["body"], work["preview_media_sizes"])


@app.post("/api/sessions/{sid}/transcribe")
def transcribe(sid: int, audio: UploadFile):
    if not key():
        raise HTTPException(409, "Configura Gemini per trascrivere dal microfono.")
    with db() as con:
        model = must(con, "sessions", sid)["model"]
    mime = (audio.content_type or "").split(";", 1)[0].lower()
    if mime == "audio/mp4":
        mime = "audio/m4a"
    if mime not in {"audio/webm", "audio/ogg", "audio/wav", "audio/m4a"}:
        raise HTTPException(415, "Formato audio non supportato per la dettatura.")
    limit = 5 * 1024 * 1024
    data = audio.file.read(limit + 1)
    if not data or len(data) > limit:
        raise HTTPException(413, "Registra un messaggio audio di massimo 5 MB.")
    text = gemini.transcribe(model, mime, data)
    if not text:
        raise HTTPException(422, "Non ho rilevato parole nella registrazione.")
    return {"text": text}


def _prepare_send(sid: int, form: Send, progress=None):
    if not form.question.strip():
        raise HTTPException(422, "Scrivi una domanda.")
    with db() as con:
        old = con.execute(
            "SELECT 1 FROM turns WHERE session=? AND nonce=?", (sid, form.nonce)
        ).fetchone()
        if old:
            return session_data(con, sid), None
        if must(con, "sessions", sid)["revision"] != form.revision:
            raise HTTPException(
                409, "La sessione è cambiata. Riaprila prima di inviare."
            )
        work = prepare(con, sid, form, route_live=True, progress=progress)
        if work["session"]["revision"] != form.revision:
            raise HTTPException(409, "La sessione è cambiata. Riaprila prima di inviare.")
        return None, work


def _save_turn(sid, form, result, *, ignore_revision: bool = False):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        if con.execute(
            "SELECT 1 FROM turns WHERE session=? AND nonce=?", (sid, form.nonce)
        ).fetchone():
            return session_data(con, sid)
        session = must(con, "sessions", sid)
        title = session["title"]
        if not session["title_custom"] and conversation_title(title) == "Nuova conversazione":
            title = conversation_title(form.question)
        if ignore_revision:
            con.execute(
                "UPDATE sessions SET revision=revision+1,title=? WHERE id=?",
                (title, sid),
            )
        else:
            updated = con.execute(
                "UPDATE sessions SET revision=revision+1,title=? WHERE id=? AND revision=?",
                (title, sid, form.revision),
            )
            if not updated.rowcount:
                raise HTTPException(
                    409, "La sessione è cambiata durante la risposta. Riaprila e riprova."
                )
        con.execute(
            "INSERT INTO turns(session,request,result,nonce) VALUES(?,?,?,?)",
            (sid, form.question.strip(), dump(result), form.nonce),
        )
        return session_data(con, sid)


@app.websocket("/api/sessions/{sid}/voice-live")
async def voice_live(socket: WebSocket, sid: int):
    def save(context, question, answer, sources, interrupted):
        form = Send(question=question, revision=context["revision"], nonce=uuid4().hex)
        result = dict(text=answer.strip(), sources=sources, configVersion=context["version"],
                      trace=["Conversazione audio in tempo reale con Gemini Live."], model=context["model"],
                      level="", mode="voice", template=None, interrupted=interrupted)
        return _save_turn(sid, form, result, ignore_revision=True)["revision"]

    await live_call(socket, sid, save)


@app.post("/api/sessions/{sid}/send")
async def send(sid: int, form: Send):
    previous, work = await run_in_threadpool(_prepare_send, sid, form)
    if previous is not None:
        return previous
    async with aclosing(answer_events(work)) as events:
        async for event, value in events:
            if event == "result":
                return await run_in_threadpool(_save_turn, sid, form, value)
    raise HTTPException(502, "Risposta incompleta.")


@app.post("/api/sessions/{sid}/send-stream")
async def send_stream(request: Request, sid: int, form: Send):
    if not form.question.strip():
        raise HTTPException(422, "Scrivi una domanda.")

    async def stream():
        def frame(event, value):
            return dump({"event": event, "value": value}) + "\n"

        try:
            yield frame("phase", "preparing")
            # La preparazione gira in un thread: le sue fasi arrivano qui via coda.
            steps: queue.Queue[str] = queue.Queue()
            preparing = asyncio.ensure_future(
                run_in_threadpool(_prepare_send, sid, form, steps.put)
            )
            while True:
                try:
                    yield frame("phase", steps.get_nowait())
                    continue
                except queue.Empty:
                    pass
                if preparing.done():
                    break
                await asyncio.sleep(0.05)
            while not steps.empty():
                yield frame("phase", steps.get_nowait())
            previous, work = preparing.result()
            if previous is not None:
                yield frame("done", previous)
                return
            async with aclosing(answer_events(work, streaming=True)) as events:
                async for event, value in events:
                    if event == "result":
                        if await request.is_disconnected():
                            return
                        session = await run_in_threadpool(
                            _save_turn, sid, form, value
                        )
                        yield frame("done", session)
                        return
                    yield frame(event, value)
            raise HTTPException(502, "Risposta incompleta.")
        except HTTPException as e:
            yield frame("error", e.detail)
        except Exception:
            logger.exception("Errore nel flusso della risposta")
            yield frame("error", "Generazione interrotta. Riprova.")

    return StreamingResponse(
        stream(),
        media_type="application/x-ndjson",
        headers={"Cache-Control": "no-store", "X-Accel-Buffering": "no"},
    )


@app.put("/api/config")
def config(form: Config):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        current = settings(con)
        if current["version"] != form.version:
            raise HTTPException(
                409, "La configurazione è stata modificata. Riapri la finestra."
            )
        value = form.model_dump()
        value["version"] += 1
        con.execute("INSERT INTO configs VALUES(?,?)", (value["version"], dump(value)))
        return value


@app.get("/api/config/{version}")
def get_version(version: int):
    with db() as con:
        return normalize_config(json.loads(must(con, "configs", version)["value"]))


def save_template(con, form: Template, i=None):
    attrs_json = dump([a.model_dump() for a in form.custom_attrs if a.key.strip()])
    args = (
        form.name.strip(),
        form.purpose.strip(),
        form.sections.strip(),
        form.fields.strip(),
        form.instructions.strip(),
        form.category.strip() or "Generale",
        form.tone.strip(),
        form.audience.strip(),
        form.jurisdiction.strip(),
        form.output_format.strip(),
        form.clause_rules.strip(),
        attrs_json,
    )
    try:
        if i is None:
            i = con.execute(
                """INSERT INTO templates(
                    version,name,purpose,sections,fields,instructions,
                    category,tone,audience,jurisdiction,output_format,clause_rules,custom_attrs
                ) VALUES(1,?,?,?,?,?,?,?,?,?,?,?,?)""",
                args,
            ).lastrowid
        else:
            if not con.execute(
                """UPDATE templates SET version=version+1,
                   name=?,purpose=?,sections=?,fields=?,instructions=?,
                   category=?,tone=?,audience=?,jurisdiction=?,output_format=?,clause_rules=?,custom_attrs=?
                   WHERE id=? AND version=?""",
                (*args, i, form.version),
            ).rowcount:
                raise HTTPException(
                    409, "Il modello di documento è cambiato. Riapri la finestra."
                )
    except sqlite3.IntegrityError as e:
        raise HTTPException(
            409, "Esiste già un modello di documento con questo nome."
        ) from e
    return _serialize_template(con, must(con, "templates", i))


@app.post("/api/templates")
def add_template(form: Template):
    with db() as con:
        return save_template(con, form)


@app.put("/api/templates/{i}")
def edit_template(i: int, form: Template):
    with db() as con:
        return save_template(con, form, i)


@app.delete("/api/templates/{i}")
def delete_template(i: int):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "templates", i)
        ex_files = [
            r[0]
            for r in con.execute(
                "SELECT file FROM template_examples WHERE template_id=? AND file IS NOT NULL",
                (i,),
            ).fetchall()
        ]
        con.execute("DELETE FROM template_examples WHERE template_id=?", (i,))
        con.execute("DELETE FROM templates WHERE id=?", (i,))
        cleanup_orphan_files(con, ex_files)
        return {"deleted": i}


@app.post("/api/templates/analyze-document")
async def analyze_template_document(file: UploadFile):
    raw = await run_in_threadpool(file.file.read, 32 * 1024 * 1024 + 1)
    with db() as con:
        model = settings(con)["model"]
    return await run_in_threadpool(
        template_builder.analyze_document_for_template,
        file.filename or "documento.txt",
        raw,
        model,
    )


@app.post("/api/templates/{i}/examples/file")
def add_template_example_file(
    i: int, file: UploadFile, notes: str = Form("")
):
    raw = file.file.read(32 * 1024 * 1024 + 1)
    name = Path((file.filename or "esempio.txt").replace("\\", "/")).name
    mime, text = extract_plain_text(name, raw)
    ext = Path(name).suffix.lower()
    fname = f"ex-{uuid4().hex}{ext}"
    with db() as con:
        must(con, "templates", i)
    target = data_dir() / "files" / fname
    target.write_bytes(raw)
    try:
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            must(con, "templates", i)
            con.execute(
                "INSERT INTO template_examples(template_id,name,file,mime,extracted_text,notes) VALUES(?,?,?,?,?,?)",
                (i, name, fname, mime, text, notes.strip()),
            )
            return _serialize_template(con, must(con, "templates", i))
    except Exception:
        target.unlink(missing_ok=True)
        raise


@app.delete("/api/templates/{i}/examples/{eid}")
def delete_template_example(i: int, eid: int):
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        must(con, "templates", i)
        ex = must(con, "template_examples", eid)
        if ex["template_id"] != i:
            raise HTTPException(404, "Esempio non appartenente al modello.")
        con.execute("DELETE FROM template_examples WHERE id=?", (eid,))
        if ex["file"]:
            cleanup_orphan_files(con, [ex["file"]])
        return _serialize_template(con, must(con, "templates", i))


@app.post("/api/export/docx")
def export_docx(form: DocxExport):
    data = export_markdown_to_docx(form.title, form.content)
    safe = "".join(c if c.isalnum() or c in "-_ " else "_" for c in form.title).strip() or "documento"
    return Response(
        content=data,
        media_type="application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(safe)}.docx",
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.post("/api/export/pdf")
def export_pdf(form: DocxExport):
    data = export_markdown_to_pdf(form.title, form.content)
    safe = "".join(c if c.isalnum() or c in "-_ " else "_" for c in form.title).strip() or "documento"
    return Response(
        content=data,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(safe)}.pdf",
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.post("/api/export/fill-template-pdf")
async def export_filled_template_pdf(form: FillTemplatePdfExport):
    with db() as con:
        must(con, "templates", form.template_id)
        if form.example_id is not None:
            ex = must(con, "template_examples", form.example_id)
            if ex["template_id"] != form.template_id:
                raise HTTPException(404, "Esempio non appartenente al modello.")
        else:
            ex_row = con.execute(
                """SELECT * FROM template_examples
                   WHERE template_id=? AND mime='application/pdf' AND file IS NOT NULL
                   ORDER BY id DESC LIMIT 1""",
                (form.template_id,),
            ).fetchone()
            ex = dict(ex_row) if ex_row else None
        if not ex or ex.get("mime") != "application/pdf" or not ex.get("file"):
            raise HTTPException(
                404,
                "Questo modello non ha un file PDF originale allegato da compilare.",
            )
        files_dir = (data_dir() / "files").resolve()
        pdf_path = (files_dir / Path(ex["file"]).name).resolve()
        if pdf_path.parent != files_dir or not pdf_path.is_file():
            raise HTTPException(404, "File PDF originale del modello non disponibile su disco.")
        raw_pdf = pdf_path.read_bytes()
        model = settings(con)["model"]

    filled_bytes, info = await run_in_threadpool(
        pdf_filler.fill_original_pdf,
        raw_pdf,
        form.title,
        form.content,
        form.compiled_fields,
        model,
    )
    safe = "".join(c if c.isalnum() or c in "-_ " else "_" for c in form.title).strip() or "documento"
    return Response(
        content=filled_bytes,
        media_type="application/pdf",
        headers={
            "Content-Disposition": f"attachment; filename*=UTF-8''{quote(safe)}_compilato.pdf",
            "X-Fill-Mode": str(info.get("mode", "")),
            "X-Filled-Count": str(info.get("filledCount", 0)),
            "X-Content-Type-Options": "nosniff",
        },
    )


if (ROOT / "dist").is_dir():
    app.mount("/", StaticFiles(directory=ROOT / "dist", html=True), name="frontend")
