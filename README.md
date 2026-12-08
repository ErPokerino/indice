# Indice

Applicazione locale per gestire pratiche legali, conversare con Gemini con citazioni verificabili sulle fonti nel contesto, cercare informazioni esterne sul web tramite Google Search (Gemini) o Tavily e compilare modelli di documenti legali in chat. La pratica iniziale **Fornitura Orione** contiene un contratto e un addendum interamente fittizi.

Per la guida completa alle funzionalità, ai tool e all'architettura del Retrieval vedi [docs/DOCUMENTAZIONE_FUNZIONALE.md](file:///c:/Users/ASUS/Desktop/poc/legal/docs/DOCUMENTAZIONE_FUNZIONALE.md) e [docs/flusso-indice.svg](file:///c:/Users/ASUS/Desktop/poc/legal/docs/flusso-indice.svg).

## Avvio su Windows

Sono necessari Node.js 22.13 o successivo e [uv](https://docs.astral.sh/uv/). Dalla cartella del progetto eseguire:

```powershell
npm.cmd start
```

Lo script prepara Python 3.12, installa le dipendenze, compila il frontend e avvia l’app su **[127.0.0.1:8765](http://127.0.0.1:8765)**. Per arrestarla premere Ctrl+C nel terminale di avvio.

### Configurazione chiave API Gemini

È possibile attivare Gemini in **due modi**:
1. **Direttamente dall'app**: aprire **Configurazione → Assistente**, incollare la propria chiave API Gemini, cliccare **Salva chiave** (salvata localmente nel database `.indice/indice.sqlite3`) ed eventualmente **Testa connessione**.
2. **Da file `.env` o variabile d'ambiente**: impostare `GEMINI_API_KEY` in `.env` (copiando `.env.example`) oppure come variabile d'ambiente.

In assenza di chiave, **Modalità locale** consente comunque di navigare le pratiche, gestire le cartelle dell'area Retrieval, compilare bozze dai modelli ed esplorare tabelle e grafici estrattivi sui documenti nel contesto.

## Funzionalità principali

- **Documenti nel contesto**: nel pannello **Fonti → Contesto** puoi caricare i documenti da allegare alla conversazione e rimuoverli dal contesto quando non servono. Tutti i file nel contesto vengono passati a Gemini (PDF/immagini letti anche se scansionati grazie alla multimodalità) con citazioni verificabili sulle fonti originali.
- **Area Retrieval (Agentico Veloce)**: nella sezione **Retrieval** (da sidebar o pannello **Fonti → Retrieval**) puoi sfogliare il computer vedendo cartelle e file presenti in ogni livello e collegare cartelle locali alla pratica. Un worker in background indicizza testi (SQLite FTS5) e capitoli senza copiare file, permettendo all'agente di consultare libri e archivi tramite `browse_library`, `get_outline`, `search_text` e `read_pages` con citazioni apribili direttamente sulla pagina originale. Se mentre scrive la risposta l'assistente si accorge che gli manca un passaggio richiamato dalle fonti (un articolo, un allegato), richiama il sub-agente con una richiesta mirata invece di chiudere con un riscontro assente.
- **Ricerca web autonoma (Google Search / Tavily)**: con Gemini configurato la ricerca web funziona già tramite **Google Search nativo**; in **Configurazione → Integrazioni** puoi inserire opzionalmente una chiave **Tavily** (`tvly-...`) e testare la connessione. In **Configurazione → Strumenti** scegli se rendere disponibile la ricerca per lo studio. Il pulsante **Web** agisce sulla chat aperta. Se Indice non riesce a preparare una query, puoi rivedere il testo prima di confermare la ricerca.
- **Modelli di documenti legali + Creazione da documento**: include modelli standard preconfigurati (*Nota al cliente*, *Parere legale motivato*, *Lettera di diffida e messa in mora*, *Accordo di riservatezza NDA*, *Addendum contrattuale*, *Scheda di Due Diligence / Red Flag Report*) personalizzabili liberamente, con **generazione automatica della struttura da un documento allegato** tramite Gemini (modificabile prima del salvataggio) ed esempi allegati da file.
- **Bozze modificabili**: usa un modello per generare una bozza nell'editor laterale **Bozza**, con formattazione visuale, sorgente Markdown, **Affina in chat**, esportazione in Markdown, DOCX, PDF o direttamente nel **PDF originale compilato**, e **Archivia con nome…**.
- **Aspetto**: scegli **Sistema**, **Chiaro** o **Scuro** in **Configurazione → Assistente → Aspetto**.
- **Output tabulari, grafici e timeline**: l'assistente produce tabelle interattive ordinabili/filtrabili (esportabili in CSV) e grafici SVG (`bar`, `horizontal_bar`, `line`, `donut`, `timeline`) quando richiesti.
- **Voce in diretta**: clicca sull'icona **Modalità vocale** per avviare subito la conversazione vocale con Gemini Live, che consulta i passaggi dei documenti nel contesto.
- **Persistenza locale**: il database `.indice/indice.sqlite3` conserva pratiche, conversazioni, fonti, impostazioni e modelli. Gli originali caricati sono in `.indice/files` e le cartelle create nell’app in `.indice/archivio`.

## Sviluppo e verifica

Frontend React, TypeScript, Vite, Radix UI e PDF.js. Backend FastAPI.

```powershell
uv sync --locked --python 3.12
npm.cmd ci
npm.cmd run build
uv run --no-sync python -m unittest discover -s tests -v
npx.cmd playwright test
```

### Valutazione del retrieval

Due strati, separati per costo.

**Recall dell'indice** (`tests/test_recall.py`): interroga l'indice su un corpus sintetico di quattro documenti e misura quante domande arrivano alla pagina giusta, senza mai chiamare il modello. Sta nella suite qui sopra, quindi gira in CI a ogni pull request: fallisce se una domanda che prima trovava la pagina smette di trovarla, o se il totale scende. Il minimo garantito è in `tests/baseline_recall.json`, con il punteggio diviso per classe di domanda (letterale, morfologia, sinonimo, numero). Dopo un miglioramento la baseline si riscrive:

```powershell
$env:INDICE_AGGIORNA_BASELINE = "1"; uv run --no-sync python -m unittest tests.test_recall
```

**Qualità delle risposte** (`tests/eval_risposte.py`): pone le stesse domande al modello vero e controlla quale pagina viene citata. Costa, quindi non è un test e non gira mai in CI; si lancia a mano prima e dopo una modifica al prompt, allo schema o alla pipeline. Lavora in una cartella dati temporanea su una pratica creata per l'occasione: l'archivio in `.indice` non viene toccato.

```powershell
uv run --no-sync python -m tests.eval_risposte
uv run --no-sync python -m tests.eval_risposte --completo
```

Ogni giro aggiunge una riga a `tests/storico_eval_risposte.jsonl`, così anche lanci sporadici formano una serie storica.
