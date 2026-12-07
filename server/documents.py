import csv
import email
import hashlib
import html
import io
import json
import os
import re
import string
import zipfile
from datetime import datetime, timezone
from email import policy as email_policy
from pathlib import Path
from uuid import uuid4
from xml.etree import ElementTree as ET

import pymupdf

fitz = pymupdf
from docx import Document
from docx.shared import Pt
from fastapi import HTTPException
from markdown_it import MarkdownIt
from openpyxl import load_workbook
from openpyxl.utils import get_column_letter
from PIL import Image

from .store import ROOT, data_dir, dump

MIME = {
    ".pdf": "application/pdf",
    ".docx": "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
    ".eml": "message/rfc822",
    ".xlsx": "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
    ".txt": "text/plain",
    ".md": "text/markdown",
    ".csv": "text/csv",
    ".png": "image/png",
    ".jpg": "image/jpeg",
    ".jpeg": "image/jpeg",
}

W_NS = "{http://schemas.openxmlformats.org/wordprocessingml/2006/main}"
MC_FALLBACK = "{http://schemas.openxmlformats.org/markup-compatibility/2006}Fallback"
MAX_EML_DEPTH = 4

SKIP_DIRS = {
    ".git",
    "node_modules",
    ".venv",
    "venv",
    "__pycache__",
    ".indice",
    ".ruff_cache",
    "dist",
    "build",
    "$RECYCLE.BIN",
    "System Volume Information",
}
MAX_SCAN_FILES = 10000


def fragment(label, text, page=None, rects=None, visual=False):
    return (page, label, text, dump(rects or []), int(visual))


def blocks(label, text):
    for start in range(0, len(text), 3000):
        yield fragment(label, text[start : start + 3000])


def _to_roman(n: int) -> str:
    out = ""
    for value, digits in (
        (1000, "m"), (900, "cm"), (500, "d"), (400, "cd"),
        (100, "c"), (90, "xc"), (50, "l"), (40, "xl"),
        (10, "x"), (9, "ix"), (5, "v"), (4, "iv"), (1, "i"),
    ):
        out += digits * (n // value)
        n %= value
    return out


_DOCX_NUMBER_FORMATS = {
    "decimal": str,
    "decimalZero": lambda n: f"{n:02d}",
    "lowerLetter": lambda n: chr(97 + (n - 1) % 26) * ((n - 1) // 26 + 1),
    "upperLetter": lambda n: chr(65 + (n - 1) % 26) * ((n - 1) // 26 + 1),
    "lowerRoman": _to_roman,
    "upperRoman": lambda n: _to_roman(n).upper(),
    "none": lambda n: "",
}


def _xml_val(el, child: str) -> str | None:
    found = el.find(W_NS + child) if el is not None else None
    return found.get(W_NS + "val") if found is not None else None


class _DocxNumbering:
    """Resolve Word automatic paragraph numbering and heading levels from styles/numbering XML."""

    def __init__(self, z: zipfile.ZipFile):
        def part(name: str):
            return ET.fromstring(z.read(name)) if name in z.namelist() else ET.Element("none")

        self.style_numpr: dict[str, ET.Element] = {}
        self.style_parent: dict[str, str | None] = {}
        self.style_name: dict[str, str] = {}
        self.style_outline: dict[str, int] = {}
        for style in part("word/styles.xml").findall(W_NS + "style"):
            sid = style.get(W_NS + "styleId")
            if not sid:
                continue
            self.style_parent[sid] = _xml_val(style, "basedOn")
            if sname := _xml_val(style, "name"):
                self.style_name[sid] = sname
            if (numpr := style.find(f"{W_NS}pPr/{W_NS}numPr")) is not None:
                self.style_numpr[sid] = numpr
            if (ol := _xml_val(style.find(W_NS + "pPr"), "outlineLvl")) is not None and ol.isdigit():
                lvl = int(ol)
                if 0 <= lvl <= 5:
                    self.style_outline[sid] = lvl + 1

        numbering = part("word/numbering.xml")
        self.levels: dict[str, dict[int, ET.Element]] = {}
        links: dict[str, str | None] = {}
        for abstract in numbering.findall(W_NS + "abstractNum"):
            aid = abstract.get(W_NS + "abstractNumId")
            if not aid:
                continue
            self.levels[aid] = {
                int(lvl.get(W_NS + "ilvl")): lvl
                for lvl in abstract.findall(W_NS + "lvl")
                if (lvl.get(W_NS + "ilvl") or "").isdigit()
            }
            links[aid] = _xml_val(abstract, "numStyleLink")

        self.nums: dict[str, list] = {}
        for num in numbering.findall(W_NS + "num"):
            nid = num.get(W_NS + "numId")
            if not nid:
                continue
            overrides = num.findall(W_NS + "lvlOverride")
            starts = {
                int(o.get(W_NS + "ilvl")): int(_xml_val(o, "startOverride"))
                for o in overrides
                if (o.get(W_NS + "ilvl") or "").isdigit()
                and (_xml_val(o, "startOverride") or "").lstrip("-").isdigit()
            }
            formats = {
                int(o.get(W_NS + "ilvl")): o.find(W_NS + "lvl")
                for o in overrides
                if (o.get(W_NS + "ilvl") or "").isdigit() and o.find(W_NS + "lvl") is not None
            }
            self.nums[nid] = [_xml_val(num, "abstractNumId"), starts, formats]

        for entry in self.nums.values():
            if (style := links.get(entry[0])) and (linked := _xml_val(self.style_numpr.get(style), "numId")) in self.nums:
                entry[0] = self.nums[linked][0]

        self.counts: dict[str, dict[int, int]] = {}
        self.used: set[str] = set()

    def levels_of(self, num_id: str) -> dict[int, ET.Element]:
        aid, _, formats = self.nums[num_id]
        return {**self.levels.get(aid, {}), **formats}

    def heading_level(self, paragraph: ET.Element) -> int | None:
        ppr = paragraph.find(W_NS + "pPr")
        if (ol := _xml_val(ppr, "outlineLvl")) is not None and ol.isdigit():
            lvl = int(ol)
            if 0 <= lvl <= 5:
                return lvl + 1
        style = _xml_val(ppr, "pStyle")
        seen: set[str] = set()
        while style and style not in seen:
            seen.add(style)
            sname = self.style_name.get(style, style)
            if re.match(r"^(?:heading|titolo)\b", sname, re.I):
                m = re.search(r"(\d+)", sname)
                return min(6, max(1, int(m.group(1)))) if m else 1
            if style in self.style_outline:
                return self.style_outline[style]
            style = self.style_parent.get(style)
        return None

    def numbering_of(self, paragraph: ET.Element):
        ppr = paragraph.find(W_NS + "pPr")
        chain = [ppr.find(W_NS + "numPr") if ppr is not None else None]
        styles: list[str] = []
        style = _xml_val(ppr, "pStyle")
        while style and style not in styles:
            styles.append(style)
            chain.append(self.style_numpr.get(style))
            style = self.style_parent.get(style)

        def inherited(name: str):
            return next((v for v in (_xml_val(numpr, name) for numpr in chain) if v is not None), None)

        num_id, ilvl = inherited("numId"), inherited("ilvl")
        if ilvl is None and num_id in self.nums:
            ilvl = next((i for i, lvl in self.levels_of(num_id).items() if _xml_val(lvl, "pStyle") in styles), 0)
        return num_id, int(ilvl or 0)

    def label(self, paragraph: ET.Element) -> str:
        num_id, ilvl = self.numbering_of(paragraph)
        if num_id not in self.nums:
            return ""
        aid, starts, _ = self.nums[num_id]
        levels = self.levels_of(num_id)
        if ilvl not in levels:
            return ""

        def start(i: int) -> int:
            raw_start = _xml_val(levels.get(i), "start")
            return starts[i] if i in starts else int(raw_start) if (raw_start or "").lstrip("-").isdigit() else 1

        counts = self.counts.setdefault(aid, {})
        if num_id not in self.used:
            self.used.add(num_id)
            for i in [i for i in counts if starts and i >= min(starts)]:
                del counts[i]
        for deeper in [i for i in counts if i > ilvl]:
            del counts[deeper]
        counts[ilvl] = counts[ilvl] + 1 if ilvl in counts else start(ilvl)
        lvl = levels[ilvl]
        if _xml_val(lvl, "numFmt") == "bullet":
            return "•"
        legal = lvl.find(W_NS + "isLgl") is not None

        def number(match):
            i = int(match.group(1)) - 1
            fmt = "decimal" if legal else _xml_val(levels.get(i), "numFmt")
            return _DOCX_NUMBER_FORMATS.get(fmt, str)(counts.get(i, start(i)))

        return re.sub(r"%([1-9])", number, _xml_val(lvl, "lvlText") or "").strip()


def _docx_inline(el: ET.Element, out: list[str] | None = None) -> list[str]:
    if out is None:
        out = []
    for child in el:
        tag = child.tag
        if tag in (W_NS + "t", W_NS + "delText"):
            out.append(child.text or "")
        elif tag == W_NS + "tab":
            out.append("\t")
        elif tag in (W_NS + "br", W_NS + "cr"):
            out.append("\n")
        elif tag in (W_NS + "ins", W_NS + "moveTo"):
            inner = "".join(_docx_inline(child, []))
            if inner:
                out.append(f"[inserito: {inner}]")
        elif tag in (W_NS + "del", W_NS + "moveFrom"):
            inner = "".join(_docx_inline(child, []))
            if inner:
                out.append(f"[eliminato: {inner}]")
        elif tag == W_NS + "commentReference":
            cid = child.get(W_NS + "id")
            if cid is not None:
                out.append(f"[commento {cid}]")
        elif tag in (W_NS + "footnoteReference", W_NS + "endnoteReference"):
            nid = child.get(W_NS + "id")
            if nid is not None:
                out.append(f"[nota {nid}]")
        elif tag not in (W_NS + "pPr", W_NS + "rPr", W_NS + "instrText", MC_FALLBACK):
            _docx_inline(child, out)
    return out


def _docx_collect_paragraphs(el: ET.Element, numbering: _DocxNumbering | None = None) -> list[str]:
    texts: list[str] = []
    for child in el:
        if child.tag == W_NS + "p":
            label = numbering.label(child) if numbering else ""
            raw_text = "".join(_docx_inline(child, []))
            full = f"{label} {raw_text}".strip() if label else raw_text.strip()
            if full:
                texts.append(full)
        elif child.tag == W_NS + "tbl":
            for row in child.findall(W_NS + "tr"):
                cells = [
                    " / ".join(_docx_collect_paragraphs(tc, numbering))
                    for tc in row.findall(W_NS + "tc")
                ]
                if any(cells):
                    texts.append(" | ".join(cells))
        elif child.tag in (W_NS + "sdt", W_NS + "sdtContent", W_NS + "txbxContent"):
            texts.extend(_docx_collect_paragraphs(child, numbering))
    return texts


def _docx_body_items(el: ET.Element):
    for child in el:
        if child.tag in (W_NS + "p", W_NS + "tbl"):
            yield child
        elif child.tag in (W_NS + "sdt", W_NS + "sdtContent", W_NS + "body"):
            yield from _docx_body_items(child)


def extract_docx_entries(raw: bytes) -> list[tuple[str, str, int | None]]:
    """Extract DOCX paragraphs, tables, tracked changes, comments, notes, headers, and footers."""
    stream = io.BytesIO(raw)
    with zipfile.ZipFile(stream) as z:
        if sum(i.file_size for i in z.infolist()) > 100_000_000:
            raise ValueError("Documento Office troppo grande dopo la decompressione.")
        names = set(z.namelist())
        if "word/document.xml" not in names:
            raise ValueError("Struttura DOCX non valida (manca word/document.xml).")

        entries: list[tuple[str, str, int | None]] = []
        numbering = _DocxNumbering(z)
        body = ET.fromstring(z.read("word/document.xml"))
        body_el = body.find(W_NS + "body")
        root_el = body_el if body_el is not None else body

        for i, item in enumerate(_docx_body_items(root_el), 1):
            if item.tag == W_NS + "p":
                lbl = numbering.label(item)
                raw_text = "".join(_docx_inline(item, []))
                text = f"{lbl} {raw_text}".strip() if lbl else raw_text.strip()
                if text:
                    entries.append((f"Paragrafo {i}", text, numbering.heading_level(item)))
            elif item.tag == W_NS + "tbl":
                for n, row in enumerate(item.findall(W_NS + "tr"), 1):
                    cells = [
                        " / ".join(_docx_collect_paragraphs(tc, numbering))
                        for tc in row.findall(W_NS + "tc")
                    ]
                    if any(cells):
                        entries.append((f"Tabella {i} · riga {n}", " | ".join(cells), None))

        seen_hf: set[tuple[str, str]] = set()
        for kind, prefix in (("header", "Intestazione"), ("footer", "Piè di pagina")):
            for name in sorted(n for n in names if re.fullmatch(rf"word/{kind}\d*\.xml", n)):
                txt = " ".join(_docx_collect_paragraphs(ET.fromstring(z.read(name)))).strip()
                if txt and (prefix, txt) not in seen_hf:
                    seen_hf.add((prefix, txt))
                    entries.append((prefix, txt, None))

        for xml_name, tag_name, prefix in (
            ("word/footnotes.xml", "footnote", "Nota"),
            ("word/endnotes.xml", "endnote", "Nota finale"),
            ("word/comments.xml", "comment", "Commento"),
        ):
            if xml_name not in names:
                continue
            for note in ET.fromstring(z.read(xml_name)).findall(W_NS + tag_name):
                if note.get(W_NS + "type") in ("separator", "continuationSeparator"):
                    continue
                nid = note.get(W_NS + "id") or ""
                author = (note.get(W_NS + "author") or "").strip()
                txt = " ".join(_docx_collect_paragraphs(note)).strip()
                if not txt:
                    continue
                lbl = f"{prefix} {nid}".strip()
                if author:
                    lbl += f" ({author})"
                entries.append((lbl, txt, None))

        return entries


def _html_to_text(markup: str) -> str:
    cleaned = re.sub(r"(?is)<(script|style)\b.*?</\1>", "", markup)
    cleaned = re.sub(r"(?i)<(br|p|div|tr|li|h[1-6])\b[^>]*>", "\n", cleaned)
    cleaned = re.sub(r"<[^>]+>", "", cleaned)
    return re.sub(r"\n\s*\n+", "\n\n", html.unescape(cleaned)).strip()


def _decode_bytes(raw: bytes) -> str:
    try:
        return raw.decode("utf-8-sig")
    except UnicodeDecodeError:
        return raw.decode("cp1252", errors="replace")


def extract_eml_entries(raw: bytes, _depth: int = 0) -> list[tuple[str, str]]:
    """Extract headers, plain/HTML body, and supported attachments from an EML file."""
    if _depth > MAX_EML_DEPTH:
        return [("Avviso email", "[Nidificazione email troppo profonda per ulteriori allegati]")]
    if b"\x00" in raw:
        raise ValueError("Il file EML non contiene testo leggibile.")

    msg = email.message_from_bytes(raw, policy=email_policy.default)
    entries: list[tuple[str, str]] = []

    headers = [f"{h}: {msg[h]}" for h in ("From", "To", "Cc", "Date", "Subject") if msg[h]]
    if headers:
        entries.append(("Intestazioni email", "\n".join(headers)))

    body = msg.get_body(preferencelist=("plain", "html"))
    if body is not None:
        try:
            body_raw = body.get_content()
            if not isinstance(body_raw, str):
                body_raw = _decode_bytes(bytes(body_raw))
        except (LookupError, UnicodeDecodeError, ValueError):
            payload = body.get_payload(decode=True) or b""
            body_raw = _decode_bytes(payload)
        body_text = _html_to_text(body_raw) if body.get_content_type() == "text/html" else body_raw.strip()
        for n, line in enumerate(body_text.splitlines(), 1):
            if line.strip():
                entries.append((f"Corpo email · riga {n}", line))

    for part in msg.iter_attachments():
        raw_name = part.get_filename() or part.get_content_type() or "allegato"
        att_name = Path(raw_name.replace("\\", "/")).name
        att_ext = Path(att_name).suffix.lower()
        ctype = part.get_content_type()
        try:
            if ctype == "message/rfc822":
                inner_obj = part.get_content()
                inner_raw = (
                    inner_obj.as_bytes()
                    if hasattr(inner_obj, "as_bytes")
                    else (part.get_payload(decode=True) or b"")
                )
                for sub_lbl, sub_txt in extract_eml_entries(inner_raw, _depth + 1):
                    entries.append((f"Email allegata: {att_name} · {sub_lbl}", sub_txt))
            elif att_ext in MIME and att_ext not in (".png", ".jpg", ".jpeg"):
                att_raw = part.get_payload(decode=True)
                if not att_raw:
                    continue
                if len(att_raw) > 32 * 1024 * 1024:
                    entries.append((f"Allegato: {att_name}", "[Allegato troppo grande (> 32 MB)]"))
                    continue
                if att_ext == ".eml":
                    for sub_lbl, sub_txt in extract_eml_entries(att_raw, _depth + 1):
                        entries.append((f"Email allegata: {att_name} · {sub_lbl}", sub_txt))
                else:
                    _, sub_parts = extract(att_raw, att_ext)
                    for _, sub_lbl, sub_txt, _, is_vis in sub_parts:
                        text_val = sub_txt.strip() if sub_txt.strip() else (
                            "[Pagina PDF scansionata senza testo estraibile]" if is_vis else ""
                        )
                        if text_val:
                            entries.append((f"Allegato: {att_name} · {sub_lbl}", text_val))
            else:
                entries.append(
                    (f"Allegato: {att_name}", f"[Allegato non letto automaticamente: {att_name} ({ctype})]")
                )
        except Exception as e:
            entries.append((f"Allegato: {att_name}", f"[Allegato non leggibile: {e}]"))

    if not entries:
        raise ValueError("Il file EML non contiene contenuti leggibili.")
    return entries


def extract(raw, ext):
    stream = io.BytesIO(raw)
    parts = []
    pages = 1
    if ext == ".xlsx":
        with zipfile.ZipFile(stream) as z:
            if sum(i.file_size for i in z.infolist()) > 100_000_000:
                raise ValueError(
                    "Documento Office troppo grande dopo la decompressione."
                )
        stream.seek(0)
    if ext == ".pdf":
        with fitz.open(stream=raw, filetype="pdf") as pdf:
            if pdf.needs_pass or not len(pdf):
                raise ValueError("Il PDF è vuoto o protetto da password.")
            pages = len(pdf)
            for i, page in enumerate(pdf, 1):
                before = len(parts)
                for block in page.get_text("blocks", sort=True):
                    content = block[4].strip()
                    if not content or (len(block) > 6 and block[6] != 0):
                        continue
                    rect = fitz.Rect(block[:4]) * page.rotation_matrix
                    w, h = page.rect.width, page.rect.height
                    box = [rect.x0 / w, rect.y0 / h, rect.x1 / w, rect.y1 / h]
                    for start in range(0, len(content), 3000):
                        parts.append(
                            fragment(f"p. {i}", content[start : start + 3000], i, [box])
                        )
                if before == len(parts):
                    parts.append(fragment(f"p. {i}", "", i, visual=True))
    elif ext in (".jpg", ".jpeg", ".png"):
        with Image.open(stream) as img:
            if img.format != ("PNG" if ext == ".png" else "JPEG"):
                raise ValueError("Il contenuto non corrisponde al formato immagine.")
            img.verify()
        parts.append(fragment("Immagine", "", 1, visual=True))
    elif ext == ".docx":
        for label, text, _ in extract_docx_entries(raw):
            parts.extend(blocks(label, text))
    elif ext == ".eml":
        for label, text in extract_eml_entries(raw):
            parts.extend(blocks(label, text))
    elif ext == ".xlsx":
        max_rows_per_sheet = 1000
        max_cells = 10000
        book_val = load_workbook(stream, read_only=True, data_only=True)
        book_raw = load_workbook(io.BytesIO(raw), read_only=True, data_only=False)
        emitted_cells = 0
        try:
            for sheet_val in book_val:
                sheet_raw = book_raw[sheet_val.title] if sheet_val.title in book_raw.sheetnames else None
                for r_idx, row_val in enumerate(sheet_val.iter_rows(values_only=True), 1):
                    if r_idx > max_rows_per_sheet or emitted_cells >= max_cells:
                        break
                    row_raw = None
                    for c_idx, val in enumerate(row_val, 1):
                        if emitted_cells >= max_cells:
                            break
                        cell_val = val
                        if cell_val is None and sheet_raw is not None:
                            if row_raw is None:
                                row_raw = next(
                                    sheet_raw.iter_rows(min_row=r_idx, max_row=r_idx, values_only=True),
                                    (),
                                )
                            if c_idx - 1 < len(row_raw):
                                cell_val = row_raw[c_idx - 1]
                        if cell_val is not None:
                            coord = f"{get_column_letter(c_idx)}{r_idx}"
                            parts.extend(blocks(f"{sheet_val.title}!{coord}", str(cell_val)))
                            emitted_cells += 1
        finally:
            book_val.close()
            book_raw.close()
    else:
        try:
            content = raw.decode("utf-8-sig")
        except UnicodeDecodeError:
            content = raw.decode("cp1252")
        if "\x00" in content:
            raise ValueError("Il file non contiene testo leggibile.")
        if ext == ".csv":
            try:
                dialect = csv.Sniffer().sniff(content[:8192], delimiters=",;\t")
            except csv.Error:
                dialect = csv.excel
            for r, row in enumerate(csv.reader(io.StringIO(content), dialect), 1):
                for c, value in enumerate(row, 1):
                    if value:
                        parts.extend(blocks(f"{get_column_letter(c)}{r}", value))
        else:
            for n, line in enumerate(content.splitlines(), 1):
                if line.strip():
                    parts.extend(blocks(f"Riga {n}", line))
    if not parts:
        raise ValueError("Il documento non contiene dati leggibili.")
    return pages, parts


def extract_plain_text(name: str, raw: bytes) -> tuple[str, str]:
    clean_name = Path(name.replace("\\", "/")).name
    ext = Path(clean_name).suffix.lower()
    if ext not in MIME or ext in (".png", ".jpg", ".jpeg"):
        raise HTTPException(
            415,
            "Formato esempio non supportato. Usa PDF, DOCX, EML, TXT, MD, CSV o XLSX.",
        )
    if not raw or len(raw) > 32 * 1024 * 1024:
        raise HTTPException(413, "Carica un file non vuoto di massimo 32 MB.")
    try:
        pages, parts = extract(raw, ext)
    except Exception as e:
        raise HTTPException(422, f"Impossibile leggere {clean_name}. {e}") from e
    text = "\n".join(p[2] for p in parts if p[2].strip())
    if not text.strip():
        if ext == ".pdf" and pages > 0:
            return MIME[ext], "[PDF grafico/scansionato allegato come modulo compilabile]"
        raise HTTPException(
            422, "L'esempio allegato non contiene testo estraibile utilizzabile."
        )
    return MIME[ext], text[:24000]


def delete_doc(con, doc_id: int, replacement_id: int | None = None):
    doc = con.execute("SELECT id, matter, file FROM docs WHERE id=?", (doc_id,)).fetchone()
    if not doc:
        return
    cids = [
        r[0]
        for r in con.execute("SELECT id FROM chunks WHERE doc=?", (doc_id,)).fetchall()
    ]
    for cid in cids:
        con.execute("DELETE FROM search_index WHERE rowid=?", (cid,))
    con.execute("DELETE FROM chunks WHERE doc=?", (doc_id,))
    con.execute("DELETE FROM docs WHERE id=?", (doc_id,))
    for s in con.execute(
        "SELECT id, selected FROM sessions WHERE matter=?", (doc["matter"],)
    ).fetchall():
        selected = json.loads(s["selected"])
        if doc_id in selected:
            selected = list(dict.fromkeys(
                replacement_id if i == doc_id else i
                for i in selected
                if i != doc_id or replacement_id is not None
            ))
            con.execute(
                "UPDATE sessions SET selected=? WHERE id=?", (dump(selected), s["id"])
            )
    return doc["file"]


def ingest(
    con,
    matter,
    name,
    raw,
    *,
    folder_id=None,
    rel_path=None,
    source_mtime=None,
):
    base_name = Path(name.replace("\\", "/")).name
    ext = Path(base_name).suffix.lower()
    if ext not in MIME:
        raise HTTPException(
            415, "Formato non supportato. Usa PDF, DOCX, EML, XLSX, CSV, TXT, MD, JPG o PNG."
        )
    if not raw or len(raw) > 32 * 1024 * 1024:
        raise HTTPException(413, "Carica un file non vuoto di massimo 32 MB.")
    display_name = base_name
    filename = hashlib.sha256(raw).hexdigest() + ext
    if folder_id is None:
        old = con.execute(
            "SELECT id FROM docs WHERE matter=? AND name=? AND file=? AND folder_id IS NULL",
            (matter, display_name, filename),
        ).fetchone()
        if old:
            return old[0]
    elif rel_path:
        display_name = rel_path
        old = con.execute(
            "SELECT id FROM docs WHERE folder_id=? AND rel_path=? AND file=?",
            (folder_id, rel_path, filename),
        ).fetchone()
        if old:
            con.execute("UPDATE docs SET source_mtime=? WHERE id=?", (source_mtime, old[0]))
            return old[0]
    try:
        pages, parts = extract(raw, ext)
    except Exception as e:
        raise HTTPException(422, f"Impossibile leggere {display_name}. {e}") from e
    target = data_dir() / "files" / filename
    if not target.exists():
        staging = target.with_suffix("." + uuid4().hex + ".tmp")
        staging.write_bytes(raw)
        staging.replace(target)
    doc = con.execute(
        "INSERT INTO docs(matter,name,file,mime,pages,folder_id,rel_path,source_mtime) VALUES(?,?,?,?,?,?,?,?)",
        (
            matter,
            display_name,
            filename,
            MIME[ext],
            pages,
            folder_id,
            rel_path,
            source_mtime,
        ),
    ).lastrowid
    for p, label, txt, rects, vis in parts:
        cid = con.execute(
            "INSERT INTO chunks(doc,page,label,text,rects,visual) VALUES(?,?,?,?,?,?)",
            (doc, p, label, txt, rects, vis),
        ).lastrowid
        con.execute("INSERT INTO search_index(rowid,text) VALUES(?,?)", (cid, txt))
    return doc


def count_folder_files(root: Path, recursive: bool) -> tuple[int, int, bool]:
    supported = 0
    total = 0
    limited = False
    if recursive:
        def fail_walk(error):
            raise error

        for dirpath, dirnames, filenames in os.walk(root, onerror=fail_walk):
            dirnames[:] = sorted(
                d for d in dirnames if d not in SKIP_DIRS and not d.startswith(".")
            )
            for fname in sorted(filenames):
                if fname.startswith(".") or fname.startswith("~$"):
                    continue
                total += 1
                if Path(fname).suffix.lower() in MIME:
                    supported += 1
                if total >= MAX_SCAN_FILES:
                    limited = True
                    return supported, total, limited
    else:
        for p in sorted(root.iterdir()):
            if not p.is_file():
                continue
            if p.name.startswith(".") or p.name.startswith("~$"):
                continue
            total += 1
            if p.suffix.lower() in MIME:
                supported += 1
            if total >= MAX_SCAN_FILES:
                limited = True
                return supported, total, limited
    return supported, total, limited


def sync_folder(con, folder_row) -> tuple[dict, list[str]]:
    folder_path = Path(folder_row["path"])
    if not folder_path.exists() or not folder_path.is_dir():
        raise HTTPException(
            404, f"Cartella non trovata o non accessibile: {folder_row['path']}"
        )
    try:
        supported_count, total_count, limited = count_folder_files(
            folder_path, bool(folder_row["recursive"])
        )
    except OSError as e:
        raise HTTPException(409, "Impossibile leggere tutte le sottocartelle.") from e

    now = datetime.now(timezone.utc).isoformat(timespec="seconds")
    con.execute(
        "UPDATE matter_folders SET last_sync=?, file_count=?, index_status='idle' WHERE id=?",
        (now, supported_count, folder_row["id"]),
    )
    return {
        "fileCount": supported_count,
        "totalFiles": total_count,
        "limited": limited,
        "lastSync": now,
    }, []


BROWSE_ENTRY_LIMIT = 120
BROWSE_FILE_LIMIT = 250


def browse_directories(raw_path: str | None = None, query: str = "") -> dict:
    home = Path.home()
    shortcuts = [
        {"label": "Cartella progetto", "path": str(ROOT)},
        {"label": "Home", "path": str(home)},
    ]
    for sub, label in [("Desktop", "Desktop"), ("Documents", "Documenti")]:
        candidate = home / sub
        if candidate.is_dir():
            shortcuts.append({"label": label, "path": str(candidate)})

    needle = (query or "").strip().casefold()
    if not raw_path or not raw_path.strip():
        entries = []
        if os.name == "nt":
            for letter in string.ascii_uppercase:
                drive = Path(f"{letter}:\\")
                if drive.exists():
                    entries.append(
                        {"name": f"{letter}:\\", "path": str(drive), "files": 0}
                    )
        else:
            entries.append({"name": "/", "path": "/", "files": 0})
        return {
            "current": "",
            "parent": "",
            "shortcuts": shortcuts,
            "entries": entries,
            "files": [],
            "entriesCount": len(entries),
            "filesCount": 0,
            "entriesTruncated": False,
            "filesTruncated": False,
            "query": "",
            "totalFilesCount": 0,
            "supportedFilesCount": 0,
        }

    target = Path(raw_path.strip()).expanduser()
    try:
        resolved = target.resolve()
    except OSError as e:
        raise HTTPException(400, f"Percorso non valido: {e}") from e
    if not resolved.exists() or not resolved.is_dir():
        raise HTTPException(404, f"Cartella non trovata: {raw_path}")

    entries = []
    files = []
    total_files = 0
    supported_count = 0
    try:
        for item in sorted(resolved.iterdir(), key=lambda x: x.name.lower()):
            if item.name.startswith(".") or item.name.startswith("~$") or item.name in SKIP_DIRS:
                continue
            if item.is_dir():
                if needle and needle not in item.name.casefold():
                    continue
                sub_count = 0
                try:
                    for sub in item.iterdir():
                        if sub.is_file() and not sub.name.startswith(".") and not sub.name.startswith("~$"):
                            sub_count += 1
                except OSError:
                    pass
                entries.append(
                    {"name": item.name, "path": str(item), "files": sub_count}
                )
            elif item.is_file():
                total_files += 1
                ext = item.suffix.lower()
                is_supported = ext in MIME
                if is_supported:
                    supported_count += 1
                if needle and needle not in item.name.casefold():
                    continue
                try:
                    size = item.stat().st_size
                except OSError:
                    size = 0
                files.append(
                    {
                        "name": item.name,
                        "ext": ext,
                        "size": size,
                        "supported": is_supported,
                    }
                )
    except OSError as e:
        raise HTTPException(403, f"Impossibile leggere la cartella: {e}") from e

    parent = ""
    if resolved.parent != resolved:
        parent = str(resolved.parent)
    return {
        "current": str(resolved),
        "parent": parent,
        "shortcuts": shortcuts,
        "entries": entries[:BROWSE_ENTRY_LIMIT],
        "files": files[:BROWSE_FILE_LIMIT],
        # Conteggi dopo il filtro, per dire all'interfaccia che l'elenco e' parziale.
        "entriesCount": len(entries),
        "filesCount": len(files),
        "entriesTruncated": len(entries) > BROWSE_ENTRY_LIMIT,
        "filesTruncated": len(files) > BROWSE_FILE_LIMIT,
        "query": (query or "").strip(),
        "totalFilesCount": total_files,
        "supportedFilesCount": supported_count,
    }


_DOCX_MARKDOWN = MarkdownIt("commonmark", {"html": False}).enable("strikethrough")


def _add_formatted_runs(paragraph, text: str, *, bold=False):
    styles = {"strong": 0, "em": 0, "s": 0}
    link = None
    for token in _DOCX_MARKDOWN.parseInline(text)[0].children or []:
        mark = token.type.removesuffix("_open").removesuffix("_close")
        if mark in styles:
            styles[mark] += token.nesting
        elif token.type in ("text", "code_inline", "image"):
            run = paragraph.add_run(token.content)
            if bold or styles["strong"]:
                run.bold = True
            if styles["em"]:
                run.italic = True
            if styles["s"]:
                run.font.strike = True
            if token.type == "code_inline":
                run.font.name = "Consolas"
        elif token.type in ("softbreak", "hardbreak"):
            paragraph.add_run().add_break()
        elif token.type == "link_open":
            link = token.attrGet("href") if token.markup != "autolink" else None
        elif token.type == "link_close" and link:
            paragraph.add_run(f" ({link})")
            link = None


def export_markdown_to_docx(title: str, markdown_text: str) -> bytes:
    doc = Document()
    normal_style = doc.styles["Normal"]
    normal_style.font.name = "Calibri"
    normal_style.font.size = Pt(11)

    lines = markdown_text.replace("\r\n", "\n").split("\n")
    clean_title = " ".join((title or "").split()).strip()
    if clean_title:
        first_line = next((ln.strip() for ln in lines if ln.strip()), "")
        m_h1 = re.match(r"^#\s+(.+)$", first_line)
        if not (m_h1 and " ".join(m_h1.group(1).split()).casefold() == clean_title.casefold()):
            doc.add_heading(clean_title, level=0)

    i = 0
    while i < len(lines):
        line = lines[i].rstrip()
        stripped = line.strip()
        if not stripped:
            i += 1
            continue
        fence = re.match(r"^(`{3,}|~{3,})", stripped)
        if fence:
            marker = fence.group(1)[0]
            min_len = len(fence.group(1))
            i += 1
            code_lines: list[str] = []
            while i < len(lines):
                cand = lines[i].rstrip()
                if re.match(rf"^\s*{re.escape(marker)}{{{min_len},}}\s*$", cand):
                    i += 1
                    break
                code_lines.append(cand)
                i += 1
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(14)
            run = p.add_run("\n".join(code_lines))
            run.font.name = "Consolas"
            run.font.size = Pt(9.5)
            continue
        if re.fullmatch(r"(?:-{3,}|\*{3,}|_{3,})", stripped):
            p = doc.add_paragraph("─" * 24)
            p.paragraph_format.space_before = Pt(4)
            p.paragraph_format.space_after = Pt(4)
            i += 1
            continue
        if stripped.startswith("|") and i + 1 < len(lines) and "|" in lines[i + 1]:
            table_lines = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                table_lines.append(lines[i].strip())
                i += 1
            parsed_rows = []
            for tl in table_lines:
                cells = [c.strip() for c in tl.strip("|").split("|")]
                if all(re.fullmatch(r":?-{2,}:?", c or "-") for c in cells):
                    continue
                parsed_rows.append(cells)
            if parsed_rows:
                ncols = max(len(r) for r in parsed_rows)
                table = doc.add_table(rows=len(parsed_rows), cols=ncols)
                table.style = "Table Grid"
                for r_idx, row_vals in enumerate(parsed_rows):
                    for c_idx in range(ncols):
                        val = row_vals[c_idx] if c_idx < len(row_vals) else ""
                        p = table.rows[r_idx].cells[c_idx].paragraphs[0]
                        _add_formatted_runs(p, val, bold=r_idx == 0)
            continue
        heading = re.match(r"^(#{1,6})\s+(.+)$", stripped)
        task_item = re.match(r"^[-*]\s+\[([ xX])\]\s+(.*)$", stripped)
        if heading:
            p = doc.add_heading(level=len(heading[1]))
            _add_formatted_runs(p, heading[2])
        elif task_item:
            mark = "☑ " if task_item.group(1).lower() == "x" else "☐ "
            p = doc.add_paragraph(style="List Bullet")
            p.add_run(mark)
            _add_formatted_runs(p, task_item.group(2).strip())
        elif stripped.startswith(("- ", "* ")):
            p = doc.add_paragraph(style="List Bullet")
            _add_formatted_runs(p, stripped[2:].strip())
        elif re.match(r"^\d+\.\s+", stripped):
            content = re.sub(r"^\d+\.\s+", "", stripped)
            p = doc.add_paragraph(style="List Number")
            _add_formatted_runs(p, content)
        elif stripped.startswith("> "):
            p = doc.add_paragraph()
            p.paragraph_format.left_indent = Pt(18)
            _add_formatted_runs(p, stripped[2:].strip())
            for run in p.runs:
                run.italic = True
        else:
            p = doc.add_paragraph()
            _add_formatted_runs(p, stripped)
        i += 1

    buf = io.BytesIO()
    doc.save(buf)
    return buf.getvalue()


_PDF_MARKDOWN = MarkdownIt("commonmark", {"html": False}).enable("strikethrough").enable("table")

_PDF_STYLE = """
body {
  font-family: sans-serif;
  font-size: 10pt;
  line-height: 1.48;
  color: #1c1917;
}
h1 {
  font-size: 16pt;
  color: #1e1b4b;
  border-bottom: 1pt solid #cbd5e1;
  padding-bottom: 4pt;
  margin: 0 0 11pt 0;
}
h2 {
  font-size: 12.5pt;
  color: #312e81;
  margin: 14pt 0 6pt 0;
}
h3 {
  font-size: 10.8pt;
  color: #334155;
  margin: 11pt 0 4pt 0;
}
p {
  margin: 0 0 7pt 0;
}
ul, ol {
  margin: 4pt 0 8pt 16pt;
  padding-left: 4pt;
}
li {
  margin: 2pt 0;
}
blockquote {
  border-left: 2.5pt solid #6366f1;
  margin: 8pt 0;
  padding: 5pt 10pt;
  color: #475569;
  background-color: #f8fafc;
}
code {
  font-family: monospace;
  font-size: 9pt;
  background-color: #f1f5f9;
  padding: 1pt 3pt;
  border-radius: 2pt;
}
pre {
  font-family: monospace;
  font-size: 8.8pt;
  background-color: #f8fafc;
  border: 0.6pt solid #cbd5e1;
  padding: 7pt 9pt;
  margin: 7pt 0;
  white-space: pre-wrap;
}
table {
  border-collapse: collapse;
  width: 100%;
  margin: 8pt 0 12pt 0;
}
th, td {
  border: 0.6pt solid #cbd5e1;
  padding: 4.5pt 6pt;
  text-align: left;
  vertical-align: top;
  font-size: 9.2pt;
}
th {
  background-color: #f1f5f9;
  color: #0f172a;
  font-weight: bold;
}
hr {
  border: 0;
  border-top: 0.75pt solid #cbd5e1;
  margin: 10pt 0;
}
.todo {
  background-color: #fef3c7;
  color: #92400e;
  padding: 0.5pt 3pt;
  border-radius: 2pt;
  font-weight: bold;
}
"""


def export_markdown_to_pdf(title: str, markdown_text: str) -> bytes:
    """Render Markdown draft content into a formatted multi-page A4 PDF."""
    normalized = (markdown_text or "").replace("\r\n", "\n")
    body_html = _PDF_MARKDOWN.render(normalized)
    body_html = re.sub(
        r"\[DA COMPLETARE:\s*([^\]<\n]+)\]",
        lambda m: f'<span class="todo">[DA COMPLETARE: {m.group(1)}]</span>',
        body_html,
    )

    clean_title = " ".join((title or "").split()).strip()
    title_block = ""
    if clean_title:
        first_line = next((ln.strip() for ln in normalized.splitlines() if ln.strip()), "")
        m_h1 = re.match(r"^#\s+(.+)$", first_line)
        if not (m_h1 and " ".join(m_h1.group(1).split()).casefold() == clean_title.casefold()):
            title_block = f"<h1>{html.escape(clean_title)}</h1>"

    full_html = (
        "<!doctype html><html><head><meta charset=\"utf-8\">"
        f"<style>{_PDF_STYLE}</style></head><body>{title_block}{body_html}</body></html>"
    )

    story = pymupdf.Story(html=full_html)
    mem = io.BytesIO()
    writer = pymupdf.DocumentWriter(mem)
    mediabox = pymupdf.paper_rect("a4")
    where = mediabox + (48, 50, -48, -54)
    more = 1
    while more:
        dev = writer.begin_page(mediabox)
        more, _ = story.place(where)
        story.draw(dev)
        writer.end_page()
    writer.close()

    pdf_bytes = mem.getvalue()
    doc = pymupdf.open(stream=pdf_bytes, filetype="pdf")
    try:
        total = len(doc)
        if total > 1:
            font = pymupdf.Font("helv")
            for idx, page in enumerate(doc, start=1):
                footer = f"Pagina {idx} di {total}"
                tw = pymupdf.TextWriter(page.rect)
                fw = font.text_length(footer, fontsize=8.5)
                x = (page.rect.width - fw) / 2
                y = page.rect.height - 26
                tw.append((x, y), footer, font=font, fontsize=8.5)
                tw.write_text(page, color=(0.45, 0.48, 0.54))
            return doc.tobytes(garbage=3, deflate=True)
        return pdf_bytes
    finally:
        doc.close()

