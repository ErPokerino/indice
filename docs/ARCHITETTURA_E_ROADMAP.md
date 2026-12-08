# Architettura e roadmap di Indice

Per la guida completa al funzionamento applicativo, ai tool e al Retrieval agentico vedi [DOCUMENTAZIONE_FUNZIONALE.md](file:///c:/Users/ASUS/Desktop/poc/legal/docs/DOCUMENTAZIONE_FUNZIONALE.md) e il diagramma [flusso-indice.svg](file:///c:/Users/ASUS/Desktop/poc/legal/docs/flusso-indice.svg).

## Cosa succede quando invii un messaggio

- **Contesto.** Indice invia configurazione, cronologia della conversazione, documenti selezionati nella scheda **Contesto** (PDF/immagini anche scansionati letti in modo multimodale da Gemini) e, se applicabile, istruzioni, campi ed esempi del modello di documento. **Affina in chat** include il testo corrente della bozza, anche prima del salvataggio, nel prossimo messaggio. Durante la digitazione, la stima dei token si svolge in locale.
- **Orchestratore e Strumenti.** In **Configurazione → Strumenti** l’utente sceglie gli strumenti disponibili per lo studio. Con **Web** e **Cartelle** può sospenderli nella singola chat.
  - **Ricerca web (`web`):** l’orchestratore decide se servono informazioni esterne e prepara fino a tre query con istruzioni per omettere i dati riservati. Se manca una query utilizzabile, il compositore chiede di rivederla e confermarla. Indice usa **Google Search tramite Gemini** o **Tavily** e aggiunge fino a otto fonti con link cliccabili (`[Web N]`). Gli errori di ricerca compaiono nella risposta.
  - **Retrieval (`retrieval`):** se attivo e ci sono cartelle attive nell'area **Retrieval**, l'orchestratore lancia il sub-agente veloce (`server/retrieval.py`) che esplora l'indice locale SQLite FTS5 + TOC con i 4 micro-tool (`browse_library`, `get_outline`, `search_text`, `read_pages`) e porta nel turno solo catalogo e pagine mirate con citazioni verificabili (`[N]`). Il sub-agente riceve anche gli ultimi scambi della conversazione (domanda, sintesi della risposta e documenti citati), così una richiesta ellittica come «e nella versione precedente?» viene cercata per il suo soggetto reale e non per le sue parole letterali.
- **Generazione e verifica.** Il modello usa il livello di pensiero scelto per la chat (predefinito **Basso**). Il risultato applica le regole per le citazioni (`[sID]` per i documenti nel contesto e le pagine Retrieval con 1 riferimento per documento a fondo risposta e indici `[N]` nel testo, `[wID]` per le fonti web) e verifica le citazioni prima del salvataggio del turno.
- **Richiesta di fonti al sub-agente.** Se con le fonti del turno manca un passaggio che l'archivio collegato potrebbe contenere (un articolo richiamato, un allegato, una clausola non raccolta dallo scout), il modello che risponde non chiude con un riscontro assente: compila `sourceRequest` con una richiesta mirata, Indice riesegue il sub-agente Retrieval su quella richiesta, aggiunge le pagine trovate al materiale citabile e rigenera la risposta. Una sola richiesta per turno, solo con Retrieval attivo e cartelle collegate; le chiamate del secondo giro compaiono in **Dettagli** come quelle del primo. Anche una **citazione che non si verifica** riapre la ricerca una volta per turno: insieme al richiamo a copiare i passaggi alla lettera, il modello riceve il permesso di chiedere il passaggio mancante invece di forzare un riferimento. Oltre questi limiti il turno si chiude con un errore, non con un altro tentativo.
- **Cache.** Istruzioni e documenti nel contesto precedono le parti che cambiano a ogni turno, consentendo a Gemini 4 di riutilizzare il prefisso tramite cache implicita.

## Area Retrieval (Agentico Veloce — Attivo)

L'area **Retrieval** consente di sfogliare il filesystem locale (visualizzando sia sottocartelle sia file presenti a quel livello) e collegare cartelle alla pratica con stato *Attiva/Pausa*, indicizzazione incrementale in background su SQLite FTS5 + TOC dei capitoli e apertura diretta delle pagine citate dal file originale su disco senza copiarlo in **Contesto**.

## Roadmap

| Priorità | Requisiti aperti |
| --- | --- |
| Prossimo | **OCR opzionale** sui PDF scansionati per abilitare ricerca lessicale (`search_text`) e highlight dei passaggi sulla pagina. |
| Prossimo | **Espansione dei termini nell'indice**: FTS5 è tokenizzato con `unicode61` senza stemming, quindi «disdetta» non trova la pagina che dice «disdire». `tests/test_recall.py` misura il divario sul corpus di valutazione: 8/8 sulle domande letterali e 3/3 su quelle numeriche, 1/4 sulla morfologia e 1/3 sui sinonimi. Oggi il sub-agente compensa riformulando, quindi è un intervento su costo, latenza e robustezza su archivi grandi, non sulla correttezza immediata. |
| Dopo | Modalità **ricerca approfondita**: lo stesso loop del sub-agente con budget più ampi (più iterazioni, più pagine, oltre i 25 s di wall clock) quando l'utente chiede un'analisi esaustiva invece della risposta rapida in chat. |
| Dopo | Revisione tabellare multi-documento con approvazione per cella ed export Excel. |
| Dopo | Versioni documentali citabili, confronto clausole e revisione da playbook. |
