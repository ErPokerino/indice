import json
import os
import sqlite3
from contextlib import contextmanager
from pathlib import Path

from dotenv import dotenv_values

ROOT = Path(__file__).resolve().parents[1]
MODELS = {"gemini-4-hydrogen": "Hydrogen", "gemini-4-neon": "Neon"}
LEVELS = {"low": "Basso", "medium": "Medio", "high": "Alto", "xhigh": "Massimo"}
TOOLS = {
    "retrieval": "Retrieval",
    "web": "Ricerca web",
}
DEFAULT_PROMPT = (
    "Sei un assistente per uno studio legale italiano. Rispondi nella lingua della domanda. "
    "Distingui i fatti documentati dalle ipotesi. Quando manca un riscontro, dichiaralo. "
    "Quando compili un modello di documento, integra tutte le indicazioni fornite dall'utente in chat "
    "e chiedi o segnala con [DA COMPLETARE: ...] solo i dati mancanti. "
    "Quando utile o richiesto, presenta i dati comparativi e cronologici con tabelle strutturate o grafici."
)


def data_dir():
    path = Path(os.getenv("INDICE_DATA_DIR", str(ROOT / ".indice"))).resolve()
    (path / "files").mkdir(parents=True, exist_ok=True)
    return path


def mask_key(val: str) -> str:
    if not val:
        return ""
    if len(val) <= 8:
        return "••••"
    return f"{val[:4]}••••{val[-4:]}"


def _db_api_key(name: str) -> str:
    db_path = data_dir() / "indice.sqlite3"
    if not db_path.exists():
        return ""
    try:
        con = sqlite3.connect(db_path, timeout=5)
        try:
            row = con.execute(
                "SELECT value FROM secrets WHERE name=?", (name,)
            ).fetchone()
            return (row[0] or "").strip() if row else ""
        finally:
            con.close()
    except sqlite3.Error:
        return ""


def key_info(provider: str = "gemini") -> dict:
    names = ("GEMINI_API_KEY", "GOOGLE_API_KEY") if provider == "gemini" else ("TAVILY_API_KEY",)
    db_val = _db_api_key(f"{provider}_api_key")
    if db_val:
        return {
            "key": db_val,
            "source": "app",
            "configured": True,
            "masked": mask_key(db_val),
        }
    in_env = any(name in os.environ for name in names)
    values = os.environ if in_env else dotenv_values(ROOT / ".env")
    value = next((values[name].strip() for name in names if (values.get(name) or "").strip()), "")
    source = ("env" if in_env else "dotenv") if value else "none"
    return {"key": value, "source": source, "configured": bool(value), "masked": mask_key(value)}


def public_key_info(provider: str = "gemini") -> dict:
    info = key_info(provider)
    return {
        "configured": info["configured"],
        "source": info["source"],
        "masked": info["masked"],
    }


def key(provider: str = "gemini") -> str:
    return key_info(provider)["key"]


def save_api_key(con, raw_key: str, provider: str = "gemini"):
    cleaned = raw_key.strip()
    name = f"{provider}_api_key"
    if not cleaned:
        con.execute("DELETE FROM secrets WHERE name=?", (name,))
    else:
        con.execute(
            "INSERT INTO secrets(name, value, updated_at) VALUES(?, ?, CURRENT_TIMESTAMP) "
            "ON CONFLICT(name) DO UPDATE SET value=excluded.value, updated_at=CURRENT_TIMESTAMP",
            (name, cleaned),
        )


def dump(value):
    return json.dumps(value, ensure_ascii=False)


@contextmanager
def db():
    con = sqlite3.connect(data_dir() / "indice.sqlite3", timeout=30)
    con.row_factory = sqlite3.Row
    con.execute("PRAGMA foreign_keys=ON")
    try:
        with con:
            yield con
    finally:
        con.close()


def rows(con, sql, args=()):
    return [dict(r) for r in con.execute(sql, args)]


def normalize_config(raw: dict) -> dict:
    raw_tools = [t for t in (raw.get("tools") or []) if isinstance(t, str)]
    valid_tools = list(dict.fromkeys(t for t in raw_tools if t in TOOLS))
    if not valid_tools and any(t not in TOOLS for t in raw_tools):
        if "search" in raw_tools:
            valid_tools.append("retrieval")
        valid_tools.append("web")
    model = raw.get("model") if raw.get("model") in MODELS else "gemini-4-hydrogen"
    level = raw.get("level") if raw.get("level") in LEVELS else "low"
    prompt = raw.get("prompt") if isinstance(raw.get("prompt"), str) and raw.get("prompt").strip() else DEFAULT_PROMPT
    return {
        "version": int(raw.get("version") or 1),
        "prompt": prompt,
        "model": model,
        "level": level,
        "tools": valid_tools,
    }


def settings(con):
    raw = json.loads(
        con.execute("SELECT value FROM configs ORDER BY id DESC LIMIT 1").fetchone()[0]
    )
    return normalize_config(raw)


def _ensure_column(con, table: str, column: str, definition: str):
    existing = {
        r["name"] for r in con.execute(f"PRAGMA table_info({table})").fetchall()
    }
    if column not in existing:
        con.execute(f"ALTER TABLE {table} ADD COLUMN {column} {definition}")


def _migrate_document_identity(con):
    # The old uniqueness rule merged copies from independent folders or uploads.
    # Rebuild the table without changing the IDs used in the index and in turns.
    schema = con.execute(
        "SELECT sql FROM sqlite_schema WHERE name='docs'"
    ).fetchone()[0]
    if "AUTOINCREMENT" in schema:
        return
    con.commit()
    con.execute("PRAGMA foreign_keys=OFF")
    try:
        with con:
            con.execute("BEGIN IMMEDIATE")
            schema = con.execute(
                "SELECT sql FROM sqlite_schema WHERE name='docs'"
            ).fetchone()[0]
            if "AUTOINCREMENT" in schema:
                return
            con.execute("""
                CREATE TABLE docs_new(
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    matter INTEGER NOT NULL REFERENCES matters,
                    name TEXT NOT NULL, file TEXT NOT NULL, mime TEXT,
                    pages INTEGER NOT NULL, folder_id INTEGER, rel_path TEXT,
                    source_mtime REAL
                )
            """)
            con.execute("""
                INSERT INTO docs_new(id,matter,name,file,mime,pages,folder_id,rel_path,source_mtime)
                SELECT id,matter,name,file,mime,pages,folder_id,rel_path,source_mtime FROM docs
            """)
            con.execute("DROP TABLE docs")
            con.execute("ALTER TABLE docs_new RENAME TO docs")
            con.execute("""
                INSERT INTO sqlite_sequence(name,seq)
                SELECT 'docs', 0
                WHERE NOT EXISTS (SELECT 1 FROM sqlite_sequence WHERE name='docs')
            """)
            con.execute("""
                UPDATE sqlite_sequence
                SET seq=MAX(seq, COALESCE((
                    SELECT MAX(CAST(json_extract(source.value, '$.doc') AS INTEGER))
                    FROM turns, json_each(turns.result, '$.sources') AS source
                ), 0))
                WHERE name='docs'
            """)
            if con.execute("PRAGMA foreign_key_check(chunks)").fetchone():
                raise sqlite3.IntegrityError("Riferimenti ai documenti non validi.")
    finally:
        con.execute("PRAGMA foreign_keys=ON")


def setup(con):
    con.executescript("""
    PRAGMA journal_mode=WAL;
    CREATE TABLE IF NOT EXISTS matters(id INTEGER PRIMARY KEY, name TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS matter_folders(
        id INTEGER PRIMARY KEY,
        matter INTEGER NOT NULL REFERENCES matters,
        label TEXT NOT NULL,
        path TEXT NOT NULL,
        recursive INTEGER NOT NULL DEFAULT 1,
        enabled INTEGER NOT NULL DEFAULT 1,
        last_sync TEXT,
        file_count INTEGER NOT NULL DEFAULT 0,
        note TEXT NOT NULL DEFAULT '',
        UNIQUE(matter, path)
    );
    CREATE TABLE IF NOT EXISTS docs(
        id INTEGER PRIMARY KEY,
        matter INTEGER NOT NULL REFERENCES matters,
        name TEXT NOT NULL,
        file TEXT NOT NULL,
        mime TEXT,
        pages INTEGER NOT NULL,
        folder_id INTEGER,
        rel_path TEXT,
        source_mtime REAL,
        note TEXT NOT NULL DEFAULT '',
        UNIQUE(matter,name,file)
    );
    CREATE TABLE IF NOT EXISTS chunks(id INTEGER PRIMARY KEY, doc INTEGER NOT NULL REFERENCES docs, page INTEGER, label TEXT, text TEXT NOT NULL, rects TEXT, visual INTEGER NOT NULL DEFAULT 0, vector BLOB);
    CREATE INDEX IF NOT EXISTS chunks_doc ON chunks(doc);
    CREATE VIRTUAL TABLE IF NOT EXISTS search_index USING fts5(text, tokenize='unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS retrieval_docs(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        folder_id INTEGER NOT NULL REFERENCES matter_folders(id) ON DELETE CASCADE,
        matter INTEGER NOT NULL REFERENCES matters(id) ON DELETE CASCADE,
        rel_path TEXT NOT NULL,
        abs_path TEXT NOT NULL,
        name TEXT NOT NULL,
        mime TEXT NOT NULL,
        size INTEGER NOT NULL DEFAULT 0,
        mtime REAL NOT NULL DEFAULT 0,
        pages INTEGER NOT NULL DEFAULT 0,
        visual_pages INTEGER NOT NULL DEFAULT 0,
        outline TEXT NOT NULL DEFAULT '[]',
        indexed_at TEXT,
        error TEXT NOT NULL DEFAULT '',
        UNIQUE(folder_id, rel_path)
    );
    CREATE INDEX IF NOT EXISTS retrieval_docs_matter ON retrieval_docs(matter, folder_id);
    CREATE TABLE IF NOT EXISTS retrieval_pages(
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        doc_id INTEGER NOT NULL REFERENCES retrieval_docs(id) ON DELETE CASCADE,
        page INTEGER NOT NULL,
        label TEXT NOT NULL,
        text TEXT NOT NULL,
        visual INTEGER NOT NULL DEFAULT 0,
        UNIQUE(doc_id, page)
    );
    CREATE INDEX IF NOT EXISTS retrieval_pages_doc ON retrieval_pages(doc_id, page);
    CREATE VIRTUAL TABLE IF NOT EXISTS retrieval_fts USING fts5(title, text, tokenize='unicode61 remove_diacritics 2');
    CREATE TABLE IF NOT EXISTS sessions(id INTEGER PRIMARY KEY, matter INTEGER NOT NULL REFERENCES matters, title TEXT, selected TEXT NOT NULL, model TEXT, level TEXT, revision INTEGER NOT NULL DEFAULT 0);
    CREATE TABLE IF NOT EXISTS turns(id INTEGER PRIMARY KEY, session INTEGER NOT NULL REFERENCES sessions, request TEXT NOT NULL, result TEXT NOT NULL, nonce TEXT, UNIQUE(session,nonce));
    CREATE TABLE IF NOT EXISTS demo_seeds(name TEXT PRIMARY KEY);
    CREATE TABLE IF NOT EXISTS configs(id INTEGER PRIMARY KEY, value TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS templates(
        id INTEGER PRIMARY KEY,
        version INTEGER NOT NULL,
        name TEXT NOT NULL UNIQUE,
        purpose TEXT,
        sections TEXT,
        fields TEXT,
        instructions TEXT,
        category TEXT NOT NULL DEFAULT 'Generale',
        tone TEXT NOT NULL DEFAULT 'Professionale chiaro',
        audience TEXT NOT NULL DEFAULT 'Cliente',
        jurisdiction TEXT NOT NULL DEFAULT 'Diritto italiano',
        output_format TEXT NOT NULL DEFAULT 'Documento strutturato',
        clause_rules TEXT NOT NULL DEFAULT '',
        custom_attrs TEXT NOT NULL DEFAULT '[]'
    );
    CREATE TABLE IF NOT EXISTS template_examples(
        id INTEGER PRIMARY KEY,
        template_id INTEGER NOT NULL REFERENCES templates,
        name TEXT NOT NULL,
        file TEXT,
        mime TEXT,
        extracted_text TEXT NOT NULL,
        notes TEXT NOT NULL DEFAULT '',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    CREATE TABLE IF NOT EXISTS secrets(
        name TEXT PRIMARY KEY,
        value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
    );
    """)
    _ensure_column(con, "matter_folders", "index_status", "TEXT NOT NULL DEFAULT 'idle'")
    _ensure_column(con, "matter_folders", "indexed_files", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(con, "matter_folders", "indexed_pages", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(con, "matter_folders", "index_error", "TEXT NOT NULL DEFAULT ''")
    _ensure_column(con, "docs", "folder_id", "INTEGER")
    _ensure_column(con, "docs", "rel_path", "TEXT")
    _ensure_column(con, "docs", "source_mtime", "REAL")
    _ensure_column(con, "sessions", "title_custom", "INTEGER NOT NULL DEFAULT 0")
    _ensure_column(con, "sessions", "disabled_tools", "TEXT NOT NULL DEFAULT '[]'")
    _ensure_column(con, "retrieval_docs", "digest", "TEXT NOT NULL DEFAULT ''")
    _ensure_column(con, "templates", "category", "TEXT NOT NULL DEFAULT 'Generale'")
    _ensure_column(
        con, "templates", "tone", "TEXT NOT NULL DEFAULT 'Professionale chiaro'"
    )
    _ensure_column(con, "templates", "audience", "TEXT NOT NULL DEFAULT 'Cliente'")
    _ensure_column(
        con, "templates", "jurisdiction", "TEXT NOT NULL DEFAULT 'Diritto italiano'"
    )
    _ensure_column(
        con,
        "templates",
        "output_format",
        "TEXT NOT NULL DEFAULT 'Documento strutturato'",
    )
    _ensure_column(con, "templates", "clause_rules", "TEXT NOT NULL DEFAULT ''")
    _ensure_column(con, "templates", "custom_attrs", "TEXT NOT NULL DEFAULT '[]'")
    _migrate_document_identity(con)
    _ensure_column(con, "matter_folders", "note", "TEXT NOT NULL DEFAULT ''")
    _ensure_column(con, "docs", "note", "TEXT NOT NULL DEFAULT ''")
    con.execute("""
        CREATE UNIQUE INDEX IF NOT EXISTS docs_upload
        ON docs(matter, name, file) WHERE folder_id IS NULL
    """)
    con.execute("""
        CREATE INDEX IF NOT EXISTS docs_folder_path
        ON docs(folder_id, rel_path) WHERE folder_id IS NOT NULL
    """)


def cleanup_orphan_files(con, filenames):
    files_dir = data_dir() / "files"
    for fname in set(filenames or []):
        if not fname:
            continue
        in_docs = con.execute(
            "SELECT 1 FROM docs WHERE file=? LIMIT 1", (fname,)
        ).fetchone()
        in_examples = con.execute(
            "SELECT 1 FROM template_examples WHERE file=? LIMIT 1", (fname,)
        ).fetchone()
        if not in_docs and not in_examples:
            target = files_dir / fname
            if target.exists():
                try:
                    target.unlink()
                except OSError:
                    pass


def new_session(con, matter, title, selected=None):
    cfg = settings(con)
    return con.execute(
        "INSERT INTO sessions(matter,title,selected,model,level) VALUES(?,?,?,?,?)",
        (matter, title, dump(selected or []), cfg["model"], cfg["level"]),
    ).lastrowid
