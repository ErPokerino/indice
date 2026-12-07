import re
from contextlib import contextmanager
from datetime import datetime, timezone
from pathlib import Path, PureWindowsPath
from uuid import uuid4

from fastapi import HTTPException
from pydantic import BaseModel, Field

from .documents import count_folder_files, export_markdown_to_docx
from .store import data_dir


class ArchiveDestination(BaseModel):
    filename: str = Field(min_length=1, max_length=190)
    folder_id: int | None = Field(default=None, gt=0)
    new_folder: str | None = Field(default=None, max_length=100)
    directory: str | None = Field(default=None, max_length=1000)
    request: str = Field(pattern=r"^[a-zA-Z0-9-]{8,64}$")


def component(value: str, label: str) -> str:
    value = value.strip()
    if (not value or value.startswith((".", "~$")) or value.endswith(".")
            or re.search(r'[<>:"/\\|?*\x00-\x1f]', value)
            or PureWindowsPath(value).is_reserved()):
        raise HTTPException(422, f"Il nome {label} contiene caratteri non consentiti.")
    return value


@contextmanager
def archive_copy(con, matter, destination, document):
    """Commit the draft and its archived Word copy together, remove the file on rollback."""
    if destination is None:
        yield None
        return
    filename = component(destination.filename, "del file")
    if not filename.lower().endswith(".docx"):
        filename += ".docx"
    raw = export_markdown_to_docx(document["title"], document["content"])
    if sum(bool(x) for x in (destination.folder_id, destination.new_folder, destination.directory)) > 1:
        raise HTTPException(422, "Scegli una sola destinazione.")
    managed = not destination.folder_id and not destination.directory
    if destination.folder_id:
        folder = con.execute(
            "SELECT * FROM matter_folders WHERE id=? AND matter=? AND enabled=1",
            (destination.folder_id, matter),
        ).fetchone()
        if not folder:
            raise HTTPException(422, "Scegli una cartella attiva della pratica.")
        root = Path(folder["path"])
        if not root.is_dir():
            raise HTTPException(409, "La cartella scelta non è disponibile.")
        fid, label, recursive = folder["id"], folder["label"], bool(folder["recursive"])
    elif destination.directory:
        path = Path(destination.directory)
        if not path.is_absolute() or not path.is_dir():
            raise HTTPException(422, "Scegli una cartella esistente del computer.")
        root = path.resolve()
        stored = con.execute("SELECT * FROM matter_folders WHERE matter=? AND path=?", (matter, str(root))).fetchone()
        if stored and not stored["enabled"]:
            raise HTTPException(409, "Questa cartella è in pausa. Riattivala o scegli un’altra destinazione.")
        label = stored["label"] if stored else root.name or str(root)
        recursive = bool(stored["recursive"]) if stored else False
        fid = stored["id"] if stored else con.execute(
            "INSERT INTO matter_folders(matter,label,path,recursive,enabled) VALUES(?,?,?,0,1)",
            (matter, label, str(root)),
        ).lastrowid
    else:
        label = component(destination.new_folder or "Documenti della pratica", "della cartella")
        existing = con.execute(
            "SELECT 1 FROM matter_folders WHERE matter=? AND label=? COLLATE NOCASE", (matter, label)
        ).fetchone()
        if existing:
            raise HTTPException(409, "Esiste già una cartella con questo nome. Selezionala dall’elenco.")
        root = data_dir() / "archivio" / uuid4().hex / label
        recursive = True
        fid = con.execute(
            "INSERT INTO matter_folders(matter,label,path,recursive,enabled) VALUES(?,?,?,1,1)",
            (matter, label, str(root)),
        ).lastrowid

    target = root / filename
    created = False
    try:
        if managed:
            root.mkdir(parents=True)
        with target.open("xb") as output:
            created = True
            output.write(raw)
        supported_count, _, _ = count_folder_files(root, recursive)
        now = datetime.now(timezone.utc).isoformat(timespec="seconds")
        con.execute(
            "UPDATE matter_folders SET file_count=?, last_sync=?, index_status='idle' WHERE id=?",
            (supported_count, now, fid),
        )
        yield dict(
            folderId=fid,
            folder=label,
            filename=filename,
            path=str(target),
            request=destination.request,
            at=now,
        )
    except BaseException as exc:
        if created:
            target.unlink(missing_ok=True)
        if managed and root.is_dir():
            root.rmdir()
            root.parent.rmdir()
        if isinstance(exc, FileExistsError):
            raise HTTPException(409, "Questo file esiste già. Scegli un altro nome.") from exc
        if isinstance(exc, OSError):
            raise HTTPException(409, "Impossibile scrivere nella cartella scelta. Verifica il percorso e i permessi.") from exc
        raise
