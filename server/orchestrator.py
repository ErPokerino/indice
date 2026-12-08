import json
import re
from datetime import date
from functools import lru_cache

from fastapi import HTTPException

from . import gemini, retrieval, web_search
from .search import selected_rows
from .store import dump, key

PLAN_SCHEMA = {
    "type": "object",
    "properties": {
        "use_web": {"type": "boolean"},
        "web_queries": {"type": "array", "items": {"type": "string"}},
        "web_reason": {"type": "string"},
        "use_retrieval": {"type": "boolean"},
        "retrieval_reason": {"type": "string"},
    },
    "required": ["use_web", "web_queries", "use_retrieval"],
}


@lru_cache(maxsize=128)
def interpret(
    model: str,
    q: str,
    context_docs: tuple[str, ...],
    retrieval_folders: tuple[str, ...],
    available_tools: tuple[str, ...],
    previous_question: str,
    today: str = "",
):
    instructions = (
        "Agisci come orchestratore di un assistente legale italiano. "
        "Decidi quali strumenti abilitati in available_tools attivare per rispondere alla richiesta.\n"
        "- Strumento 'web' (solo se 'web' è in available_tools): imposta use_web=true quando la risposta "
        "richiede informazioni esterne o aggiornate, norme, giurisprudenza, prassi, notizie o fatti pubblici non "
        "presenti nei documenti nel contesto, oppure quando l'utente chiede di cercare sul web. "
        "In tal caso genera 1-3 query concise e mirate in web_queries senza esporre inutilmente dati riservati del cliente "
        "e spiega brevemente web_reason. Imposta use_web=false per domande risolvibili solo sui documenti allegati, "
        "saluti o semplici riformulazioni/revisioni di bozze.\n"
        "- Strumento 'retrieval' (solo se 'retrieval' è in available_tools e ci sono cartelle in retrieval_folders): "
        "imposta use_retrieval=true quando la richiesta fa riferimento alle cartelle collegate nell'area Retrieval, "
        "a libri, manuali o documenti disponibili in libreria (es. 'a quali libri hai accesso?'), oppure riguarda "
        "argomenti coerenti con i nomi o le note descrittive delle cartelle collegate in retrieval_folders "
        "che non trovano risposta nei soli documenti del contesto (considerando anche le note utente in "
        "documenti_nel_contesto per capire il ruolo esatto dei file già caricati), indicando retrieval_reason; "
        "altrimenti use_retrieval=false."
    )
    body = {
        "systemInstruction": {"parts": [{"text": instructions}]},
        "contents": [
            {
                "role": "user",
                "parts": [
                    {
                        "text": dump(
                            {
                                "data_odierna": today or date.today().isoformat(),
                                "richiesta": q,
                                "domanda_precedente": previous_question,
                                "documenti_nel_contesto": list(context_docs),
                                "cartelle_retrieval": list(retrieval_folders),
                                "available_tools": list(available_tools),
                            }
                        )
                    }
                ],
            }
        ],
    }
    return gemini.generate(model, "low", body, PLAN_SCHEMA)


MAX_RECENT_EXCHANGES = 3


def recent_exchanges(history: list[dict], limit: int = MAX_RECENT_EXCHANGES) -> list[dict]:
    """Gli ultimi scambi in forma compatta: sciolgono le domande ellittiche del sub-agente."""
    out = []
    for turn in history[-limit:] if history else []:
        try:
            result = json.loads(turn["result"])
        except (KeyError, TypeError, ValueError):
            continue
        entry = {"domanda": " ".join(str(turn.get("request") or "").split())[:300]}
        answer = " ".join(str(result.get("text") or "").split())
        if answer:
            entry["risposta"] = answer[:400]
        cited = list(dict.fromkeys(
            str(src["name"])
            for src in (result.get("sources") or [])
            if isinstance(src, dict) and src.get("name")
        ))
        if cited:
            entry["documenti_citati"] = cited[:6]
        if entry["domanda"]:
            out.append(entry)
    return out


def _clean_queries(raw_queries) -> list[str]:
    cleaned = []
    seen = set()
    for item in raw_queries if isinstance(raw_queries, list) else []:
        if not isinstance(item, str):
            continue
        text = " ".join(item.split())[:300]
        if text and text.casefold() not in seen:
            seen.add(text.casefold())
            cleaned.append(text)
        if len(cleaned) == 3:
            break
    return cleaned


def plan_turn(
    model: str,
    q: str,
    context_docs: list[dict],
    retrieval_folders: list[dict],
    history: list[dict],
    cfg: dict,
    route_live: bool,
    reviewed_web_query: str | None = None,
):
    tools = set(cfg.get("tools") or [])
    web_enabled = "web" in tools
    gem_key = key("gemini")
    tav_key = key("tavily")
    web_configured = bool(gem_key or (tav_key and not web_search.is_gemini_like_key(tav_key, gem_key)))
    retrieval_enabled = "retrieval" in tools

    available_tools: list[str] = []
    if web_enabled and web_configured:
        available_tools.append("web")
    if retrieval_enabled and retrieval_folders:
        available_tools.append("retrieval")

    use_web = False
    web_queries: list[str] = []
    web_reason = ""
    use_retrieval = False
    retrieval_reason = ""
    local_routing = False

    if q and route_live and available_tools:
        if gem_key:
            try:
                route = interpret(
                    model,
                    q,
                    tuple(
                        f"{d['name']} — Nota utente: {d['note'].strip()}"
                        if (d.get("note") or "").strip()
                        else d["name"]
                        for d in context_docs
                    ),
                    tuple(
                        f"{f['label']} ({f['file_count']} file) — Nota: {f['note'].strip()}"
                        if (f.get("note") or "").strip()
                        else f"{f['label']} ({f['file_count']} file)"
                        for f in retrieval_folders
                    ),
                    tuple(available_tools),
                    history[-1]["request"] if history else "",
                    date.today().isoformat(),
                )
            except HTTPException:
                route = None
                local_routing = True
            if isinstance(route, dict):
                if "web" in available_tools and route.get("use_web"):
                    use_web = True
                    web_queries = _clean_queries(route.get("web_queries"))
                    if " ".join(q.split())[:300].casefold() in {query.casefold() for query in web_queries}:
                        web_queries = []
                    web_reason = str(route.get("web_reason") or "Ricerca esterna selezionata dall'orchestratore").strip()
                if "retrieval" in available_tools and route.get("use_retrieval"):
                    use_retrieval = True
                    retrieval_reason = str(route.get("retrieval_reason") or "Consultazione area Retrieval selezionata dall'orchestratore").strip()
        if not gem_key or local_routing:
            if "web" in available_tools and re.search(
                r"\b(?:sul web|su internet|online|ricerca web|cerca sul web)\b", q, re.IGNORECASE
            ):
                use_web = True
                web_reason = "Richiesta esplicita di ricerca web"
            if "retrieval" in available_tools:
                q_cf = q.casefold()
                folder_tokens = {
                    tok
                    for f in retrieval_folders
                    for tok in re.findall(r"[^\W_]+", f"{f.get('label', '')} {f.get('note', '')}".casefold())
                    if len(tok) >= 4
                }
                if re.search(
                    r"\b(?:cartell\w*|retrieval|libr\w*|manual\w*|capitol\w*|test[oi]|document\w*)\b",
                    q,
                    re.IGNORECASE,
                ):
                    use_retrieval = True
                    retrieval_reason = "Richiesta sulle cartelle Retrieval"
                elif any(re.search(rf"\b{re.escape(tok)}\b", q_cf) for tok in folder_tokens):
                    use_retrieval = True
                    retrieval_reason = "Richiesta coerente con le cartelle Retrieval"

    if route_live and reviewed_web_query and "web" in available_tools:
        use_web = True
        web_queries = [reviewed_web_query.strip()]
        web_reason = "Ricerca confermata dall’utente"

    return {
        "model": model,
        "query": q,
        "use_web": use_web,
        "web_queries": web_queries if use_web else [],
        "web_reason": web_reason if use_web else "",
        "use_retrieval": use_retrieval,
        "retrieval_reason": retrieval_reason if use_retrieval else "",
        "local_routing": local_routing,
    }


def execute_plan(
    con,
    matter: int,
    plan: dict,
    selected: list[int],
    preview: bool = False,
    progress=None,
    history: list[dict] | None = None,
) -> dict:
    """progress riceve la fase in corso, per mostrarla mentre la risposta si prepara."""
    retained = selected_rows(con, matter, selected)
    trace = ["Pianificazione locale · Gemini non disponibile"] if plan["local_routing"] else []
    plan_steps = []
    web_sources = []
    executed_queries: list[str] = []
    web_error = ""
    retrieval_passages = []
    retrieval_catalog = None
    retrieval_media = []

    if plan["use_web"] and not preview:
        if progress:
            progress("searching")
        web_sources, query_logs, errors = web_search.search_many(
            plan["web_queries"], model=plan.get("model") or "gemini-4-hydrogen"
        )
        executed_queries = list(dict.fromkeys(entry["query"] for entry in query_logs))
        for entry in query_logs:
            plan_steps.append(
                {
                    "strategy": "web_search",
                    "query": entry["query"],
                    "reason": entry.get("error") or plan["web_reason"] or "Ricerca esterna autonoma dell'orchestratore",
                    "hits": entry["hits"],
                }
            )
        if web_sources:
            trace.append(f"Ricerca web · {len(web_sources)} fonti")
        elif errors:
            web_error = errors[0]
            trace.append(f"Ricerca web non riuscita · {web_error}")
        else:
            trace.append("Ricerca web · nessun risultato")

    if plan["use_retrieval"] and not preview:
        if progress:
            progress("retrieving")
        ret_res = retrieval.run_agentic_retrieval(
            con,
            matter,
            plan["query"],
            plan["retrieval_reason"],
            conversation=recent_exchanges(history),
        )
        retrieval_passages = ret_res["passages"]
        retrieval_catalog = ret_res.get("catalog")
        retrieval_media = ret_res.get("visual_media") or []
        plan_steps.extend(ret_res["plan_steps"])
        trace.extend(ret_res["trace"])

    return {
        "retained": retained,
        "retrieval_passages": retrieval_passages,
        "retrieval_catalog": retrieval_catalog,
        "retrieval_media": retrieval_media,
        "web_sources": web_sources,
        "web_queries": executed_queries,
        "web_error": web_error,
        "trace": trace,
        "plan_steps": plan_steps,
    }
