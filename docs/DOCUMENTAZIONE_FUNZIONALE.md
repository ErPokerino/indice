# Documentazione Funzionale — Indice

**Indice** è un’applicazione locale per studi legali progettata per analizzare documenti, condurre ricerche mirate e redigere bozze di atti in chat mantenendo il controllo completo sulle fonti e sulla privacy dei dati.

Per una vista d’insieme visuale del funzionamento dell’agente vedi anche il diagramma vettoriale [flusso-indice.svg](file:///c:/Users/ASUS/Desktop/poc/legal/docs/flusso-indice.svg) e il riepilogo sintetico [ARCHITETTURA_E_ROADMAP.md](file:///c:/Users/ASUS/Desktop/poc/legal/docs/ARCHITETTURA_E_ROADMAP.md).

---

## 1. Struttura dell’area di lavoro

L’interfaccia è organizzata in tre colonne:

1. **Barra laterale sinistra (Studio e Conversazioni):**
   - **Pratiche:** contenitori isolati per ogni fascicolo/cliente. Ogni pratica mantiene separati documenti nel contesto, conversazioni e cartelle collegate nell’area Retrieval.
   - **Modelli di documenti:** libreria di schemi legali strutturati con istruzioni ed esempi stilistici.
   - **Retrieval:** gestione rapida delle cartelle locali collegate alla pratica.
   - **Conversazioni della pratica:** lista delle chat della pratica attiva. Con un **click singolo sul titolo** in intestazione (o sull’icona matita / `F2` nella lista) si rinomina direttamente in linea senza finestre modali.
   - **Guida rapida** e **Configurazione:** impostazioni di modello, strumenti, chiavi API e aspetto (Chiaro / Scuro / Sistema).

2. **Area centrale (Chat e Compositore):**
   - Cronologia dei turni con anteprima in streaming durante la generazione.
   - Compositore con selettore **Modello Gemini** (*Hydrogen* o *Neon*), **Livello di pensiero** (predefinito *Basso* per risposte rapide), **Modalità vocale**, barra di stima del **Contesto**, e pulsanti **Web** e **Cartelle** per la chat aperta.

3. **Pannello destro (Fonti o Editor Bozza):**
   - Scheda **Contesto:** documenti allegati alla conversazione attiva (con visualizzatore PDF/testo/tabelle, highlight delle citazioni e **nota/descrizione per l’assistente** associabile a ciascun file).
   - Scheda **Retrieval:** stato dello strumento Retrieval, riepilogo delle cartelle locali collegate e **nota descrittiva** per aiutare l’orchestratore e l’agente Retrieval a capire quando usarle.
   - **Pannello Bozza:** editor visuale / Markdown affiancato che si apre automaticamente quando viene generato un atto da un modello.

---

## 2. Contesto, Documenti e Citazioni Verificabili

### Differenza tra Contesto e Area Retrieval
- **Contesto:** contiene i documenti attivamente selezionati per la conversazione corrente. Tutti i documenti presenti in **Contesto** vengono passati ad ogni chiamata verso Gemini (sfruttando la *cache implicita del prefisso* di Gemini 4 per ridurre latenza e costi nei turni successivi della stessa chat). Ogni fonte supporta una **nota/descrizione** visibile sia all’orchestratore sia al modello in chat e voce.
- **Area Retrieval:** raccoglie collegamenti a cartelle del computer (anche molto grandi, ad es. manuali, raccolte normative, archivi storici) **senza** copiarle né caricarle in blocco nel contesto di ogni turno. Ogni cartella può avere una **descrizione per l’assistente** che guida l’orchestratore (`use_retrieval`) e l’agente (`browse_library`) nella scelta delle fonti. Il pulsante **Sfoglia computer** apre subito l’elenco delle cartelle (percorso scritto, ultima cartella visitata o cartella utente) e ogni riga si può scegliere al volo senza aprirla; le cartelle già collegate sono segnalate e non riproponibili, e il conteggio mostrato è quello dei **file indicizzabili**. Sfoglia sia sottocartelle sia i file presenti a ogni livello con formato e dimensione; cliccando direttamente sul **percorso di una cartella già collegata** (sia nella finestra **Area Retrieval** sia nella scheda laterale **Fonti → Retrieval**) è possibile esplorarne subito sottocartelle e file contenuti.

### Documenti scansionati, multimodalità e OCR
- **Nei documenti nel Contesto:** PDF e immagini vengono inviati direttamente come allegati multimodali a Gemini. Anche un **PDF scansionato privo di testo estraibile** viene letto e compreso visivamente dal modello in ogni sua pagina; ciò che manca senza testo vettoriale/OCR è la ricerca lessicale sul testo estratto e l’evidenziazione automatica del singolo riquadro rettangolare sulla pagina.
- **Nell’area Retrieval:** la ricerca lessicale istantanea (`search_text`) si basa sul testo estratto. Per i PDF scansionati privi di strato testuale e per le immagini, il flusso agentico già individua il file tramite catalogo/percorso e ne ispeziona le pagine visivamente con Gemini (`read_pages` allega le immagini delle pagine); in roadmap è previsto un **OCR opzionale** per renderli pienamente ricercabili anche lessicalmente.

### Verifica delle citazioni
Ogni risposta documentale usa marcatori in linea `[1]`, `[2]` collegati al passaggio e alla pagina esatta nel pannello **Fonti**. Prima di salvare il turno, il backend (`verify`) controlla che ogni ID esista nel catalogo del turno e che le citazioni testuali corrispondano ai passaggi originali. Per le nuove citazioni da cartelle collegate, Indice controlla l’impronta del file prima di aprirlo. Se il file cambia, resta consultabile l’estratto e si può aprire una copia identica già caricata nella pratica, quando presente. A fondo risposta l’interfaccia mostra **un solo riferimento cliccabile per ciascun documento citato**, mantenendo gli indici puntuali in linea nel testo.

---

## 3. Orchestratore e Componente Tool

A differenza di una pipeline rigida che esegue sempre tutte le ricerche, **Indice usa un Orchestratore** (`server/orchestrator.py`) che, prima di formulare la risposta, esamina la domanda dell’utente, la domanda precedente, l’elenco dei documenti già nel Contesto, le cartelle Retrieval disponibili e gli **strumenti effettivamente abilitati dall’utente**.

L’utente mantiene sempre il controllo esplicito sugli strumenti:
- Da **Configurazione → Strumenti**, abilitando o disabilitando **Ricerca web** e **Retrieval**.
- Sotto al compositore, **Web** e **Cartelle** sospendono o riattivano gli strumenti nella sola chat aperta.

La disattivazione in Configurazione vale per tutte le chat. Se manca una query web preparata, Indice mostra il testo da rivedere e attende la conferma prima di avviare la ricerca.

### 3.1 Tool `Ricerca web`
- **Come si attiva:** con il toggle **Web** attivo. Funziona **subito con la chiave Gemini configurata** tramite **Google Search nativo** (`tools: [{"google_search": {}}]`); in alternativa, in **Configurazione → Integrazioni**, l’utente può opzionalmente inserire una chiave **Tavily** (`tvly-...`) per usare Tavily come motore di ricerca esterno.
- **Come ragiona l’orchestratore:**
  1. Se la domanda riguarda solo i documenti allegati, saluti o riformulazioni di una bozza, `use_web = false` (nessuna chiamata esterna).
  2. Se servono fatti pubblici aggiornati, norme vigenti, giurisprudenza recente o notizie esterne, imposta `use_web = true`. Il modello riceve istruzioni per formulare **1–3 query mirate** omettendo i dati riservati. Se il modello non propone una query o ripete la domanda, Indice chiede di rivedere il testo prima di inviarlo al motore di ricerca.
- **Cosa entra nel contesto:** fino a 8 fonti web validate (`http`/`https`) con titolo, sito ed estratto, citabili nel testo con `[Web N]` e visibili nella sezione **Fonti web** con link esterni cliccabili. In caso di errore (chiave non valida, rete assente, quota), l’errore viene mostrato in chiaro nella scheda **Fonti web** della risposta e nei **Dettagli** del turno.

### 3.2 Tool `Retrieval` (Retrieval Agentico Veloce — Attivo)

Il motore di **Retrieval agentico in modalità veloce** (`server/retrieval.py`) è attivo sulle cartelle locali collegate alla pratica, progettato per replicare il metodo di ricerca di un professionista su archivi ampi (libri, manuali, cartelle eterogenee) restando entro i tempi interattivi della chat:

1. **Indicizzazione leggera in background (a costo zero per la chat):**
   - Appena colleghi o aggiorni una cartella (o all’avvio dell’app), un worker locale estrae il **testo per pagina**, genera un **indice full-text SQLite FTS5** (`retrieval_fts`) e legge **indice/capitoli (TOC)** dei documenti (`retrieval_docs`, `retrieval_pages`) senza copiare i file in `.indice/files`.
   - **Nessun embedding pesante sincrono** in chat e aggiornamento incrementale sui soli file nuovi o modificati: un file già indicizzato viene riconosciuto da **dimensione e data di modifica**, senza rileggerlo dal disco, così riverificare una cartella intatta costa pochi millisecondi anche con centinaia di documenti.
   - **Allineamento automatico:** ogni cartella attiva viene riverificata **all’avvio dell’app** e di nuovo quando una domanda la interroga dopo più di tre minuti dall’ultimo controllo. I file aggiunti o modificati a mano nella cartella entrano quindi nell’indice da soli, e quelli illeggibili al giro precedente (ad esempio aperti in un altro programma) vengono ritentati. **Sincronizza ora** resta la verifica completa: rilegge ogni file ignorando data e dimensione, utile quando un documento è stato riscritto senza che nessuna delle due sia cambiata.
   - **Guasti e cartelle illeggibili:** un errore inatteso durante l’indicizzazione porta la cartella in stato **Errore indice** con il motivo leggibile sulla sua scheda, invece di lasciarla ferma su «indicizzazione», e viene ritentato al riavvio. Se una sottocartella non si riesce a leggere, i file già indicizzati che non risultano più visibili **restano consultabili** invece di essere cancellati, e la cartella viene segnalata come **Parziale**.
   - **Avanzamento visibile:** appena l’indicizzazione parte la finestra **Area Retrieval** si chiude e nell’intestazione della chat compare una barra con cartella, file esaminati sul totale e percentuale; la barra scompare da sola quando tutte le cartelle sono pronte. Lo stesso avanzamento è riportato sulla scheda di ogni cartella (finestra **Area Retrieval** e scheda laterale **Fonti → Retrieval**). Mettere in pausa una cartella ferma anche l’indicizzazione in corso, che riparte alla riattivazione.
2. **Loop agentico veloce (massimo 4 iterazioni controllate):**
   Quando l’orchestratore attiva `use_retrieval = true`, un sub-agente veloce (`gemini-4-hydrogen`, livello `low`) esplora l’archivio con **4 micro-tool mirati**:
   - `browse_library(folder?, query?)`: consulta l’elenco dei file collegati, cartelle, `doc_id` e numero pagine (capisce *quali* documenti esistono, rispondendo subito a domande di catalogo come *«a quali libri hai accesso?»*).
   - `get_outline(doc_id, query?)`: legge indice/capitoli o anteprima del documento per individuare le pagine rilevanti nei libri lunghi.
   - `search_text(query, doc_id?)`: esegue una ricerca full-text FTS5 su tutto l’archivio o su un singolo file e restituisce snippet con **numero di pagina esatto**.
   - `read_pages(doc_id, start_page, end_page?)`: legge solo le pagine mirate individuate dagli step precedenti (fino a 4 pagine per chiamata; per pagine scansionate prive di testo genera immagini visive per Gemini).
   Oltre alla richiesta, il sub-agente riceve **gli ultimi tre scambi** della conversazione in forma compatta (domanda, sintesi della risposta e nomi dei documenti già citati), con l'istruzione di leggere le richieste ellittiche — *«e nella versione precedente?»*, *«quella clausola»* — alla luce di quel contesto e di cercare il soggetto reale invece delle parole letterali della domanda.
3. **Passaggio nel Contesto e Citazioni:**
   Solo il catalogo e le **pagine effettivamente lette** entrano nel contesto del turno e vengono verificate come fonti citabili `[1]` (con apertura diretta del file originale su disco tramite `/api/retrieval-docs/{id}/original` senza popolare la scheda **Contesto**). L’utente può ispezionare ogni chiamata ai micro-tool aprendo **Dettagli**.
4. **Richiesta di fonti dal modello che risponde (Attivo):**
   Lo scout consegna il materiale prima che la generazione cominci, ma è il modello che risponde l'unico a ragionare sul merito e quindi l'unico a sapere quale pagina gli manca. Se le fonti del turno rimandano a un articolo, un allegato o una clausola che non sono stati raccolti, il modello compila il campo `sourceRequest` con una richiesta mirata al posto della risposta (per esempio *«articolo 14 sulla penale nel contratto di fornitura»*): Indice riesegue il sub-agente Retrieval su quella richiesta, unisce le nuove pagine alle fonti citabili del turno e rigenera la risposta. Il giro aggiuntivo è **uno per turno** ed è disponibile solo con Retrieval attivo e almeno una cartella collegata; se il sub-agente non trova altro, il modello risponde con le fonti che ha e dichiara ciò che resta senza riscontro. Le chiamate ai micro-tool del secondo giro si leggono in **Dettagli** insieme a quelle del primo.
   Lo stesso vale quando la **verifica delle citazioni fallisce**: una citazione che non si riscontra può nascere da un passaggio che manca e non solo da disattenzione, quindi al richiamo a copiare i passaggi alla lettera si aggiunge — una volta per turno — il permesso di compilare `sourceRequest` invece di forzare un riferimento. I due giri di fonti e i due tentativi di verifica sono il tetto massimo: oltre, il turno si chiude con un errore leggibile e non viene salvato.
5. **Evoluzioni in Roadmap:**
   - **OCR opzionale** per PDF scansionati privi di testo estraibile (per abilitare `search_text` e highlight rettangolari su pagina).
   - **Modalità di ricerca approfondita**: lo stesso loop agentico con budget più ampi, quando l’utente sceglie analisi esaustiva anziché risposta rapida in chat.

---

## 4. Diagramma di flusso dell’agente

```mermaid
flowchart TD
    U[Messaggio utente + Contesto + Cronologia] --> O{Orchestratore\nGemini LOW o regole locali}
    O -->|Tool Web attivo e necessario| W[Ricerca web\nGoogle Search Gemini o Tavily]
    O -->|Tool Retrieval attivo e cartelle attive| R[Retrieval Agentico Veloce\nbrowse_library → get_outline → search_text → read_pages]
    O -->|Solo contesto / bozza / saluto| C
    W -->|Estratti e URL validati| C[Assemblaggio Contesto\nSistema + Prefisso Documenti + Cache]
    R -->|Catalogo + pagine mirate da FTS5/TOC| C
    C --> G[Generazione Gemini Streaming\nHydrogen / Neon + Livello Pensiero]
    G --> V{Verifica Citazioni\nverify IDs e quote letterali}
    V -->|Errore riferimento, max 1 retry| G
    V -->|Verificata| OUT[Risposta Markdown + Fonti + Bozze + Tabelle/Grafici]
    OUT --> DB[(Persistenza locale SQLite)]
```

---

## 5. Modelli, Bozze, Output strutturati e Modalità vocale

- **Modelli di documenti e Bozze:** 6 modelli preconfigurati (*Nota al cliente*, *Parere legale motivato*, *Lettera di diffida*, *NDA*, *Addendum contrattuale*, *Due Diligence / Red Flag*) personalizzabili tramite un pannello file unificato in cima all’editor con due ruoli chiari: **1. Compila i campi con l’AI** (*Genera struttura da file…*) per estrarre sezioni, campi e istruzioni da un documento esistente, e **2. Allega solo il file di base** (*Allega fac-simile o PDF…*) per aggiungere esempi di stile o moduli PDF compilabili senza toccare i campi già scritti. Le bozze si aprono nell’editor **Bozza** con modalità visuale e Markdown, **Affina in chat**, export in **MD**, **DOCX** e **PDF** (`/api/export/pdf`), oltre ad **Archivia con nome…**.
- **Compilazione diretta su PDF originale (`PDF originale`):** se il modello di documento ha un file PDF allegato come riferimento/modulo (es. moduli prestampati o schede ufficiali), nella scheda della bozza in chat compare anche il pulsante **PDF originale** (`/api/export/fill-template-pdf`), che compila i dati direttamente sul PDF di origine mantenendone intatto il layout grafico: supporta automaticamente PDF con campi modulo nativi (**AcroForm**), PDF vettoriali a caselle/righe tramite rilevamento geometrico e mappatura multimodale **Set-of-Mark** (`server/pdf_filler.py`), e fallback visivo su PDF scansionati.
- **Tabelle, grafici e timeline:** quando la richiesta chiede confronti numerici o ricostruzioni cronologiche, l’assistente genera tabelle esportabili in CSV e grafici interattivi SVG.
- **Modalità vocale (Gemini Live):** cliccando l’icona voce nel compositore la conversazione vocale parte immediatamente (con Gemini configurato), consentendo all’assistente di consultare i documenti nel contesto tramite `cerca_passaggi` e salvando la trascrizione del turno.

---

## 6. Configurazione, Aspetto e Sicurezza locale

- **Configurazione → Assistente:** scelta del tema dell’interfaccia (**Sistema**, **Chiaro**, **Scuro**), gestione **Chiave API Gemini** con test connessione, modifica Prompt di sistema, modello e livello di pensiero predefinito (*Basso*).
- **Configurazione → Strumenti:** attivazione/disattivazione di **Retrieval** e **Ricerca web**.
- **Configurazione → Integrazioni:** stato ricerca web (*Google Search via Gemini* attivo automaticamente, più eventuale chiave **Tavily** opzionale) e pulsante **Testa ricerca web**.
- **Guasti temporanei del servizio:** una chiamata a Gemini respinta da un limite di frequenza, da un errore passeggero del servizio o da una connessione caduta sul nascere viene **ripetuta fino a tre volte** con attesa crescente (mezzo secondo, poi uno; se il servizio indica un proprio `Retry-After` vince la sua indicazione, fino a otto secondi), così un inciampo di rete non butta via il turno insieme alle tornate di retrieval già pagate. Non vengono ripetute le richieste respinte nel merito (chiave non valida, modello non disponibile, richiesta malformata), né una lettura rimasta muta per tutto il timeout, né uno streaming interrotto **dopo** il primo frame, quando la risposta ha già cominciato a comparire a schermo: in quei casi l'errore arriva leggibile in chat.
- **Persistenza e sicurezza:** database SQLite in `.indice/indice.sqlite3`, originali in `.indice/files`, bozze archiviate in `.indice/archivio`; tutte le chiavi API restano salvate localmente e mascherate nelle risposte verso il browser.
