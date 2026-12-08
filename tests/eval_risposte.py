"""Strato B della valutazione: la risposta cita davvero la pagina giusta?

Questo script chiama Gemini per davvero, quindi costa. Per questo non è un test:
il nome non comincia per "test_", così `unittest discover` non lo raccoglie e la
suite in CI non può lanciarlo per sbaglio. Si esegue a mano, quando serve il numero:
prima e dopo una modifica al prompt, allo schema delle risposte o alla pipeline.

    uv run --no-sync python -m tests.eval_risposte              # 6 domande (rapido)
    uv run --no-sync python -m tests.eval_risposte --completo   # tutte le domande
    uv run --no-sync python -m tests.eval_risposte --domande disdetta-nome,penale-importo

Ogni domanda è un turno completo dell'app (pianificazione, sub-agente, risposta,
verifica delle citazioni), quindi vale più di una chiamata al modello: il giro
rapido costa come qualche minuto di uso normale, quello completo tre volte tanto.

Dove lavora, e perché l'archivio vero non rischia niente: la chiave viene letta una
volta dall'archivio configurato (o dall'ambiente, se è lì), poi tutto il giro si
svolge in una cartella dati temporanea, su una pratica creata per l'occasione. Non
nascono pratiche, conversazioni o cartelle nell'archivio in .indice, e i documenti
della pratica dimostrativa non entrano nel contesto: le uniche fonti possibili sono
quelle del corpus, altrimenti il punteggio misurerebbe un'altra cosa.

Il punteggio di ogni giro finisce in tests/storico_eval_risposte.jsonl, così anche
lanci sporadici formano una serie storica invece di essere numeri visti una volta.
"""

import json
import os
import sys
import tempfile
from datetime import datetime, timezone
from pathlib import Path
from uuid import uuid4

from fastapi.testclient import TestClient

from server.store import key
from tests.corpus_valutazione import CLASSI, DOMANDE, scrivi_corpus

STORICO = Path(__file__).with_name("storico_eval_risposte.jsonl")
RAPIDE = 6


def _scelte(argv: list[str]):
    """Le domande da porre: sei per il giro rapido, tutte con --completo, oppure un elenco."""
    for i, arg in enumerate(argv):
        grezzo = ""
        if arg.startswith("--domande="):
            grezzo = arg.split("=", 1)[1]
        elif arg == "--domande" and i + 1 < len(argv):
            grezzo = argv[i + 1]
        if grezzo:
            voluti = {v.strip() for v in grezzo.split(",") if v.strip()}
            scelte = [d for d in DOMANDE if d[0] in voluti]
            ignoti = voluti - {d[0] for d in scelte}
            if ignoti:
                sys.exit(f"domande inesistenti: {', '.join(sorted(ignoti))}")
            return scelte, "elenco"
    if "--completo" in argv:
        return list(DOMANDE), "completo"
    return list(DOMANDE[:RAPIDE]), "rapido"


def _esito(turno: dict, doc: str, pagina: int) -> str:
    """Confronta le fonti citate con la pagina attesa."""
    fonti = [(f.get("name"), f.get("page")) for f in turno.get("sources") or []]
    if turno.get("mode") != "gemini":
        return "turno locale, modello non usato"
    if not fonti:
        return "nessuna fonte"
    if (doc, pagina) in fonti:
        return "pagina giusta"
    if any(nome == doc for nome, _ in fonti):
        return "documento giusto, pagina sbagliata"
    return "fonte sbagliata"


def _app():
    """L'app si importa dopo INDICE_DATA_DIR, così non apre l'archivio vero."""
    from server.app import app

    return app


def main(argv: list[str]) -> int:
    chiave = key()
    if not chiave:
        print(
            "Valutazione saltata: nessuna chiave Gemini configurata.\n"
            "Salvala nell'app oppure imposta GEMINI_API_KEY nell'ambiente o in .env."
        )
        return 0
    scelte, giro = _scelte(argv)
    print(f"giro {giro}: {len(scelte)} domande, un turno completo ciascuna\n")

    esiti: list[tuple[str, str, str]] = []
    modello = None
    with tempfile.TemporaryDirectory() as dati, tempfile.TemporaryDirectory() as corpus:
        os.environ["INDICE_DATA_DIR"] = dati
        os.environ["GEMINI_API_KEY"] = chiave
        scrivi_corpus(corpus)
        with TestClient(_app()) as client:
            pratica = client.post("/api/matters", json={"name": "Valutazione retrieval"})
            pratica.raise_for_status()
            mid = pratica.json()["id"]
            cartella = client.post(
                f"/api/matters/{mid}/folders", json={"path": corpus, "label": "Contratti e corrispondenza"}
            )
            cartella.raise_for_status()
            for qid, domanda, doc, pagina, classe in scelte:
                sessione = client.post(
                    f"/api/matters/{mid}/sessions", json={"name": f"Eval {qid}"}
                ).json()["id"]
                revisione = client.get(f"/api/sessions/{sessione}").json()["revision"]
                risposta = client.post(
                    f"/api/sessions/{sessione}/send",
                    json={"question": domanda, "revision": revisione, "nonce": uuid4().hex},
                )
                if risposta.status_code != 200:
                    esito, citate = f"errore {risposta.status_code}", ""
                else:
                    turno = risposta.json()["turns"][-1]
                    modello = modello or turno.get("model")
                    esito = _esito(turno, doc, pagina)
                    citate = ", ".join(
                        f"{f.get('name')} p.{f.get('page')}"
                        for f in (turno.get("sources") or [])[:3]
                    )
                esiti.append((qid, classe, esito))
                print(f"{qid:24} {classe:10} {esito:38} {citate}")

    corrette = [q for q, _c, e in esiti if e == "pagina giusta"]
    per_classe = {
        cl: f"{sum(1 for q, c, e in esiti if c == cl and e == 'pagina giusta')}/"
            f"{sum(1 for _q, c, _e in esiti if c == cl)}"
        for cl in CLASSI
        if any(c == cl for _q, c, _e in esiti)
    }
    print(
        f"\npagina giusta: {len(corrette)}/{len(esiti)} | "
        + " | ".join(f"{cl} {v}" for cl, v in per_classe.items())
    )
    with STORICO.open("a", encoding="utf-8") as storico:
        storico.write(
            json.dumps(
                {
                    "data": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
                    "giro": giro,
                    "modello": modello,
                    "domande": len(esiti),
                    "pagina_giusta": len(corrette),
                    "per_classe": per_classe,
                },
                ensure_ascii=False,
            )
            + "\n"
        )
    print(f"punteggio aggiunto a {STORICO.name}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main(sys.argv[1:]))
