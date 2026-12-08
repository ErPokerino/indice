import base64
import csv
import hashlib
import io
import json
import os
import queue
import re
import threading
import time
import zipfile
from datetime import datetime, timezone
from pathlib import Path

import pymupdf as fitz
from fastapi import HTTPException
from openpyxl import load_workbook
from PIL import Image

from . import gemini
from .documents import MIME, SKIP_DIRS, extract_docx_entries, extract_eml_entries
from .store import data_dir, db, dump, key, rows

RETRIEVAL_CHUNK_OFFSET = 1_000_000_000
MAX_INDEX_FILES = 1000
MAX_INDEX_FILE_BYTES = 100 * 1024 * 1024
# Una cartella già pronta viene riverificata solo se l'ultimo controllo è vecchio:
# riconoscere un file invariato costa poco (dimensione e data), ma percorrere
# l'albero delle sottocartelle no, quindi non va rifatto a ogni domanda.
RESCAN_AFTER_SECONDS = 180.0
# Lo scout del Retrieval resta sul modello veloce a livello "low" anche in chat Neon.
SCOUT_MODEL = "gemini-4-hydrogen"

MAX_STEPS = 4
MAX_CALLS_PER_STEP = 3
MAX_PAGES_PER_READ = 4
MAX_COLLECTED_PAGES = 10
MAX_VISUAL_PAGES = 4
MAX_WALL_SECONDS = 25.0

AGENT_STEP_SCHEMA = {
    "type": "object",
    "properties": {
        "done": {"type": "boolean"},
        "notes": {"type": "string"},
        "calls": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "tool": {
                        "type": "string",
                        "enum": [
                            "browse_library",
                            "get_outline",
                            "search_text",
                            "read_pages",
                        ],
                    },
                    "doc_id": {"type": "integer"},
                    "query": {"type": "string"},
                    "folder": {"type": "string"},
                    "start_page": {"type": "integer"},
                    "end_page": {"type": "integer"},
                    "reason": {"type": "string"},
                },
                "required": ["tool", "reason"],
            },
        },
    },
    "required": ["done", "calls"],
}

_FTS_STOP = {
    "il", "lo", "la", "i", "gli", "le", "un", "uno", "una", "di", "da", "in",
    "con", "su", "per", "tra", "fra", "che", "chi", "cui", "cosa", "come",
    "quale", "quali", "del", "dello", "della", "dei", "degli", "delle", "al",
    "allo", "alla", "ai", "agli", "alle", "nel", "nello", "nella", "nei",
    "negli", "nelle", "sul", "sullo", "sulla", "sui", "sugli", "sulle",
    "sono", "hai", "accesso", "libro", "libri", "cartella", "cartelle",
    "the", "and", "for", "with", "from", "that", "this", "what", "how",
}

_INDEX_QUEUE: queue.Queue[tuple[int, str]] = queue.Queue()
_QUEUED_FOLDERS: set[tuple[int, str]] = set()
_ACTIVE_FOLDERS: set[tuple[int, str]] = set()
_CANCELLED_FOLDERS: set[tuple[int, str]] = set()
_WORKER_LOCK = threading.Lock()
_WORKER_THREAD: threading.Thread | None = None
_INDEX_EVENT = threading.Condition()
_FOLDER_RUN_LOCKS: dict[tuple[int, str], threading.Lock] = {}
_FOLDER_LOCKS_GUARD = threading.Lock()
# Avanzamento vivo dell'indicizzazione: serve solo all'interfaccia, quindi resta in memoria.
_PROGRESS: dict[int, tuple[int, int]] = {}
_PROGRESS_GUARD = threading.Lock()


def _set_progress(folder_id: int, done: int, total: int):
    with _PROGRESS_GUARD:
        _PROGRESS[folder_id] = (done, total)


def _clear_progress(folder_id: int):
    with _PROGRESS_GUARD:
        _PROGRESS.pop(folder_id, None)


def index_progress(folder_id: int) -> tuple[int, int] | None:
    """File già esaminati e totale da esaminare, finché l'indicizzazione è in corso."""
    with _PROGRESS_GUARD:
        return _PROGRESS.get(folder_id)


def _folder_lock(folder_id: int, d_str: str) -> threading.Lock:
    key_pair = (folder_id, d_str)
    with _FOLDER_LOCKS_GUARD:
        lock = _FOLDER_RUN_LOCKS.get(key_pair)
        if lock is None:
            lock = threading.Lock()
            _FOLDER_RUN_LOCKS[key_pair] = lock
        return lock


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _stale_since(last_sync: str | None, seconds: float = RESCAN_AFTER_SECONDS) -> bool:
    """Vero quando l'ultima verifica della cartella è più vecchia della soglia."""
    if not last_sync:
        return True
    try:
        stamp = datetime.fromisoformat(last_sync)
    except ValueError:
        return True
    if stamp.tzinfo is None:
        stamp = stamp.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - stamp).total_seconds() >= seconds


def _mark_folder_failed(folder_id: int, expected_dir: str, error: BaseException):
    """Un guasto imprevisto non deve lasciare la cartella ferma su «indicizzazione»."""
    if str(data_dir()) != expected_dir:
        return
    message = f"Indicizzazione interrotta da un errore inatteso: {error}".strip()[:300]
    try:
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            con.execute(
                "UPDATE matter_folders SET index_status='error', index_error=? WHERE id=?",
                (message, folder_id),
            )
    except Exception:
        pass


def _worker_loop():
    while True:
        task = _INDEX_QUEUE.get()
        fid, expected_dir = task
        try:
            with _INDEX_EVENT:
                _QUEUED_FOLDERS.discard(task)
                if task in _CANCELLED_FOLDERS or str(data_dir()) != expected_dir:
                    continue
                _ACTIVE_FOLDERS.add(task)
            index_folder(fid, expected_dir=expected_dir)
        except Exception as error:
            _mark_folder_failed(fid, expected_dir, error)
        finally:
            with _INDEX_EVENT:
                _ACTIVE_FOLDERS.discard(task)
                _CANCELLED_FOLDERS.discard(task)
                _INDEX_EVENT.notify_all()
            _INDEX_QUEUE.task_done()


def _ensure_worker():
    global _WORKER_THREAD
    with _WORKER_LOCK:
        if _WORKER_THREAD is None or not _WORKER_THREAD.is_alive():
            _WORKER_THREAD = threading.Thread(
                target=_worker_loop, name="indice-retrieval-indexer", daemon=True
            )
            _WORKER_THREAD.start()


def schedule_folder_index(folder_id: int):
    _ensure_worker()
    task = (folder_id, str(data_dir()))
    with _INDEX_EVENT:
        _CANCELLED_FOLDERS.discard(task)
        if task in _QUEUED_FOLDERS:
            return
        _QUEUED_FOLDERS.add(task)
        _INDEX_QUEUE.put(task)


def stop_folder_index(folder_id: int, wait_seconds: float = 5.0):
    task = (folder_id, str(data_dir()))
    deadline = time.monotonic() + wait_seconds
    with _INDEX_EVENT:
        _CANCELLED_FOLDERS.add(task)
        _QUEUED_FOLDERS.discard(task)
        while task in _ACTIVE_FOLDERS and time.monotonic() < deadline:
            _INDEX_EVENT.wait(timeout=0.1)


def stop_all_indexing(wait_seconds: float = 5.0):
    target_dir = str(data_dir())
    deadline = time.monotonic() + wait_seconds
    with _INDEX_EVENT:
        for task in list(_QUEUED_FOLDERS) + list(_ACTIVE_FOLDERS):
            if task[1] == target_dir:
                _CANCELLED_FOLDERS.add(task)
                _QUEUED_FOLDERS.discard(task)
        while any(task[1] == target_dir for task in _ACTIVE_FOLDERS) and time.monotonic() < deadline:
            _INDEX_EVENT.wait(timeout=0.1)


def schedule_pending_folders():
    """All'avvio riverifica ogni cartella attiva: i file aggiunti o modificati
    mentre l'app era chiusa entrano nell'indice, e quelli illeggibili al giro
    precedente (ad esempio aperti in un altro programma) vengono ritentati."""
    try:
        with db() as con:
            pending = rows(con, "SELECT id FROM matter_folders WHERE enabled=1 ORDER BY id")
    except Exception:
        return
    for row in pending:
        schedule_folder_index(row["id"])


def ensure_matter_indexed(matter_id: int, wait_seconds: float = 20.0):
    with db() as con:
        enabled = rows(
            con,
            "SELECT id, index_status, last_sync FROM matter_folders WHERE matter=? AND enabled=1",
            (matter_id,),
        )
    if not enabled:
        return
    d_str = str(data_dir())
    target_tasks = {(f["id"], d_str) for f in enabled}
    for f in enabled:
        # Oltre alle cartelle ancora da fare, si riverificano quelle controllate
        # troppo tempo fa: così una domanda trova anche i file arrivati nel frattempo.
        if f["index_status"] == "idle" or _stale_since(f["last_sync"]):
            schedule_folder_index(f["id"])

    deadline = time.monotonic() + wait_seconds
    while time.monotonic() < deadline:
        with _INDEX_EVENT:
            busy = any(t in _ACTIVE_FOLDERS or t in _QUEUED_FOLDERS for t in target_tasks)
            if not busy:
                with db() as con:
                    still_idle = con.execute(
                        "SELECT 1 FROM matter_folders WHERE matter=? AND enabled=1 AND index_status='idle' LIMIT 1",
                        (matter_id,),
                    ).fetchone()
                if not still_idle:
                    return
            _INDEX_EVENT.wait(timeout=0.25)


def _pack_virtual_pages(blocks: list[str], prefix: str = "Sezione") -> list[tuple[int, str, str, int]]:
    pages: list[tuple[int, str, str, int]] = []
    buf: list[str] = []
    size = 0
    for blk in blocks:
        clean = blk.strip()
        if not clean:
            continue
        if buf and size + len(clean) + 1 > 2800:
            n = len(pages) + 1
            pages.append((n, f"{prefix} {n}", "\n".join(buf), 0))
            buf = [clean]
            size = len(clean)
        else:
            buf.append(clean)
            size += len(clean) + 1
    if buf:
        n = len(pages) + 1
        pages.append((n, f"{prefix} {n}", "\n".join(buf), 0))
    return pages


def _extract_for_index(raw: bytes, ext: str) -> tuple[list[tuple[int, str, str, int]], list[dict]]:
    if ext == ".pdf":
        with fitz.open(stream=raw, filetype="pdf") as pdf:
            if pdf.needs_pass or not len(pdf):
                raise ValueError("Il PDF è vuoto o protetto da password.")
            raw_toc = pdf.get_toc(simple=True) or []
            outline = []
            for entry in raw_toc[:300]:
                if len(entry) >= 3:
                    lvl, title, pg = entry[0], str(entry[1] or "").strip(), int(entry[2] or 1)
                    if title:
                        outline.append(
                            {
                                "level": int(lvl),
                                "title": title[:160],
                                "page": max(1, min(len(pdf), pg)),
                            }
                        )
            pages: list[tuple[int, str, str, int]] = []
            for i, page in enumerate(pdf, 1):
                txt = (page.get_text("text") or "").strip()
                if len(txt) > 24000:
                    txt = txt[:24000]
                is_visual = 1 if len(txt) < 15 else 0
                pages.append((i, f"p. {i}", txt, is_visual))
            if not outline:
                for pg, _, txt, vis in pages[:40]:
                    if vis or not txt:
                        continue
                    first_line = next((ln.strip() for ln in txt.splitlines() if ln.strip()), "")
                    if first_line and len(first_line) <= 100:
                        outline.append({"level": 1, "title": first_line, "page": pg})
            return pages, outline[:250]

    if ext in (".jpg", ".jpeg", ".png"):
        with Image.open(io.BytesIO(raw)) as img:
            img.verify()
        return [(1, "Immagine", "", 1)], []

    stream = io.BytesIO(raw)
    if ext == ".xlsx":
        with zipfile.ZipFile(stream) as z:
            if sum(i.file_size for i in z.infolist()) > 120_000_000:
                raise ValueError("Documento Office troppo grande dopo la decompressione.")
        stream.seek(0)

    if ext == ".docx":
        blocks: list[str] = []
        outline: list[dict] = []
        char_pos = 0
        for label, txt, heading_level in extract_docx_entries(raw):
            clean = txt.strip()
            if not clean:
                continue
            is_body = label.startswith(("Paragrafo ", "Tabella "))
            line = clean if is_body else f"{label}: {clean}"
            if heading_level is not None:
                outline.append(
                    {
                        "level": heading_level,
                        "title": clean[:160],
                        "page": (char_pos // 2800) + 1,
                    }
                )
            blocks.append(line)
            char_pos += len(line) + 1
        return _pack_virtual_pages(blocks, "Sezione") or [(1, "Sezione 1", "", 1)], outline[:250]

    if ext == ".eml":
        blocks = []
        outline = []
        seen_attachments: set[str] = set()
        char_pos = 0
        for label, txt in extract_eml_entries(raw):
            clean = txt.strip()
            if not clean:
                continue
            line = clean if label.startswith("Corpo email") else f"{label}: {clean}"
            est_page = (char_pos // 2800) + 1
            if label == "Intestazioni email":
                subj = next(
                    (ln.split(":", 1)[1].strip() for ln in clean.splitlines() if ln.lower().startswith("subject:")),
                    "",
                )
                if subj:
                    outline.append({"level": 1, "title": subj[:160], "page": est_page})
            elif label.startswith(("Allegato: ", "Email allegata: ")):
                att_title = label.split(" · ", 1)[0]
                if att_title not in seen_attachments:
                    seen_attachments.add(att_title)
                    outline.append({"level": 2, "title": att_title[:160], "page": est_page})
            blocks.append(line)
            char_pos += len(line) + 1
        return _pack_virtual_pages(blocks, "Email") or [(1, "Email 1", "", 1)], outline[:250]

    if ext == ".xlsx":
        book = load_workbook(stream, read_only=True, data_only=True)
        pages = []
        outline = []
        try:
            for sheet in book:
                sheet_lines = []
                for r_idx, row in enumerate(sheet.iter_rows(values_only=True), 1):
                    vals = [str(v) for v in row if v is not None]
                    if vals:
                        sheet_lines.append(f"R{r_idx}: " + " | ".join(vals))
                    if r_idx >= 500:
                        break
                pg_num = len(pages) + 1
                outline.append({"level": 1, "title": sheet.title[:160], "page": pg_num})
                txt = "\n".join(sheet_lines)[:24000]
                pages.append((pg_num, sheet.title, txt, 0 if txt else 1))
        finally:
            book.close()
        return pages or [(1, "Foglio 1", "", 1)], outline

    try:
        content = raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        content = raw.decode("cp1252", errors="replace")
    if "\x00" in content:
        raise ValueError("Il file non contiene testo leggibile.")

    if ext == ".csv":
        try:
            dialect = csv.Sniffer().sniff(content[:8192], delimiters=",;\t")
        except csv.Error:
            dialect = csv.excel
        lines = [
            " | ".join(cell.strip() for cell in row if cell.strip())
            for row in csv.reader(io.StringIO(content), dialect)
        ]
        return _pack_virtual_pages(lines, "Righe") or [(1, "Tabella 1", "", 1)], []

    lines = content.splitlines()
    outline = []
    char_pos = 0
    for ln in lines:
        m = re.match(r"^(#{1,3})\s+(.+)$", ln.strip())
        if m and ext == ".md":
            outline.append(
                {
                    "level": len(m.group(1)),
                    "title": m.group(2).strip()[:160],
                    "page": (char_pos // 2800) + 1,
                }
            )
        char_pos += len(ln) + 1
    return _pack_virtual_pages(lines, "Sezione") or [(1, "Testo 1", content[:2800], 0)], outline[:250]


def _scan_folder_files(
    root: Path, recursive: bool
) -> tuple[list[tuple[str, Path, str, int, float]], bool]:
    """Elenca i file indicizzabili. Il secondo valore dice se qualcosa non si è
    potuto leggere: in quel caso l'elenco è incompleto e non va preso come la
    fotografia completa della cartella."""
    found: list[tuple[str, Path, str, int, float]] = []
    incomplete = False
    if recursive:
        def unreadable(_error: OSError):
            nonlocal incomplete
            incomplete = True

        for dirpath, dirnames, filenames in os.walk(root, onerror=unreadable):
            dirnames[:] = sorted(d for d in dirnames if d not in SKIP_DIRS and not d.startswith("."))
            for fname in sorted(filenames):
                if fname.startswith(".") or fname.startswith("~$"):
                    continue
                p = Path(dirpath) / fname
                ext = p.suffix.lower()
                if ext not in MIME:
                    continue
                try:
                    st = p.stat()
                except OSError:
                    incomplete = True
                    continue
                rel = str(p.relative_to(root)).replace("\\", "/")
                found.append((rel, p, MIME[ext], st.st_size, st.st_mtime))
                if len(found) > MAX_INDEX_FILES:
                    return found, incomplete
    else:
        for p in sorted(root.iterdir(), key=lambda x: x.name.lower()):
            if not p.is_file() or p.name.startswith(".") or p.name.startswith("~$"):
                continue
            ext = p.suffix.lower()
            if ext not in MIME:
                continue
            try:
                st = p.stat()
            except OSError:
                incomplete = True
                continue
            found.append((p.name, p, MIME[ext], st.st_size, st.st_mtime))
            if len(found) > MAX_INDEX_FILES:
                return found, incomplete
    return found, incomplete


def _unchanged_on_disk(prev: dict | None, size: int, mtime: float) -> bool:
    """Riconosce un file già indicizzato e intatto senza rileggerlo dal disco.

    Dimensione e data di modifica bastano a dire che non è cambiato: l'impronta
    SHA-256 richiederebbe di rileggere ogni byte di ogni file a ogni verifica.
    Chi è cambiato, o non è stato indicizzato bene, passa comunque dall'impronta.
    """
    return bool(
        prev
        and prev["digest"]
        and not prev["error"]
        and int(prev["size"] or 0) == size
        and float(prev["mtime"] or 0) == mtime
    )


def request_full_recheck(con, folder_id: int):
    """Annulla la data memorizzata, così la prossima indicizzazione rilegge ogni file.

    Serve a «Sincronizza ora»: la verifica automatica si fida di dimensione e data,
    quindi il controllo richiesto a mano resta l'unico modo di accorgersi di un file
    riscritto senza che nessuna delle due sia cambiata.
    """
    con.execute("UPDATE retrieval_docs SET mtime=-1 WHERE folder_id=?", (folder_id,))


def _aborted(folder_id: int, expected_dir: str | None) -> bool:
    if expected_dir and str(data_dir()) != expected_dir:
        return True
    d_str = expected_dir or str(data_dir())
    with _INDEX_EVENT:
        return (folder_id, d_str) in _CANCELLED_FOLDERS


def index_folder(folder_id: int, expected_dir: str | None = None) -> dict:
    d_str = expected_dir or str(data_dir())
    if _aborted(folder_id, expected_dir):
        return {"indexedFiles": 0, "indexedPages": 0, "status": "cancelled"}
    with _folder_lock(folder_id, d_str):
        try:
            return _index_folder_locked(folder_id, expected_dir)
        finally:
            _clear_progress(folder_id)


def _index_folder_locked(folder_id: int, expected_dir: str | None = None) -> dict:
    if _aborted(folder_id, expected_dir):
        return {"indexedFiles": 0, "indexedPages": 0, "status": "cancelled"}
    with db() as con:
        folder = con.execute("SELECT * FROM matter_folders WHERE id=?", (folder_id,)).fetchone()
        if not folder:
            return {"indexedFiles": 0, "indexedPages": 0, "status": "missing"}
        folder = dict(folder)
        con.execute("BEGIN IMMEDIATE")
        con.execute(
            "UPDATE matter_folders SET index_status='indexing', index_error='' WHERE id=?",
            (folder_id,),
        )
        existing = {
            r["rel_path"]: dict(r)
            for r in rows(con, "SELECT * FROM retrieval_docs WHERE folder_id=?", (folder_id,))
        }

    root = Path(folder["path"])
    if not root.exists() or not root.is_dir():
        msg = f"Cartella non trovata: {folder['path']}"
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            con.execute(
                "UPDATE matter_folders SET index_status='error', index_error=? WHERE id=?",
                (msg, folder_id),
            )
        return {"indexedFiles": 0, "indexedPages": 0, "status": "error", "error": msg}

    try:
        disk_files, scan_incomplete = _scan_folder_files(root, bool(folder["recursive"]))
    except OSError as e:
        msg = f"Errore lettura cartella: {e}"
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            con.execute(
                "UPDATE matter_folders SET index_status='error', index_error=? WHERE id=?",
                (msg, folder_id),
            )
        return {"indexedFiles": 0, "indexedPages": 0, "status": "error", "error": msg}

    limited = len(disk_files) > MAX_INDEX_FILES
    detected = max(len(disk_files), folder["file_count"]) if limited else len(disk_files)
    disk_files = disk_files[:MAX_INDEX_FILES]
    disk_by_rel = {item[0]: item for item in disk_files}
    removed_ids = [doc["id"] for rel, doc in existing.items() if rel not in disk_by_rel]
    if removed_ids and scan_incomplete:
        # La cartella non si è letta per intero: un file che non compare potrebbe
        # essere ancora al suo posto, quindi resta nell'indice invece di sparire.
        removed_ids = []
    if removed_ids:
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            marks = ",".join("?" for _ in removed_ids)
            con.execute(
                f"DELETE FROM retrieval_fts WHERE rowid IN (SELECT id FROM retrieval_pages WHERE doc_id IN ({marks}))",
                removed_ids,
            )
            con.execute(f"DELETE FROM retrieval_pages WHERE doc_id IN ({marks})", removed_ids)
            con.execute(f"DELETE FROM retrieval_docs WHERE id IN ({marks})", removed_ids)

    now = _now_iso()
    pending = len(disk_files)
    _set_progress(folder_id, 0, pending)
    for position, (rel, path, mime, size, mtime) in enumerate(disk_files):
        _set_progress(folder_id, position, pending)
        if _aborted(folder_id, expected_dir):
            return {"indexedFiles": 0, "indexedPages": 0, "status": "cancelled"}
        prev = existing.get(rel)
        if _unchanged_on_disk(prev, size, mtime):
            continue
        ext = path.suffix.lower()
        doc_error = ""
        digest = ""
        pages_data: list[tuple[int, str, str, int]] = []
        outline: list[dict] = []
        if size <= 0 or size > MAX_INDEX_FILE_BYTES:
            doc_error = "File vuoto o oltre il limite di 100 MB per l'indicizzazione."
        else:
            try:
                raw = read_index_file(path)
                digest = hashlib.sha256(raw).hexdigest()
                if prev and digest == prev["digest"] and not prev["error"]:
                    continue
                pages_data, outline = _extract_for_index(raw, ext)
            except Exception as e:
                doc_error = str(e)[:300] or "Formato illeggibile."

        visual_count = sum(1 for _, _, _, v in pages_data if v)
        with db() as con:
            con.execute("BEGIN IMMEDIATE")
            if not con.execute("SELECT 1 FROM matter_folders WHERE id=?", (folder_id,)).fetchone():
                return {"indexedFiles": 0, "indexedPages": 0, "status": "deleted"}
            current_doc = con.execute(
                "SELECT id FROM retrieval_docs WHERE folder_id=? AND rel_path=?",
                (folder_id, rel),
            ).fetchone()
            target_id = prev["id"] if prev else (current_doc["id"] if current_doc else None)
            if target_id:
                con.execute(
                    "DELETE FROM retrieval_fts WHERE rowid IN (SELECT id FROM retrieval_pages WHERE doc_id=?)",
                    (target_id,),
                )
                con.execute("DELETE FROM retrieval_pages WHERE doc_id=?", (target_id,))
                con.execute(
                    """UPDATE retrieval_docs
                       SET abs_path=?, name=?, mime=?, size=?, mtime=?, pages=?, visual_pages=?,
                           outline=?, indexed_at=?, error=?, digest=?
                       WHERE id=?""",
                    (
                        str(path),
                        path.name,
                        mime,
                        size,
                        mtime,
                        len(pages_data),
                        visual_count,
                        dump(outline),
                        now,
                        doc_error,
                        digest,
                        target_id,
                    ),
                )
                did = target_id
            else:
                did = con.execute(
                    """INSERT INTO retrieval_docs(
                           folder_id, matter, rel_path, abs_path, name, mime, size, mtime,
                           pages, visual_pages, outline, indexed_at, error, digest
                       ) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?)""",
                    (
                        folder_id,
                        folder["matter"],
                        rel,
                        str(path),
                        path.name,
                        mime,
                        size,
                        mtime,
                        len(pages_data),
                        visual_count,
                        dump(outline),
                        now,
                        doc_error,
                        digest,
                    ),
                ).lastrowid
            for pg_num, label, txt, vis in pages_data:
                pid = con.execute(
                    "INSERT INTO retrieval_pages(doc_id, page, label, text, visual) VALUES(?,?,?,?,?)",
                    (did, pg_num, label, txt, vis),
                ).lastrowid
                if txt.strip():
                    con.execute(
                        "INSERT INTO retrieval_fts(rowid, title, text) VALUES(?,?,?)",
                        (pid, f"{path.name} {rel}", txt),
                    )

    _set_progress(folder_id, pending, pending)
    with db() as con:
        con.execute("BEGIN IMMEDIATE")
        if not con.execute("SELECT 1 FROM matter_folders WHERE id=?", (folder_id,)).fetchone():
            return {"indexedFiles": 0, "indexedPages": 0, "status": "deleted"}
        stats = con.execute(
            "SELECT COUNT(*) AS files, COALESCE(SUM(pages), 0) AS pages FROM retrieval_docs WHERE folder_id=? AND error=''",
            (folder_id,),
        ).fetchone()
        failures = rows(con, "SELECT rel_path, error FROM retrieval_docs WHERE folder_id=? AND error<>'' ORDER BY rel_path", (folder_id,))
        status = "partial" if failures or limited or scan_incomplete else "ready"
        issues = [f"{r['rel_path']} · {r['error']}" for r in failures]
        if limited:
            issues.append(f"Raggiunto il limite di {MAX_INDEX_FILES} file. Collega sottocartelle più piccole.")
        if scan_incomplete:
            issues.append(
                "Una parte della cartella non si è potuta leggere: i file già indicizzati sono stati conservati. "
                "Verifica i permessi o la disponibilità del disco."
            )
        detail = "\n".join(issues)
        con.execute(
            """UPDATE matter_folders
               SET indexed_files=?, indexed_pages=?, file_count=?, last_sync=?,
                   index_status=?, index_error=?
               WHERE id=?""",
            (stats["files"], stats["pages"], detected, now, status, detail, folder_id),
        )
    return {
        "indexedFiles": stats["files"],
        "indexedPages": stats["pages"],
        "status": status,
    }


def tool_browse_library(con, matter_id: int, query: str = "", folder: str = "") -> dict:
    folder_rows = rows(
        con,
        "SELECT id, label, path, file_count, indexed_files, indexed_pages, index_status, "
        "COALESCE(note, '') AS note "
        "FROM matter_folders WHERE matter=? AND enabled=1 ORDER BY id",
        (matter_id,),
    )
    doc_rows = rows(
        con,
        """SELECT d.id, d.rel_path, d.name, d.mime, d.size, d.pages, d.visual_pages, d.outline, d.error,
                  f.label AS folder_label
           FROM retrieval_docs d
           JOIN matter_folders f ON f.id = d.folder_id
           WHERE d.matter=? AND f.enabled=1
           ORDER BY f.label, d.rel_path""",
        (matter_id,),
    )
    q_filter = (query or "").strip().casefold()
    f_filter = (folder or "").strip().casefold()
    docs_out = []
    for d in doc_rows:
        if f_filter and f_filter not in d["folder_label"].casefold() and f_filter not in d["rel_path"].casefold():
            continue
        if q_filter and q_filter not in d["name"].casefold() and q_filter not in d["rel_path"].casefold():
            continue
        try:
            outline_len = len(json.loads(d["outline"] or "[]"))
        except ValueError:
            outline_len = 0
        docs_out.append(
            {
                "doc_id": d["id"],
                "folder": d["folder_label"],
                "path": d["rel_path"],
                "name": d["name"],
                "pages": d["pages"],
                "visual_pages": d["visual_pages"],
                "outline_entries": outline_len,
                "size_kb": round(d["size"] / 1024, 1),
                **({"error": d["error"]} if d["error"] else {}),
            }
        )
        if len(docs_out) >= 60:
            break
    return {
        "total_docs": len(doc_rows),
        "folders": [
            {
                "label": f["label"],
                "status": f["index_status"],
                "indexed_files": f["indexed_files"],
                "indexed_pages": f["indexed_pages"],
                **({"note": f["note"].strip()} if (f.get("note") or "").strip() else {}),
            }
            for f in folder_rows
        ],
        "docs": docs_out,
    }


def tool_get_outline(con, matter_id: int, doc_id: int, query: str = "") -> dict:
    doc = con.execute(
        """SELECT d.id, d.name, d.rel_path, d.pages, d.visual_pages, d.outline, f.label AS folder_label
           FROM retrieval_docs d
           JOIN matter_folders f ON f.id = d.folder_id
           WHERE d.id=? AND d.matter=? AND f.enabled=1""",
        (doc_id, matter_id),
    ).fetchone()
    if not doc:
        return {"error": f"Documento Retrieval {doc_id} non trovato o in cartella non attiva."}
    try:
        entries = json.loads(doc["outline"] or "[]")
    except ValueError:
        entries = []

    tokens = [w.casefold() for w in re.findall(r"[^\W_]+", query or "") if len(w) >= 2]
    if tokens and entries:
        matched = [
            e for e in entries
            if any(tok in str(e.get("title", "")).casefold() for tok in tokens)
        ]
        selected_entries = matched[:60] if matched else entries[:60]
    elif len(entries) > 80:
        top = [e for e in entries if int(e.get("level", 1)) <= 2]
        selected_entries = (top or entries)[:80]
    else:
        selected_entries = entries[:80]

    preview_pages = []
    if not selected_entries:
        for p in rows(
            con,
            "SELECT page, label, text, visual FROM retrieval_pages WHERE doc_id=? AND page<=2 ORDER BY page",
            (doc_id,),
        ):
            preview_pages.append(
                {"page": p["page"], "label": p["label"], "visual": bool(p["visual"]), "preview": p["text"][:400]}
            )
    return {
        "doc_id": doc["id"],
        "name": doc["name"],
        "path": doc["rel_path"],
        "pages": doc["pages"],
        "visual_pages": doc["visual_pages"],
        "outline": selected_entries,
        **({"preview_pages": preview_pages} if preview_pages else {}),
    }


def _fts_queries(raw_query: str) -> list[str]:
    tokens = [
        t for t in re.findall(r"[^\W_]+", raw_query or "")
        if len(t) >= 2 or t.isdigit()
    ]
    if not tokens:
        return []
    filtered = [t for t in tokens if t.casefold() not in _FTS_STOP] or tokens
    unique = list(dict.fromkeys(filtered))[:5]
    if len(unique) == 1:
        return [f'"{unique[0]}"']
    return [
        " AND ".join(f'"{t}"' for t in unique),
        " OR ".join(f'"{t}"' for t in unique),
    ]


def _make_snippet(text: str, terms: list[str], limit: int = 320) -> str:
    compact = " ".join((text or "").split())
    if len(compact) <= limit:
        return compact
    low = compact.casefold()
    pos = -1
    for term in terms:
        idx = low.find(term.casefold())
        if idx != -1 and (pos == -1 or idx < pos):
            pos = idx
    if pos == -1:
        return compact[:limit - 1] + "…"
    start = max(0, pos - 90)
    end = min(len(compact), start + limit)
    snippet = compact[start:end]
    if start > 0:
        snippet = "…" + snippet
    if end < len(compact):
        snippet = snippet + "…"
    return snippet


def tool_search_text(
    con, matter_id: int, query: str, doc_id: int | None = None, limit: int = 8
) -> dict:
    fts_variants = _fts_queries(query)
    if not fts_variants:
        return {"query": query, "hits": []}
    terms = [t for t in re.findall(r"[^\W_]+", query or "") if len(t) >= 2]
    doc_clause = " AND d.id=?" if doc_id else ""
    hits_rows = []
    for expr in fts_variants:
        params: list = [expr, matter_id]
        if doc_id:
            params.append(int(doc_id))
        params.append(limit)
        try:
            hits_rows = rows(
                con,
                f"""SELECT d.id AS doc_id, d.name, d.rel_path, f.label AS folder_label,
                           p.id AS page_row_id, p.page, p.label, p.text
                    FROM retrieval_fts
                    JOIN retrieval_pages p ON p.id = retrieval_fts.rowid
                    JOIN retrieval_docs d ON d.id = p.doc_id
                    JOIN matter_folders f ON f.id = d.folder_id
                    WHERE retrieval_fts MATCH ? AND d.matter=? AND f.enabled=1{doc_clause}
                    ORDER BY bm25(retrieval_fts)
                    LIMIT ?""",
                params,
            )
        except Exception:
            hits_rows = []
        if hits_rows:
            break
    return {
        "query": query,
        "hits": [
            {
                "doc_id": r["doc_id"],
                "folder": r["folder_label"],
                "name": r["name"],
                "path": r["rel_path"],
                "page": r["page"],
                "label": r["label"],
                "snippet": _make_snippet(r["text"], terms),
            }
            for r in hits_rows
        ],
    }


def read_index_file(path: Path) -> bytes:
    with path.open("rb") as stream:
        raw = stream.read(MAX_INDEX_FILE_BYTES + 1)
    if len(raw) > MAX_INDEX_FILE_BYTES:
        raise ValueError("Il file supera il limite di 100 MB.")
    return raw


def _render_visual_page(raw: bytes, mime: str, page: int) -> tuple[str, str] | None:
    try:
        if mime.startswith("image/"):
            with Image.open(io.BytesIO(raw)) as img:
                if max(img.size) > 1600 or len(raw) > 1_500_000:
                    resized = img.convert("RGB")
                    resized.thumbnail((1600, 1600), Image.Resampling.LANCZOS)
                    buf = io.BytesIO()
                    resized.save(buf, format="JPEG", quality=82, optimize=True)
                    return "image/jpeg", base64.b64encode(buf.getvalue()).decode("ascii")
            return mime, base64.b64encode(raw).decode("ascii")
        if mime == "application/pdf":
            with fitz.open(stream=raw, filetype="pdf") as pdf:
                if page < 1 or page > len(pdf):
                    return None
                item = pdf[page - 1]
                zoom = min(1.5, 1200.0 / max(item.rect.width, item.rect.height, 1.0))
                pix = item.get_pixmap(matrix=fitz.Matrix(zoom, zoom), alpha=False)
                return "image/jpeg", base64.b64encode(pix.tobytes("jpeg", jpg_quality=80)).decode("ascii")
    except Exception:
        return None
    return None


def tool_read_pages(
    con, matter_id: int, doc_id: int, start_page: int, end_page: int | None = None
) -> tuple[dict, list[dict], list[dict]]:
    doc = con.execute(
        """SELECT d.id, d.name, d.rel_path, d.abs_path, d.mime, d.pages, d.digest, f.label AS folder_label
           FROM retrieval_docs d
           JOIN matter_folders f ON f.id = d.folder_id
           WHERE d.id=? AND d.matter=? AND f.enabled=1""",
        (doc_id, matter_id),
    ).fetchone()
    if not doc:
        return {"error": f"Documento Retrieval {doc_id} non trovato o in cartella non attiva."}, [], []

    total = max(1, int(doc["pages"] or 1))
    s_pg = max(1, min(total, int(start_page or 1)))
    e_pg = max(s_pg, min(total, int(end_page or s_pg), s_pg + MAX_PAGES_PER_READ - 1))

    pg_rows = rows(
        con,
        """SELECT p.id, p.page, p.label, p.text, p.visual
           FROM retrieval_pages p JOIN retrieval_docs d ON d.id=p.doc_id
           WHERE p.doc_id=? AND d.digest=? AND p.page BETWEEN ? AND ?
           ORDER BY p.page""",
        (doc_id, doc["digest"], s_pg, e_pg),
    )

    obs_pages = []
    visual_raw = None
    if any(r["visual"] for r in pg_rows):
        try:
            visual_raw = read_index_file(Path(doc["abs_path"]))
        except (OSError, ValueError):
            pass
        if not visual_raw or hashlib.sha256(visual_raw).hexdigest() != doc["digest"]:
            return {"error": "Il file è cambiato o non è disponibile. Aggiorna l’indice della cartella."}, [], []
    chunks: list[dict] = []
    media_items: list[dict] = []
    for r in pg_rows:
        chunk_id = RETRIEVAL_CHUNK_OFFSET + r["id"]
        txt = r["text"] or ""
        obs_pages.append(
            {
                "chunk_id": chunk_id,
                "page": r["page"],
                "label": r["label"],
                "visual": bool(r["visual"]),
                "text": txt[:5000] if txt else "(pagina solo visiva / priva di testo estraibile)",
            }
        )
        chunks.append(
            {
                "id": chunk_id,
                "doc": -doc["id"],
                "retrieval_doc_id": doc["id"],
                "digest": doc["digest"],
                "page": r["page"],
                "label": r["label"],
                "name": doc["name"],
                "rel_path": doc["rel_path"],
                "folder_label": doc["folder_label"],
                "text": txt,
                "rects": "[]",
                "visual": int(r["visual"]),
            }
        )
        if r["visual"]:
            rendered = _render_visual_page(visual_raw, doc["mime"], r["page"])
            if rendered:
                media_items.append(
                    {
                        "chunk_id": chunk_id,
                        "name": doc["name"],
                        "page": r["page"],
                        "mime": rendered[0],
                        "data": rendered[1],
                    }
                )
    obs = {
        "doc_id": doc["id"],
        "name": doc["name"],
        "path": doc["rel_path"],
        "range": f"{s_pg}-{e_pg}",
        "pages": obs_pages,
    }
    return obs, chunks, media_items


def _run_offline_retrieval(con, matter_id: int, question: str) -> dict:
    plan_steps: list[dict] = []
    passages_by_id: dict[int, dict] = {}
    visual_media: list[dict] = []

    lib = tool_browse_library(con, matter_id)
    plan_steps.append(
        {
            "strategy": "browse_library",
            "query": "*",
            "reason": "Elenco dei documenti nelle cartelle Retrieval attive",
            "hits": len(lib["docs"]),
        }
    )

    search_res = tool_search_text(con, matter_id, question, limit=6)
    plan_steps.append(
        {
            "strategy": "search_text",
            "query": question[:160],
            "reason": "Ricerca lessicale FTS5 nell'archivio locale",
            "hits": len(search_res["hits"]),
        }
    )

    seen_ranges: set[tuple[int, int]] = set()
    for hit in search_res["hits"][:3]:
        did, pg = hit["doc_id"], hit["page"]
        if (did, pg) in seen_ranges:
            continue
        seen_ranges.add((did, pg))
        _, chunks, media = tool_read_pages(con, matter_id, did, pg, pg + 1)
        added_ids: set[int] = set()
        for ch in chunks:
            if ch["id"] in passages_by_id or len(passages_by_id) < MAX_COLLECTED_PAGES:
                passages_by_id[ch["id"]] = ch
                added_ids.add(ch["id"])
        for m in media:
            if m["chunk_id"] in added_ids and len(visual_media) < MAX_VISUAL_PAGES:
                visual_media.append(m)
        plan_steps.append(
            {
                "strategy": "read_pages",
                "query": f"pp. {pg}-{pg + 1}",
                "docFilter": hit["name"],
                "reason": "Lettura delle pagine individuate dalla ricerca",
                "hits": len(chunks),
            }
        )

    passages = list(passages_by_id.values())
    trace = [f"Retrieval locale · {len(passages)} pagine lette su {lib['total_docs']} file"]
    return {
        "passages": passages,
        "catalog": {"library": lib},
        "visual_media": visual_media,
        "plan_steps": plan_steps,
        "trace": trace,
    }


def run_agentic_retrieval(
    con,
    matter_id: int,
    question: str,
    initial_reason: str = "",
    conversation: list[dict] | None = None,
) -> dict:
    ensure_matter_indexed(matter_id, wait_seconds=20.0)
    if not key("gemini"):
        return _run_offline_retrieval(con, matter_id, question)

    t0 = time.monotonic()
    scout_model = SCOUT_MODEL
    library_snapshot = tool_browse_library(con, matter_id)

    plan_steps: list[dict] = []
    passages_by_id: dict[int, dict] = {}
    visual_media: list[dict] = []
    catalog_data: dict = {"library": library_snapshot, "outlines": []}

    scout_instructions = (
        "Agisci come ricercatore esperto incaricato di esplorare la libreria di file collegati "
        "nell'area Retrieval per rispondere alla domanda dell'utente.\n"
        "Hai a disposizione 4 micro-tool (massimo 4 iterazioni totali, massimo 3 chiamate per iterazione):\n"
        "1. browse_library(folder?, query?): elenca i file disponibili, cartelle, doc_id e pagine.\n"
        "2. get_outline(doc_id, query?): restituisce indice/capitoli o anteprima di un documento lungo.\n"
        "3. search_text(query, doc_id?): ricerca parole chiave full-text FTS5 su tutti i documenti (o su un doc_id) e restituisce pagina + snippet.\n"
        "4. read_pages(doc_id, start_page, end_page?): legge fino a 4 pagine consecutive per estrarre i passaggi da citare.\n"
        "Strategia consigliata (modalità veloce):\n"
        "- Leggi le note descrittive delle cartelle (campo 'note' in folders) quando presenti per capire quali cartelle o file privilegiare per primi.\n"
        "- Se la domanda chiede semplicemente quali file/libri sono disponibili, verifica il catalogo (browse_library) e imposta done=true.\n"
        "- Per domande contenutistiche su argomenti, norme o concetti: usa search_text e/o get_outline per trovare le pagine giuste, "
        "poi chiama SEMPRE read_pages sulle 1-3 fasce di pagine più rilevanti prima di concludere.\n"
        "- Non inventare doc_id. Fermati (done=true) appena hai raccolto abbastanza materiale."
    )
    if conversation:
        scout_instructions += (
            "\n- La richiesta può essere ellittica («e nella versione precedente?», «quella clausola»): "
            "leggila alla luce di conversazione_precedente, che riporta gli ultimi scambi con i documenti "
            "già citati, e cerca il soggetto completo invece delle parole letterali della domanda."
        )
    opening = {
        "richiesta_utente": question,
        "motivo_orchestratore": initial_reason,
        "panoramica_libreria": library_snapshot,
    }
    if conversation:
        opening["conversazione_precedente"] = conversation

    history_messages: list[dict] = [
        {"role": "user", "parts": [{"text": dump(opening)}]}
    ]

    for step_idx in range(MAX_STEPS):
        if time.monotonic() - t0 > MAX_WALL_SECONDS:
            break
        body = {
            "systemInstruction": {"parts": [{"text": scout_instructions}]},
            "contents": history_messages,
        }
        try:
            decision = gemini.generate(scout_model, "low", body, AGENT_STEP_SCHEMA)
        except HTTPException:
            if not passages_by_id and not plan_steps:
                return _run_offline_retrieval(con, matter_id, question)
            break

        calls = (decision.get("calls") or [])[:MAX_CALLS_PER_STEP]
        if not calls:
            break

        observations = []
        for call in calls:
            tool = call.get("tool")
            reason = str(call.get("reason") or "Esplorazione archivio Retrieval").strip()
            if tool == "browse_library":
                res = tool_browse_library(
                    con, matter_id, call.get("query") or "", call.get("folder") or ""
                )
                catalog_data["library"] = res
                plan_steps.append(
                    {
                        "strategy": "browse_library",
                        "query": (call.get("query") or call.get("folder") or "*")[:160],
                        "reason": reason,
                        "hits": len(res["docs"]),
                    }
                )
                observations.append({"tool": tool, "result": res})
            elif tool == "get_outline":
                did = int(call.get("doc_id") or 0)
                res = tool_get_outline(con, matter_id, did, call.get("query") or "")
                if "outline" in res:
                    catalog_data["outlines"].append(
                        {"doc_id": did, "name": res.get("name", ""), "outline": res["outline"][:40]}
                    )
                plan_steps.append(
                    {
                        "strategy": "get_outline",
                        "query": (call.get("query") or "indice")[:160],
                        "docFilter": res.get("name"),
                        "reason": reason,
                        "hits": len(res.get("outline") or []),
                    }
                )
                observations.append({"tool": tool, "result": res})
            elif tool == "search_text":
                q_str = str(call.get("query") or question).strip()
                did = int(call["doc_id"]) if call.get("doc_id") else None
                res = tool_search_text(con, matter_id, q_str, doc_id=did, limit=8)
                plan_steps.append(
                    {
                        "strategy": "search_text",
                        "query": q_str[:160],
                        "docFilter": next((h["name"] for h in res["hits"] if did and h["doc_id"] == did), None),
                        "reason": reason,
                        "hits": len(res["hits"]),
                    }
                )
                observations.append({"tool": tool, "result": res})
            elif tool == "read_pages":
                did = int(call.get("doc_id") or 0)
                sp = int(call.get("start_page") or 1)
                ep = int(call.get("end_page") or sp)
                obs, chunks, media = tool_read_pages(con, matter_id, did, sp, ep)
                added_ids: set[int] = set()
                for ch in chunks:
                    if ch["id"] in passages_by_id or len(passages_by_id) < MAX_COLLECTED_PAGES:
                        passages_by_id[ch["id"]] = ch
                        added_ids.add(ch["id"])
                for m in media:
                    if m["chunk_id"] in added_ids and len(visual_media) < MAX_VISUAL_PAGES:
                        visual_media.append(m)
                plan_steps.append(
                    {
                        "strategy": "read_pages",
                        "query": f"pp. {obs.get('range', sp)}",
                        "docFilter": obs.get("name"),
                        "reason": reason,
                        "hits": len(chunks),
                    }
                )
                observations.append({"tool": tool, "result": obs})

        if decision.get("done") or len(passages_by_id) >= MAX_COLLECTED_PAGES or step_idx == MAX_STEPS - 1:
            break

        history_messages.append({"role": "model", "parts": [{"text": dump(decision)}]})
        history_messages.append(
            {
                "role": "user",
                "parts": [
                    {
                        "text": "Esito degli strumenti (passo successivo, imposta done=true quando sei pronto):\n"
                        + dump(observations)
                    }
                ],
            }
        )

    passages = list(passages_by_id.values())
    if not plan_steps:
        plan_steps.append(
            {
                "strategy": "browse_library",
                "query": "*",
                "reason": initial_reason or "Consultazione libreria Retrieval",
                "hits": len(library_snapshot["docs"]),
            }
        )
    trace = [
        f"Retrieval agentico · {len(plan_steps)} {'azione' if len(plan_steps) == 1 else 'azioni'} · "
        f"{len(passages)} {'pagina letta' if len(passages) == 1 else 'pagine lette'}"
    ]
    return {
        "passages": passages,
        "catalog": catalog_data,
        "visual_media": visual_media,
        "plan_steps": plan_steps,
        "trace": trace,
    }
