"""Corpus di valutazione del retrieval: documenti sintetici e domande con la pagina attesa.

Lo stesso corpus serve i due strati della valutazione, così i numeri sono confrontabili:

  - tests/test_recall.py interroga l'indice e misura quante domande arrivano alla
    pagina giusta. Non chiama il modello: è deterministico e gira in CI a ogni PR.
  - tests/eval_risposte.py chiede le stesse domande al modello vero. Costa, quindi
    non è un test raccolto dalla suite: si lancia a mano quando serve.

Le domande sono etichettate per classe, perché il punteggio complessivo dice poco:
quello che conta è su quale classe l'indice cede.

  letterale  - la parola della domanda sta nella pagina: deve funzionare sempre.
  morfologia - la domanda usa un'altra forma flessa della stessa parola
               (disdetta / disdire, delibera / deliberato). L'indice è tokenizzato
               con unicode61 senza stemming, quindi qui è cieco.
  sinonimo   - la domanda usa un altro lemma per la stessa cosa (recesso / uscita
               anticipata, foro / causa). Nessun indice lessicale lo colma da solo:
               serve l'espansione dei termini o un giro in più del sub-agente.
  numero     - la domanda cita una cifra o un articolo di legge.
"""

from pathlib import Path

import pymupdf
from docx import Document

# Pagine dei documenti sintetici: una lista di righe per pagina. PyMuPDF le scrive
# una per riga e l'estrazione le restituisce nello stesso ordine.
PDF = {
    "Contratto_Fornitura.pdf": [
        [
            "Articolo 3 - Recesso",
            "Il recesso è ammesso con preavviso di trenta giorni.",
            "Resta salvo quanto previsto dall'articolo 14.",
        ],
        [
            "Articolo 14 - Penale",
            "In caso di scioglimento anticipato la penale ammonta a euro cinquemila.",
        ],
        [
            "Articolo 21 - Foro competente",
            "Per ogni controversia è competente in via esclusiva il Tribunale di Milano.",
        ],
    ],
    "Contratto_Locazione.pdf": [
        [
            "Articolo 2 - Durata",
            "Il conduttore può disdire il contratto con lettera raccomandata",
            "almeno sei mesi prima della scadenza.",
        ],
        [
            "Articolo 7 - Canone",
            "Il canone mensile è di euro milleduecento.",
            "Il deposito cauzionale è pari a tre mensilità.",
        ],
    ],
    "Diffida_Inadempimento.pdf": [
        [
            "Diffida ad adempiere",
            "Si intima di adempiere entro quindici giorni dal ricevimento.",
            "In difetto il contratto si intenderà risolto di diritto",
            "ai sensi dell'articolo 1454 del codice civile.",
        ],
    ],
}

DOCX = {
    "Verbale_Assemblea.docx": [
        "Verbale di assemblea ordinaria",
        "L'assemblea approva il bilancio e delibera la distribuzione degli utili.",
        "Il quorum deliberativo richiesto è del settanta per cento del capitale.",
    ],
}

# (id, domanda, documento atteso, pagina attesa, classe)
DOMANDE = [
    ("preavviso-recesso", "Qual è il preavviso previsto per il recesso?",
     "Contratto_Fornitura.pdf", 1, "letterale"),
    ("recedere-verbo", "Quando si può recedere?",
     "Contratto_Fornitura.pdf", 1, "morfologia"),
    ("penale-importo", "A quanto ammonta la penale?",
     "Contratto_Fornitura.pdf", 2, "letterale"),
    ("penale-cifra", "Cosa prevede il contratto per i cinquemila euro?",
     "Contratto_Fornitura.pdf", 2, "numero"),
    ("foro-competente", "Quale tribunale è competente per le controversie?",
     "Contratto_Fornitura.pdf", 3, "letterale"),
    ("foro-sinonimo", "Dove si radica la causa in caso di lite?",
     "Contratto_Fornitura.pdf", 3, "sinonimo"),
    ("disdetta-nome", "Qual è il termine per la disdetta?",
     "Contratto_Locazione.pdf", 1, "morfologia"),
    ("disdetta-forma", "Come va comunicata la disdetta al locatore?",
     "Contratto_Locazione.pdf", 1, "morfologia"),
    ("uscita-anticipata", "Come si esce in anticipo dalla locazione?",
     "Contratto_Locazione.pdf", 1, "sinonimo"),
    ("canone-importo", "Quanto è il canone mensile?",
     "Contratto_Locazione.pdf", 2, "letterale"),
    ("deposito-cauzionale", "A quanto ammonta il deposito cauzionale?",
     "Contratto_Locazione.pdf", 2, "letterale"),
    ("mensilita-numero", "Quante mensilità sono richieste a garanzia?",
     "Contratto_Locazione.pdf", 2, "numero"),
    ("diffida-termine", "Entro quanto tempo si deve adempiere?",
     "Diffida_Inadempimento.pdf", 1, "letterale"),
    ("inadempimento-sinonimo", "Cosa succede se il debitore non paga nei termini?",
     "Diffida_Inadempimento.pdf", 1, "sinonimo"),
    ("risoluzione-articolo", "Dove si richiama l'articolo 1454 del codice civile?",
     "Diffida_Inadempimento.pdf", 1, "numero"),
    ("quorum-delibera", "Qual è il quorum deliberativo dell'assemblea?",
     "Verbale_Assemblea.docx", 1, "letterale"),
    ("deliberato-verbo", "Cosa ha deliberato l'assemblea?",
     "Verbale_Assemblea.docx", 1, "morfologia"),
    ("bilancio-letterale", "L'assemblea ha approvato il bilancio?",
     "Verbale_Assemblea.docx", 1, "letterale"),
]

CLASSI = ("letterale", "morfologia", "sinonimo", "numero")


def scrivi_corpus(directory: str | Path) -> Path:
    """Materializza i documenti del corpus nella cartella indicata e la restituisce."""
    base = Path(directory)
    base.mkdir(parents=True, exist_ok=True)
    for nome, pagine in PDF.items():
        doc = pymupdf.open()
        for righe in pagine:
            doc.new_page().insert_text((40, 60), righe, fontsize=11)
        Path(base, nome).write_bytes(doc.tobytes())
        doc.close()
    for nome, righe in DOCX.items():
        docx = Document()
        for riga in righe:
            docx.add_paragraph(riga)
        docx.save(str(Path(base, nome)))
    return base
