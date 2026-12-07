import json
import re
from collections import defaultdict

from .store import rows

FIELDS = "c.id,c.doc,c.page,c.label,c.text,c.rects,c.visual,d.name,d.folder_id,d.rel_path"
JOIN = " FROM chunks c JOIN docs d ON c.doc=d.id "
STOP = {
    "nel",
    "nella",
    "nello",
    "nei",
    "delle",
    "degli",
    "della",
    "dello",
    "alle",
    "alla",
    "dai",
    "dal",
    "quale",
    "quali",
    "sono",
    "come",
    "cosa",
    "anche",
    "cerca",
    "pratica",
    "archivio",
    "contratto",
    "riporta",
    "dimmi",
    "puoi",
    "posso",
    "devo",
    "cliente",
    "aggiornato",
    "aggiornati",
    "una",
    "uno",
    "che",
    "del",
    "per",
    "con",
    "gli",
    "fra",
    "sul",
    "documenti",
    "riassunto",
    "riassumi",
    "sintesi",
    "tabella",
    "grafico",
    "mostra",
    "crea",
}


def words(q):
    return [
        w
        for w in re.findall(r"[^\W_]+", q.lower())
        if (len(w) > 2 or w.isdigit()) and w not in STOP
    ]


def public(r, quote=None):
    out = {
        "id": r["id"],
        "doc": r["doc"],
        "page": r["page"],
        "label": r["label"],
        "name": r["name"],
        "quote": r["text"] if quote is None else quote,
        "rects": json.loads(r["rects"]),
        "visual": bool(r["visual"]),
    }
    if r.get("retrieval_doc_id"):
        out["retrievalDocId"] = r["retrieval_doc_id"]
        if r.get("digest"):
            out["digest"] = r["digest"]
    return out


def selected_rows(con, matter, ids):
    if not ids:
        return []
    marks = ",".join("?" for _ in ids)
    return rows(
        con,
        "SELECT "
        + FIELDS
        + JOIN
        + f"WHERE d.matter=? AND d.id IN ({marks}) ORDER BY c.id",
        [matter, *ids],
    )


def match_selected(con, matter: int, ids: list[int] | set[int], q: str, limit: int = 4):
    selected_ids = list(ids)
    if not selected_ids:
        return []
    chunks = [r for r in selected_rows(con, matter, selected_ids) if not r["visual"]]
    if not chunks:
        return []
    tokens = list(dict.fromkeys(words(q)))
    if re.search(r"interromp|sciogli|reced|disdett|recesso|preavviso", q, re.IGNORECASE):
        tokens.extend(["recesso", "preavviso", "recedere"])
    tokens = list(dict.fromkeys(tokens))
    if not tokens:
        return chunks[:limit]
    ranks = defaultdict(int)
    for r in chunks:
        hay = (r["text"] + " " + (r["label"] or "")).casefold()
        score = sum(1 for w in tokens if w in hay)
        if score:
            ranks[r["id"]] = score
    if not ranks:
        return chunks[:limit]
    return sorted(
        (r for r in chunks if r["id"] in ranks),
        key=lambda r: (-ranks[r["id"]], r["id"]),
    )[:limit]
