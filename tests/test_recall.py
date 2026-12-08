"""Strato A della valutazione: quante domande arrivano alla pagina giusta.

Interroga l'indice con tool_search_text, senza mai chiamare il modello: nessuna
chiave, nessun costo, pochi secondi. Per questo sta nella suite che gira in CI a
ogni pull request, e non fra gli script da lanciare a mano.

Il punteggio da solo non servirebbe a niente: quello che rende utile questo test è
il confronto con tests/baseline_recall.json. Due garanzie, nell'ordine di severità:

  1. nessuna domanda che oggi trova la pagina può smettere di trovarla;
  2. il totale delle domande risolte non può scendere.

Un miglioramento non fa fallire nulla: il test lo segnala e chiede di aggiornare la
baseline, così il nuovo livello diventa il minimo garantito da lì in avanti.

    uv run --no-sync python -m unittest tests.test_recall -v
    INDICE_AGGIORNA_BASELINE=1 uv run --no-sync python -m unittest tests.test_recall

La misura è il rango della pagina attesa fra i risultati: K_STRETTO guarda solo il
primo risultato, K_LARGO i primi tre, cioè quelli che il sub-agente leggerebbe
davvero prima di decidere.
"""

import json
import os
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from fastapi.testclient import TestClient

from server import retrieval
from server.app import app
from server.store import db
from tests.corpus_valutazione import CLASSI, DOMANDE, scrivi_corpus

BASELINE = Path(__file__).with_name("baseline_recall.json")
K_STRETTO = 1
K_LARGO = 3
LIMITE = 5


class RecallIndice(unittest.TestCase):
    def setUp(self):
        dati = tempfile.TemporaryDirectory()
        self.addCleanup(dati.cleanup)
        corpus = tempfile.TemporaryDirectory()
        self.addCleanup(corpus.cleanup)
        env = patch.dict(
            os.environ,
            {
                "INDICE_DATA_DIR": dati.name,
                "GEMINI_API_KEY": "",
                "GOOGLE_API_KEY": "",
                "TAVILY_API_KEY": "",
            },
        )
        env.start()
        self.addCleanup(env.stop)
        scrivi_corpus(corpus.name)
        client = TestClient(app)
        client.__enter__()
        self.addCleanup(client.__exit__, None, None, None)
        created = client.post(
            "/api/matters/1/folders", json={"path": corpus.name, "label": "Valutazione"}
        )
        self.assertEqual(created.status_code, 200, created.text[:400])
        esito = retrieval.index_folder(created.json()["folder"]["id"])
        self.assertEqual(esito["status"], "ready", esito)

    def ranghi(self) -> dict[str, int | None]:
        """Per ogni domanda, la posizione della pagina attesa fra i risultati (1 = prima)."""
        out = {}
        with db() as con:
            for qid, domanda, doc, pagina, _classe in DOMANDE:
                hits = retrieval.tool_search_text(con, 1, domanda, limit=LIMITE)["hits"]
                out[qid] = next(
                    (
                        i + 1
                        for i, h in enumerate(hits)
                        if h["name"] == doc and h["page"] == pagina
                    ),
                    None,
                )
        return out

    def test_recall_non_scende_sotto_la_baseline(self):
        ranghi = self.ranghi()
        classe = {qid: cl for qid, _d, _doc, _p, cl in DOMANDE}
        def risolte(k):
            return sorted(q for q, r in ranghi.items() if r is not None and r <= k)

        stretto, largo = risolte(K_STRETTO), risolte(K_LARGO)
        misura = {
            "totale": len(DOMANDE),
            f"risolte@{K_STRETTO}": len(stretto),
            f"risolte@{K_LARGO}": len(largo),
            "per_classe": {
                cl: f"{sum(1 for q in largo if classe[q] == cl)}/"
                    f"{sum(1 for c in classe.values() if c == cl)}"
                for cl in CLASSI
            },
            "trovate": largo,
            "mancate": sorted(set(ranghi) - set(largo)),
        }
        if os.getenv("INDICE_AGGIORNA_BASELINE") == "1":
            BASELINE.write_text(
                json.dumps(misura, indent=2, ensure_ascii=False) + "\n", encoding="utf-8"
            )
            print("baseline riscritta:", BASELINE)
            return
        attesa = json.loads(BASELINE.read_text(encoding="utf-8"))

        print(
            f"recall@{K_STRETTO} {misura[f'risolte@{K_STRETTO}']}/{misura['totale']} | "
            f"recall@{K_LARGO} {misura[f'risolte@{K_LARGO}']}/{misura['totale']} | "
            + " | ".join(f"{cl} {v}" for cl, v in misura["per_classe"].items())
        )

        self.assertEqual(
            sorted(ranghi),
            sorted(attesa["trovate"] + attesa["mancate"]),
            "il corpus è cambiato: rigenera la baseline con INDICE_AGGIORNA_BASELINE=1",
        )
        perse = [q for q in attesa["trovate"] if q not in largo]
        self.assertEqual(
            perse, [], f"domande che prima trovavano la pagina e ora no: {perse}"
        )
        for k in (K_STRETTO, K_LARGO):
            self.assertGreaterEqual(
                misura[f"risolte@{k}"],
                attesa[f"risolte@{k}"],
                f"il recall@{k} è sceso sotto la baseline",
            )
        guadagnate = [q for q in largo if q not in attesa["trovate"]]
        if guadagnate or misura[f"risolte@{K_STRETTO}"] > attesa[f"risolte@{K_STRETTO}"]:
            print(
                "migliorato: aggiorna la baseline con INDICE_AGGIORNA_BASELINE=1 "
                f"(nuove: {guadagnate or 'solo il rango'})"
            )
