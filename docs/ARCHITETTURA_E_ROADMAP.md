# Architettura e roadmap di Indice

Per la guida completa al funzionamento applicativo, ai tool e al Retrieval agentico vedi [DOCUMENTAZIONE_FUNZIONALE.md](file:///c:/Users/ASUS/Desktop/poc/legal/docs/DOCUMENTAZIONE_FUNZIONALE.md) e il diagramma [flusso-indice.svg](file:///c:/Users/ASUS/Desktop/poc/legal/docs/flusso-indice.svg).

## Cosa succede quando invii un messaggio

- **Contesto.** Indice invia configurazione, cronologia della conversazione, documenti selezionati nella scheda **Contesto** (PDF/immagini anche scansionati letti in modo multimodale da Gemini) e, se applicabile, istruzioni, campi ed esempi del modello di documento. **Affina in chat** include il testo corrente della bozza, anche prima del salvataggio, nel prossimo messaggio. Durante la digitazione, la stima dei token si svolge in locale.
- **Orchestratore e Strumenti.** In **Configurazione → Strumenti** (e tramite i pulsanti rapidi **Web** / **Retrieval** sotto al compositore) l'utente abilita o disabilita i tool a disposizione dell'orchestratore:
  - **Ricerca web (`web`):** se attivo, l'orchestratore decide autonomamente se servono informazioni esterne aggiornate, genera 1–3 query mirate (senza esporre dati riservati) e interroga **Google Search nativo tramite Gemini** (attivo di default con la chiave Gemini) oppure **Tavily** (se configurata una chiave `tvly-` opzionale in **Configurazione → Integrazioni**), aggiungendo fino a 8 fonti con link cliccabili (`[Web N]`) nel contesto. Eventuali errori di ricerca vengono mostrati direttamente nella risposta.
  - **Retrieval (`retrieval`):** se attivo e ci sono cartelle attive nell'area **Retrieval**, l'orchestratore lancia il sub-agente veloce (`server/retrieval.py`) che esplora l'indice locale SQLite FTS5 + TOC con i 4 micro-tool (`browse_library`, `get_outline`, `search_text`, `read_pages`) e porta nel turno solo catalogo e pagine mirate con citazioni verificabili (`[N]`).
- **Generazione e verifica.** Il modello usa il livello di pensiero scelto per la chat (predefinito **Basso**). Il risultato applica le regole per le citazioni (`[sID]` per i documenti nel contesto e le pagine Retrieval con 1 riferimento per documento a fondo risposta e indici `[N]` nel testo, `[wID]` per le fonti web) e verifica le citazioni prima del salvataggio del turno.
- **Cache.** Istruzioni e documenti nel contesto precedono le parti che cambiano a ogni turno, consentendo a Gemini 4 di riutilizzare il prefisso tramite cache implicita.

## Area Retrieval (Agentico Veloce — Attivo)

L'area **Retrieval** consente di sfogliare il filesystem locale (visualizzando sia sottocartelle sia file presenti a quel livello) e collegare cartelle alla pratica con stato *Attiva/Pausa*, indicizzazione incrementale in background su SQLite FTS5 + TOC dei capitoli e apertura diretta delle pagine citate dal file originale su disco senza copiarlo in **Contesto**.

## Roadmap

| Priorità | Requisiti aperti |
| --- | --- |
| Prossimo | **OCR opzionale** sui PDF scansionati per abilitare ricerca lessicale (`search_text`) e highlight dei passaggi sulla pagina. |
| Dopo | Modalità **ricerca approfondita** multi-passo su grandi archivi documentali. |
| Dopo | Revisione tabellare multi-documento con approvazione per cella ed export Excel. |
| Dopo | Versioni documentali citabili, confronto clausole e revisione da playbook. |
