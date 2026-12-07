import base64
import json
import re
from dataclasses import dataclass

import pymupdf
from fastapi import HTTPException

from . import gemini
from .store import key

ACROFORM_SCHEMA = {
    "type": "object",
    "properties": {
        "fields": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "name": {"type": "string"},
                    "value": {"type": "string"},
                },
                "required": ["name", "value"],
            },
        }
    },
    "required": ["fields"],
}

SLOT_FILL_SCHEMA = {
    "type": "object",
    "properties": {
        "assignments": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "slotId": {"type": "string"},
                    "value": {"type": "string"},
                    "align": {"type": "string", "enum": ["left", "center", "right"]},
                },
                "required": ["slotId", "value", "align"],
            },
        }
    },
    "required": ["assignments"],
}

VISION_FILL_SCHEMA = {
    "type": "object",
    "properties": {
        "placements": {
            "type": "array",
            "items": {
                "type": "object",
                "properties": {
                    "page": {"type": "integer"},
                    "box_2d": {
                        "type": "array",
                        "items": {"type": "number"},
                        "minItems": 4,
                        "maxItems": 4,
                    },
                    "value": {"type": "string"},
                    "align": {"type": "string", "enum": ["left", "center", "right"]},
                },
                "required": ["page", "box_2d", "value", "align"],
            },
        }
    },
    "required": ["placements"],
}

INK_COLOR = (0.07, 0.11, 0.22)


@dataclass
class PdfSlot:
    slot_id: str
    page: int  # 1-based
    kind: str  # "box" | "line" | "vision"
    rect: pymupdf.Rect
    label: str = ""
    rotated: bool = False


def _is_placeholder(val: str | None) -> bool:
    s = " ".join(str(val or "").split()).strip()
    if not s:
        return True
    low = s.casefold()
    if low.startswith("[da completare") or "[da completare" in low:
        return True
    if low in {"n/a", "n.a.", "na", "tbd", "null", "none", "-", "—", "–", "[vuoto]", "vuoto"}:
        return True
    if re.fullmatch(r"\[[^\]]+\]", s) and len(s) <= 60:
        return True
    return False


def _build_content_summary(title: str, content: str, compiled_fields: list[dict] | None) -> str:
    parts = [f"Titolo documento: {title.strip() or 'Documento compilato'}"]
    if compiled_fields:
        values, _ = _parse_local_kv_and_tables(content, compiled_fields)
        kv_lines = [f"- {field}: {value}" for field, value in values.items()]
        if kv_lines:
            parts.append("Campi strutturati rilevati:\n" + "\n".join(kv_lines[:80]))
    clean_body = (content or "").strip()
    if clean_body:
        parts.append("Contenuto completo compilato:\n" + clean_body[:24000])
    return "\n\n".join(parts)


def _norm_key(s: str) -> str:
    return re.sub(r"[^a-z0-9àèéìòù]+", " ", (s or "").casefold()).strip()


def _parse_local_kv_and_tables(content: str, compiled_fields: list[dict] | None) -> tuple[dict[str, str], list[list[list[str]]]]:
    kv: dict[str, str] = {}
    for f in compiled_fields or []:
        if isinstance(f, dict):
            k = _norm_key(str(f.get("field") or ""))
            v = " ".join(str(f.get("value") or "").split()).strip()
            if k and not _is_placeholder(v):
                kv[k] = v

    tables: list[list[list[str]]] = []
    lines = (content or "").replace("\r\n", "\n").splitlines()
    i = 0
    while i < len(lines):
        stripped = lines[i].strip()
        if stripped.startswith("|") and i + 1 < len(lines) and "|" in lines[i + 1]:
            rows: list[list[str]] = []
            while i < len(lines) and lines[i].strip().startswith("|"):
                cells = [c.strip() for c in lines[i].strip().strip("|").split("|")]
                if not all(re.fullmatch(r":?-{2,}:?", c or "-") for c in cells):
                    rows.append(cells)
                i += 1
            if rows:
                tables.append(rows)
            continue
        m_kv = re.match(
            r"^(?:[-*]\s+)?(?:\*\*|__)?([^*:\n]{2,60}?)(?:\*\*|__)?\s*[:=](?:\*\*|__)?\s*(.*)$",
            stripped,
        )
        if m_kv:
            k = _norm_key(m_kv.group(1))
            v = re.sub(r"(\*\*|__|~~)", "", m_kv.group(2)).strip()
            if _is_placeholder(v):
                kv.pop(k, None)
            elif k:
                kv[k] = v
        i += 1
    return kv, tables


def _render_page_png(page: pymupdf.Page, dpi: int = 145) -> bytes:
    max_dim = max(page.rect.width, page.rect.height, 1.0)
    zoom = min(dpi / 72.0, 1450.0 / max_dim)
    pix = page.get_pixmap(matrix=pymupdf.Matrix(zoom, zoom), alpha=False)
    return pix.tobytes("png")


def _render_som_preview(doc: pymupdf.Document, slots_by_page: dict[int, list[PdfSlot]]) -> list[tuple[int, bytes]]:
    """Render each slotted page with light-red Set-of-Mark bounding boxes & ID tags."""
    out: list[tuple[int, bytes]] = []
    preview_doc = pymupdf.open(stream=doc.tobytes(), filetype="pdf")
    try:
        font = pymupdf.Font("helv")
        for pno, page_slots in sorted(slots_by_page.items()):
            page = preview_doc[pno - 1]
            shape = page.new_shape()
            for slot in page_slots:
                r = slot.rect
                shape.draw_rect(r)
                shape.finish(
                    color=(0.86, 0.14, 0.14),
                    fill=(0.94, 0.16, 0.16),
                    fill_opacity=0.06,
                    width=0.75,
                )
            shape.commit()

            for slot in page_slots:
                r = slot.rect
                fs = 5.2 if min(r.width, r.height) < 25 else 6.4
                tw_len = font.text_length(slot.slot_id, fontsize=fs)
                pad_x = 1.5
                tag_w = min(r.width - 1, tw_len + pad_x * 2)
                tag_h = fs + 2.2
                tx = r.x0 + 1.0
                ty = max(r.y0 + 0.8, r.y0 + min(2.0, max(0.0, (r.height - tag_h) * 0.25)))
                badge = pymupdf.Rect(tx, ty, tx + max(8.0, tag_w), min(r.y1, ty + tag_h))
                bg = page.new_shape()
                bg.draw_rect(badge)
                bg.finish(fill=(1.0, 0.96, 0.96), fill_opacity=0.92, color=None)
                bg.commit()
                page.insert_text(
                    (badge.x0 + pad_x, badge.y1 - 1.5),
                    slot.slot_id,
                    fontname="helv",
                    fontsize=fs,
                    color=(0.82, 0.08, 0.08),
                )
            out.append((pno, _render_page_png(page, dpi=145)))
    finally:
        preview_doc.close()
    return out


def _cluster_coords(vals: list[float], tol: float = 2.0) -> list[float]:
    if not vals:
        return []
    groups: list[list[float]] = []
    for v in sorted(vals):
        if not groups or v - groups[-1][-1] > tol:
            groups.append([v])
        else:
            groups[-1].append(v)
    return [round(sum(g) / len(g), 1) for g in groups]


def detect_vector_slots(doc: pymupdf.Document, max_pages: int = 6) -> list[PdfSlot]:
    """Extract fillable closed boxes and ruled write-lines across PDF pages."""
    all_slots: list[PdfSlot] = []
    counter = 1

    for p_idx in range(min(len(doc), max_pages)):
        page = doc[p_idx]
        pno = p_idx + 1

        text_items: list[tuple[pymupdf.Rect, str, tuple[float, float]]] = []
        for blk in page.get_text("dict").get("blocks", []):
            for line in blk.get("lines", []):
                txt = " ".join(sp["text"] for sp in line.get("spans", [])).strip()
                if txt:
                    text_items.append((pymupdf.Rect(line["bbox"]), txt, tuple(line.get("dir", (1.0, 0.0)))))

        h_segs: list[tuple[float, float, float]] = []
        v_segs: list[tuple[float, float, float]] = []
        for d in page.get_drawings():
            for item in d.get("items", []):
                kind = item[0]
                if kind == "l":
                    p1, p2 = item[1], item[2]
                    if abs(p1.y - p2.y) < 1.5 and abs(p2.x - p1.x) >= 12:
                        h_segs.append((round((p1.y + p2.y) / 2, 1), round(min(p1.x, p2.x), 1), round(max(p1.x, p2.x), 1)))
                    elif abs(p1.x - p2.x) < 1.5 and abs(p2.y - p1.y) >= 10:
                        v_segs.append((round((p1.x + p2.x) / 2, 1), round(min(p1.y, p2.y), 1), round(max(p1.y, p2.y), 1)))
                elif kind == "re":
                    r = item[1]
                    if r.width >= 10 and r.height >= 8:
                        h_segs.append((round(r.y0, 1), round(r.x0, 1), round(r.x1, 1)))
                        h_segs.append((round(r.y1, 1), round(r.x0, 1), round(r.x1, 1)))
                        v_segs.append((round(r.x0, 1), round(r.y0, 1), round(r.y1, 1)))
                        v_segs.append((round(r.x1, 1), round(r.y0, 1), round(r.y1, 1)))

        xs = _cluster_coords([x for x, _, _ in v_segs] + [x for _, x0, x1 in h_segs for x in (x0, x1)])
        ys = _cluster_coords([y for y, _, _ in h_segs] + [y for _, y0, y1 in v_segs for y in (y0, y1)])

        def has_h(y: float, x0: float, x1: float, tol: float = 2.5) -> bool:
            return any(abs(sy - y) <= tol and sx0 <= x0 + tol and sx1 >= x1 - tol for sy, sx0, sx1 in h_segs)

        def has_v(x: float, y0: float, y1: float, tol: float = 2.5) -> bool:
            return any(abs(sx - x) <= tol and sy0 <= y0 + tol and sy1 >= y1 - tol for sx, sy0, sy1 in v_segs)

        boxes: list[pymupdf.Rect] = []
        for i, y0 in enumerate(ys):
            for j, x0 in enumerate(xs):
                for j2 in range(j + 1, len(xs)):
                    x1 = xs[j2]
                    if x1 - x0 < 12:
                        continue
                    if not has_h(y0, x0, x1):
                        break
                    found_y1 = None
                    for i2 in range(i + 1, len(ys)):
                        y1 = ys[i2]
                        if y1 - y0 < 8:
                            continue
                        if not (has_v(x0, y0, y1) and has_v(x1, y0, y1)):
                            break
                        if has_h(y1, x0, x1):
                            found_y1 = y1
                            break
                    if found_y1 is not None:
                        if not any(has_v(xs[jm], y0, found_y1) for jm in range(j + 1, j2)):
                            boxes.append(pymupdf.Rect(x0, y0, x1, found_y1))
                        break

        page_raw_slots: list[tuple[str, pymupdf.Rect, str, bool]] = []
        for b in boxes:
            if b.width < 14 or b.height < 10:
                continue
            inside = [
                (tr, txt, tdir)
                for tr, txt, tdir in text_items
                if b.intersects(tr) and (b & tr).get_area() > 0.35 * max(tr.get_area(), 1.0)
            ]
            if not inside:
                is_rot = b.height > b.width * 2.5
                page_raw_slots.append(("box", b, "", is_rot))
                continue

            # Partial box: vertical rotated label at bottom (e.g. First Name:) or horizontal label on left
            joined = " ".join(txt for _, txt, _ in inside).strip()
            has_vertical_text = any(abs(tdir[1]) > 0.7 for _, _, tdir in inside)
            if has_vertical_text and b.height >= 60:
                min_y0 = min(tr.y0 for tr, _, _ in inside)
                if min_y0 - b.y0 >= 30:
                    sub = pymupdf.Rect(b.x0, b.y0, b.x1, min_y0 - 3)
                    page_raw_slots.append(("box", sub, joined, True))
            elif b.width >= 80 and len(inside) <= 2:
                max_x1 = max(tr.x1 for tr, _, _ in inside)
                if max_x1 < b.x0 + b.width * 0.52 and (b.x1 - max_x1) >= 28:
                    sub = pymupdf.Rect(max_x1 + 4, b.y0, b.x1, b.y1)
                    page_raw_slots.append(("box", sub, joined, False))

        # Standalone write-lines (not box top/bottom edges and not underlining text)
        seen_hl: set[tuple[int, int, int]] = set()
        raw_lines: list[tuple[float, float, float]] = []
        for y, x0, x1 in sorted(h_segs):
            if (x1 - x0) < 20:
                continue
            key_hl = (round(y), round(x0), round(x1))
            if key_hl in seen_hl:
                continue
            seen_hl.add(key_hl)

            # Skip if >=60% of segment lies on any box horizontal edge at same y
            seg_w = max(x1 - x0, 1.0)
            covered_by_box = 0.0
            for b in boxes:
                if abs(b.y0 - y) <= 2.5 or abs(b.y1 - y) <= 2.5:
                    ov = min(x1, b.x1) - max(x0, b.x0)
                    if ov > 0:
                        covered_by_box += ov
            if covered_by_box / seg_w >= 0.6:
                continue

            # Skip if segment underlines text immediately above
            underlined = False
            for tr, _, _ in text_items:
                if (y - 12.0) <= tr.y1 <= (y + 2.5) and (tr.x1 - tr.x0) > 8:
                    ov = min(x1, tr.x1) - max(x0, tr.x0)
                    if ov > 0.55 * (tr.x1 - tr.x0) and ov > 0.35 * seg_w:
                        underlined = True
                        break
            if not underlined:
                raw_lines.append((y, x0, x1))

        for y, x0, x1 in raw_lines:
            # Find nearest write-line directly above in similar x span to infer row pitch
            above_ys = [
                ay for ay, ax0, ax1 in raw_lines
                if ay < y - 6 and min(x1, ax1) - max(x0, ax0) >= 0.5 * min(x1 - x0, ax1 - ax0)
            ]
            pitch = (y - max(above_ys)) if above_ys else 16.0
            h = max(12.0, min(18.0, pitch - 1.5 if above_ys else 16.0))
            page_raw_slots.append(("line", pymupdf.Rect(x0, y - h, x1, y), "", False))

        # Infer nearest label hints for unlabeled slots (left neighbor first, then column header above)
        annotated: list[tuple[str, pymupdf.Rect, str, bool]] = []
        for kind, r, preset_label, is_rot in sorted(page_raw_slots, key=lambda item: (round(item[1].y0 / 4.0), item[1].x0)):
            lbl = preset_label
            if not lbl:
                # 1. Text immediately to the left in overlapping y-band
                left_cands = []
                for tr, txt, tdir in text_items:
                    if abs(tdir[1]) > 0.7:
                        continue
                    v_ov = min(r.y1, tr.y1) - max(r.y0, tr.y0)
                    dx = r.x0 - tr.x1
                    if v_ov >= min(r.height, tr.height) * 0.35 and -6 <= dx <= 125:
                        left_cands.append((abs(dx), txt))
                if left_cands:
                    left_cands.sort(key=lambda c: c[0])
                    lbl = left_cands[0][1]

            if not lbl:
                # 2. Direct header above within 42pt OR inherited column label from slot above
                above_txt = []
                for tr, txt, tdir in text_items:
                    if abs(tdir[1]) > 0.7:
                        continue
                    h_ov = min(r.x1, tr.x1) - max(r.x0, tr.x0)
                    dy = r.y0 - tr.y1
                    if h_ov >= 4 and -4 <= dy <= 42:
                        above_txt.append((abs(dy), txt))
                if above_txt:
                    above_txt.sort(key=lambda c: c[0])
                    lbl = above_txt[0][1]
                else:
                    # Inherit from closest preceding slot in same horizontal column within 28pt
                    for p_kind, p_r, p_lbl, _ in reversed(annotated):
                        if not p_lbl:
                            continue
                        h_ov = min(r.x1, p_r.x1) - max(r.x0, p_r.x0)
                        dy = r.y0 - p_r.y1
                        if h_ov >= 0.6 * min(r.width, p_r.width) and -4 <= dy <= 24:
                            lbl = p_lbl
                            break

            annotated.append((kind, r, lbl, is_rot))

        for kind, r, lbl, is_rot in annotated[:220]:
            all_slots.append(
                PdfSlot(
                    slot_id=f"F{counter}",
                    page=pno,
                    kind=kind,
                    rect=r,
                    label=lbl,
                    rotated=is_rot,
                )
            )
            counter += 1

    return all_slots


def _stamp_slots(
    raw_pdf: bytes,
    assignments: list[tuple[PdfSlot, str, str]],
) -> tuple[bytes, int]:
    """Stamp assigned text values onto a fresh copy of the original PDF."""
    doc = pymupdf.open(stream=raw_pdf, filetype="pdf")
    font = pymupdf.Font("helv")
    filled = 0
    try:
        for slot, raw_val, align in assignments:
            val = " ".join(str(raw_val or "").split()).strip()
            if _is_placeholder(val):
                continue
            if slot.page < 1 or slot.page > len(doc):
                continue
            page = doc[slot.page - 1]
            r = slot.rect
            pad_x = 3.0 if r.width >= 26 else 1.5
            avail_w = max(r.width - pad_x * 2, 6.0)

            if slot.rotated:
                fs = min(10.5, max(7.0, r.width * 0.52))
                avail_h = max(r.height - 6.0, 10.0)
                while fs > 6.2 and font.text_length(val, fontsize=fs) > avail_h:
                    fs -= 0.4
                tx = r.x0 + (r.width + fs * 0.68) / 2.0
                ty = r.y1 - 4.0
                page.insert_text(
                    (tx, ty),
                    val,
                    fontname="helv",
                    fontsize=fs,
                    rotate=90,
                    color=INK_COLOR,
                )
                filled += 1
                continue

            is_single_char_box = slot.kind == "box" and r.width <= 32 and r.height <= 32 and len(val) <= 2
            if is_single_char_box:
                fs = min(13.0, max(8.0, r.height * 0.58))
            else:
                fs = min(10.5, max(7.2, r.height * 0.58))

            tw_len = font.text_length(val, fontsize=fs)
            while fs > 6.4 and tw_len > avail_w:
                fs -= 0.4
                tw_len = font.text_length(val, fontsize=fs)

            if tw_len > avail_w and r.height >= 22:
                # Wrap cleanly inside tall box
                box = pymupdf.Rect(r.x0 + pad_x, r.y0 + 2, r.x1 - pad_x, r.y1 - 2)
                align_code = {"center": 1, "right": 2}.get(align, 0)
                page.insert_textbox(
                    box,
                    val,
                    fontname="helv",
                    fontsize=max(7.2, fs),
                    color=INK_COLOR,
                    align=align_code,
                )
                filled += 1
                continue

            if align == "center":
                x = r.x0 + max(0.5, (r.width - tw_len) / 2.0)
            elif align == "right":
                x = max(r.x0 + pad_x, r.x1 - pad_x - tw_len)
            else:
                x = r.x0 + pad_x

            if slot.kind == "line":
                y = r.y1 - 2.5
            else:
                y = r.y0 + (r.height + fs * 0.72) / 2.0

            tw = pymupdf.TextWriter(page.rect)
            tw.append((x, y), val, font=font, fontsize=fs)
            tw.write_text(page, color=INK_COLOR)
            filled += 1

        return doc.tobytes(garbage=3, deflate=True), filled
    finally:
        doc.close()


def _fill_acroform_pdf(
    raw_pdf: bytes,
    title: str,
    content: str,
    compiled_fields: list[dict] | None,
    model: str,
) -> tuple[bytes, dict]:
    doc = pymupdf.open(stream=raw_pdf, filetype="pdf")
    try:
        widgets_meta: list[dict] = []
        preview_parts: list[dict] = []
        for pno, page in enumerate(doc, start=1):
            ws = list(page.widgets() or [])
            if ws and pno <= 4:
                preview_parts.append({
                    "inlineData": {
                        "mimeType": "image/png",
                        "data": base64.b64encode(_render_page_png(page, dpi=120)).decode("ascii"),
                    }
                })
            for w in ws:
                widgets_meta.append({
                    "name": w.field_name,
                    "label": w.field_label or "",
                    "kind": w.field_type_string,
                    "page": pno,
                    "options": list(w.choice_values or []) if w.field_type_string in ("ComboBox", "ListBox") else [],
                })

        if not widgets_meta:
            return raw_pdf, {"mode": "acroform", "filledCount": 0, "totalSlots": 0}

        mapping: dict[str, str] = {}
        if key("gemini"):
            summary = _build_content_summary(title, content, compiled_fields)
            instructions = (
                "Compila i campi AcroForm del PDF originale usando esclusivamente i dati concreti "
                "presenti nel documento compilato.\n"
                "Regole rigorose:\n"
                "1. Usa esattamente i nomi 'name' elencati in widgets_meta.\n"
                "2. Per checkbox usa 'true' o 'false'.\n"
                "3. NON inserire MAI segnaposti come '[DA COMPLETARE:...]', 'N/A', 'TBD' o stringhe vuote: "
                "se un dato manca o è da completare, OMETTILO.\n"
                "4. Lascia vuoti i campi riservati agli ufficiali / uffici amministrativi se non espressamente valorizzati."
            )
            body = {
                "systemInstruction": {"parts": [{"text": instructions}]},
                "contents": [{
                    "role": "user",
                    "parts": [
                        *preview_parts,
                        {"text": json.dumps({"widgets_meta": widgets_meta}, ensure_ascii=False)},
                        {"text": summary},
                    ],
                }],
            }
            res = gemini.generate(model, "low", body, ACROFORM_SCHEMA)
            for item in (res.get("fields") or []) if isinstance(res, dict) else []:
                if isinstance(item, dict) and item.get("name"):
                    mapping[str(item["name"])] = str(item.get("value") or "")
        else:
            kv, _ = _parse_local_kv_and_tables(content, compiled_fields)
            for wm in widgets_meta:
                candidates = [_norm_key(wm["name"]), _norm_key(wm["label"])]
                for c in candidates:
                    if not c:
                        continue
                    if c in kv:
                        mapping[wm["name"]] = kv[c]
                        break
                    for k, v in kv.items():
                        if k and (k in c or c in k):
                            mapping[wm["name"]] = v
                            break
                    if wm["name"] in mapping:
                        break

        filled = 0
        for page in doc:
            for w in page.widgets() or []:
                val = mapping.get(w.field_name, "")
                if _is_placeholder(val):
                    continue
                if w.field_type_string == "CheckBox":
                    w.field_value = str(val).strip().casefold() in {"1", "true", "si", "sì", "yes", "x", "checked"}
                else:
                    w.field_value = " ".join(str(val).split()).strip()
                w.update()
                filled += 1
        try:
            doc.need_appearances(True)
        except Exception:
            pass
        return doc.tobytes(garbage=3, deflate=True), {
            "mode": "acroform",
            "filledCount": filled,
            "totalSlots": len(widgets_meta),
        }
    finally:
        doc.close()


def _local_assign_slots(slots: list[PdfSlot], content: str, compiled_fields: list[dict] | None) -> list[tuple[PdfSlot, str, str]]:
    """Deterministic offline mapping when no Gemini API key is configured."""
    kv, tables = _parse_local_kv_and_tables(content, compiled_fields)
    assigned: list[tuple[PdfSlot, str, str]] = []
    used_kv: set[str] = set()

    # Column fill queues derived from Markdown tables
    row_cursors: dict[int, int] = {ti: 1 for ti in range(len(tables))}  # skip header row 0
    for slot in slots:
        lbl = _norm_key(slot.label)
        if not lbl:
            continue
        # Try matching Markdown table header column first if slot is a line/row
        matched_table = False
        if slot.kind == "line":
            for ti, tb in enumerate(tables):
                if len(tb) < 2:
                    continue
                headers = [_norm_key(h) for h in tb[0]]
                for ci, h_norm in enumerate(headers):
                    if h_norm and (h_norm in lbl or lbl in h_norm):
                        r_idx = row_cursors[ti]
                        if r_idx < len(tb):
                            cell_val = tb[r_idx][ci] if ci < len(tb[r_idx]) else ""
                            if not _is_placeholder(cell_val):
                                align = "center" if slot.rect.width <= 65 else "left"
                                assigned.append((slot, cell_val, align))
                            if ci == len(headers) - 1:
                                row_cursors[ti] = r_idx + 1
                            matched_table = True
                            break
                if matched_table:
                    break
        if matched_table:
            continue

        # Direct KV lookup
        best_val = kv.get(lbl)
        if not best_val:
            for k, v in kv.items():
                if k not in used_kv and len(k) >= 3 and (k in lbl or lbl in k):
                    best_val = v
                    used_kv.add(k)
                    break
        if best_val and not _is_placeholder(best_val):
            align = "center" if slot.rect.width <= 65 else "left"
            assigned.append((slot, best_val, align))
    return assigned


def _fill_vector_slots(
    raw_pdf: bytes,
    doc: pymupdf.Document,
    slots: list[PdfSlot],
    title: str,
    content: str,
    compiled_fields: list[dict] | None,
    model: str,
) -> tuple[bytes, dict]:
    by_id = {s.slot_id: s for s in slots}
    if key("gemini"):
        slots_by_page: dict[int, list[PdfSlot]] = {}
        for s in slots:
            slots_by_page.setdefault(s.page, []).append(s)
        previews = _render_som_preview(doc, slots_by_page)[:6]
        preview_pages = {pno for pno, _ in previews}
        visible_slots = [s for s in slots if s.page in preview_pages]
        meta = [
            {
                "id": s.slot_id,
                "page": s.page,
                "kind": s.kind,
                "label": s.label,
                "w": round(s.rect.width, 1),
                "h": round(s.rect.height, 1),
                "rotated": s.rotated,
            }
            for s in visible_slots
        ]
        summary = _build_content_summary(title, content, compiled_fields)
        instructions = (
            "Devi compilare direttamente il modulo PDF originale. Nelle immagini allegate ogni casella o riga "
            "compilabile è contrassegnata in rosso con un codice univoco (F1, F2, ...).\n"
            "Associa i dati concreti del documento compilato ai rispettivi slotId rispettando queste regole:\n"
            "1. Compila le tabelle/liste dall'alto verso il basso una riga dopo l'altra; se una lista supera la "
            "prima colonna (es. da 'Sezione A' a 'Sezione A (segue)'), prosegui nella colonna di continuazione.\n"
            "2. Nei campi formati da quadratini singoli adiacenti (es. caselle per Codice Fiscale o Partita IVA), "
            "inserisci un solo carattere per ciascun slot in ordine di lettura.\n"
            "3. NON scrivere MAI segnaposti come '[DA COMPLETARE: ...]', 'N/A', 'TBD', '—' o stringhe vuote: se un "
            "dato non è noto o è segnato da completare, OMETTI lo slot per lasciarlo in bianco.\n"
            "4. NON compilare sezioni riservate all'ufficio o all'autorità ricevente (es. 'RISERVATO ALL’UFFICIO', "
            "'Protocollo', 'Visto', 'Note dell’ente') a meno che il documento compilato non fornisca valori reali espliciti.\n"
            "5. Imposta align='center' per colonne numeriche strette o caselle singole (w <= 65), align='left' per i testi.\n"
            "6. Restituisci SOLO gli slot per cui hai un valore reale da scrivere."
        )
        user_parts: list[dict] = [
            {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(png).decode("ascii")}}
            for _, png in previews
        ]
        user_parts.append({"text": "Metadati degli slot visibili:\n" + json.dumps(meta, ensure_ascii=False)})
        user_parts.append({"text": summary})
        body = {
            "systemInstruction": {"parts": [{"text": instructions}]},
            "contents": [{"role": "user", "parts": user_parts}],
        }
        res = gemini.generate(model, "low", body, SLOT_FILL_SCHEMA)
        assignments: list[tuple[PdfSlot, str, str]] = []
        seen: set[str] = set()
        for item in (res.get("assignments") or []) if isinstance(res, dict) else []:
            if not isinstance(item, dict):
                continue
            sid = str(item.get("slotId") or "").strip()
            val = str(item.get("value") or "")
            align = str(item.get("align") or "left")
            if sid in by_id and sid not in seen and not _is_placeholder(val):
                seen.add(sid)
                assignments.append((by_id[sid], val, align))
    else:
        assignments = _local_assign_slots(slots, content, compiled_fields)

    out_pdf, filled = _stamp_slots(raw_pdf, assignments)
    return out_pdf, {"mode": "slots", "filledCount": filled, "totalSlots": len(slots)}


def _fill_vision_fallback(
    raw_pdf: bytes,
    doc: pymupdf.Document,
    title: str,
    content: str,
    compiled_fields: list[dict] | None,
    model: str,
) -> tuple[bytes, dict]:
    if not key("gemini"):
        return raw_pdf, {"mode": "vision", "filledCount": 0, "totalSlots": 0}

    page_dims = {pno: (p.rect.width, p.rect.height) for pno, p in enumerate(doc[:4], start=1)}
    previews = [
        {"inlineData": {"mimeType": "image/png", "data": base64.b64encode(_render_page_png(p, dpi=140)).decode("ascii")}}
        for p in doc[:4]
    ]
    summary = _build_content_summary(title, content, compiled_fields)
    instructions = (
        "Questo PDF non ha campi modulo interattivi né linee vettoriali rilevabili. "
        "Individua sulle immagini le coordinate normalizzate [ymin, xmin, ymax, xmax] su scala 0..1000 dove scrivere "
        "ciascun valore reale estratto dal documento compilato.\n"
        "Regole:\n"
        "1. page è il numero pagina 1-based.\n"
        "2. NON scrivere mai '[DA COMPLETARE:...]', 'N/A', 'TBD' o campi mancanti.\n"
        "3. NON sovrapporre il testo scritto alle etichette prestampate del modulo."
    )
    body = {
        "systemInstruction": {"parts": [{"text": instructions}]},
        "contents": [{"role": "user", "parts": [*previews, {"text": summary}]}],
    }
    res = gemini.generate(model, "low", body, VISION_FILL_SCHEMA)
    assignments: list[tuple[PdfSlot, str, str]] = []
    for idx, pl in enumerate((res.get("placements") or []) if isinstance(res, dict) else [], start=1):
        if not isinstance(pl, dict):
            continue
        pno = int(pl.get("page") or 0)
        box = pl.get("box_2d")
        val = str(pl.get("value") or "")
        if pno not in page_dims or not isinstance(box, list) or len(box) != 4 or _is_placeholder(val):
            continue
        pw, ph = page_dims[pno]
        ymin, xmin, ymax, xmax = [max(0.0, min(1000.0, float(v))) / 1000.0 for v in box]
        if xmax <= xmin or ymax <= ymin:
            continue
        rect = pymupdf.Rect(xmin * pw, ymin * ph, xmax * pw, ymax * ph)
        assignments.append((
            PdfSlot(slot_id=f"V{idx}", page=pno, kind="box", rect=rect),
            val,
            str(pl.get("align") or "left"),
        ))
    out_pdf, filled = _stamp_slots(raw_pdf, assignments)
    return out_pdf, {"mode": "vision", "filledCount": filled, "totalSlots": len(assignments)}


def fill_original_pdf(
    raw_pdf: bytes,
    title: str,
    content: str,
    compiled_fields: list[dict] | None = None,
    model: str = "gemini-4-hydrogen",
) -> tuple[bytes, dict]:
    """Compile compiled-document data directly onto an original template PDF."""
    if not raw_pdf:
        raise HTTPException(400, "Il PDF originale del modello è vuoto.")
    try:
        doc = pymupdf.open(stream=raw_pdf, filetype="pdf")
    except Exception as e:
        raise HTTPException(422, f"Impossibile aprire il PDF originale del modello: {e}") from e

    try:
        has_widgets = any(any(page.widgets() or []) for page in doc)
        if has_widgets:
            return _fill_acroform_pdf(raw_pdf, title, content, compiled_fields, model)

        slots = detect_vector_slots(doc)
        if len(slots) >= 3:
            return _fill_vector_slots(raw_pdf, doc, slots, title, content, compiled_fields, model)

        return _fill_vision_fallback(raw_pdf, doc, title, content, compiled_fields, model)
    finally:
        doc.close()
