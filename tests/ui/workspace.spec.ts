import AxeBuilder from "@axe-core/playwright";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { test as base, expect } from "@playwright/test";

const test = base.extend<{ guideSeen: boolean }>({
  guideSeen: [true, { option: true }],
});

test.beforeEach(async ({ page, guideSeen }) => {
  if (guideSeen) await page.addInitScript(() => localStorage.setItem("indice.guide.v1", "1"));
});

test("dalla risposta al documento originale, anche su mobile", async ({
  page,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto("/");
  await expect(
    page.getByRole("button", { name: "Revisione del preavviso", exact: true }).first(),
  ).toBeVisible();
  await expect(page.locator(".citations .source-link")).toHaveCount(2);

  // Il riferimento in linea deve avere un riquadro vero: col line-height azzerato
  // ereditato dal <sup> restava alto 2px e si vedeva una barretta al posto del numero.
  const inlineCite = page.locator(".answer sup button", { hasText: "[1]" }).first();
  // La misura va riprovata: subito dopo il commit di React l'elemento ha gia' il
  // suo layout ma non ancora i content quads, e boundingBox() restituisce null
  // per un istante (una misura secca falliva circa una volta su dodici).
  await expect(async () => {
    expect((await inlineCite.boundingBox())?.height ?? 0).toBeGreaterThan(12);
  }).toPass({ timeout: 5000 });
  await inlineCite.click();
  // Anche da attivo (testo bianco su fondo pieno) il numero resta leggibile
  const activeCite = page.locator(".answer sup button.active-inline-cite").first();
  await expect(activeCite).toHaveText("[1]");
  await expect(async () => {
    expect((await activeCite.boundingBox())?.height ?? 0).toBeGreaterThan(12);
  }).toPass({ timeout: 5000 });
  const pageField = page.getByRole("spinbutton", { name: /Vai alla pagina/ });
  await expect(pageField).toHaveValue("4");
  await expect(page.locator(".reader-page-jump")).toContainText("di 4");
  await expect(page.locator(".highlight")).toBeVisible();

  // Salto diretto a una pagina e zoom del documento
  await pageField.fill("2");
  await pageField.press("Enter");
  await expect(pageField).toHaveValue("2");
  await pageField.fill("99");
  await pageField.press("Enter");
  await expect(pageField).toHaveValue("4"); // il numero viene riportato nell'intervallo
  await page.getByRole("button", { name: "Aumenta lo zoom" }).click();
  const zoomValue = page.getByRole("button", { name: /^Zoom al/ });
  await expect(zoomValue).toHaveText("125%");
  await expect(page.locator(".reader-paper.zoomed")).toBeVisible();
  await zoomValue.click();
  await expect(zoomValue).toHaveText("100%");
  await expect(page.locator(".reader-paper.zoomed")).toHaveCount(0);
  const separator = page.getByRole("separator", { name: "Ridimensiona pannello fonti" });
  const widthBefore = await separator.getAttribute("aria-valuenow");
  await separator.focus();
  await separator.press("ArrowLeft");
  await expect(separator).toHaveAttribute("aria-valuenow", String(Number(widthBefore) + 24));
  for (const width of [1440, 1024, 768, 390, 320]) {
    await page.setViewportSize({ width, height: 844 });
    expect(
      await page.evaluate(() => document.documentElement.scrollWidth),
    ).toBeLessThanOrEqual(width);
  }
  await page
    .getByRole("button", { name: "Addendum", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toBeVisible();
  const excerpt = page.getByRole("region", { name: "Passaggio citato" });
  await expect(excerpt).toContainText("60 giorni");
  await expect(excerpt.getByRole("link", { name: "Apri originale" })).toHaveAttribute("href", /\/original#page=1$/);
  await expect(
    page.getByRole("dialog").getByRole("spinbutton", { name: /Vai alla pagina/ }),
  ).toHaveValue("1");
  await expect(page.getByRole("dialog").locator(".reader-page-jump")).toContainText("di 2");
  await page.getByRole("button", { name: "Mostra elenco documenti" }).click();
  await expect(page.getByRole("dialog", { name: "Documenti" })).toBeVisible();
  await page.getByRole("button", { name: /PDF Addendum.pdf/ }).click();
  await expect(page.getByRole("dialog", { name: "Anteprima fonte" })).toBeVisible();
  await page.keyboard.press("Escape");
  await page
    .getByRole("button", { name: "Modalità vocale", exact: true })
    .click();
  await expect(
    page.getByRole("dialog").getByRole("button", { name: "Configura Gemini" }),
  ).toBeEnabled();
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Parametri assistente" }).click();
  await expect(
    page.getByRole("dialog").getByRole("combobox", { name: "Modello Gemini" }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test("nuova conversazione, contesto senza fascicolo, upload e rimozione dal contesto", async ({
  page,
}) => {
  await page.goto("/");
  await expect(page.getByRole("button", { name: /Fascicolo/ })).toHaveCount(0);
  await expect(page.getByRole("button", { name: /Cerca nel fascicolo/ })).toHaveCount(0);
  await expect(page.getByRole("combobox", { name: "Formato risposta" })).toHaveCount(0);

  await page
    .getByRole("button", { name: "Nuova conversazione", exact: true })
    .click();
  const input = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await input.fill("Qual è il termine di preavviso?");
  await input.press("Enter");
  await expect(page.locator(".answer").last()).toContainText("60 giorni");
  await expect(page.locator(".answer").last()).toContainText("30 giorni");

  await page.getByRole("button", { name: "Allega documenti" }).click();
  await page
    .locator("input[type=file]")
    .setInputFiles({
      name: "Nota.txt",
      mimeType: "text/plain",
      buffer: Buffer.from("Numero intervento 578."),
    });
  await page
    .getByRole("button", { name: "Carica documenti", exact: true })
    .last()
    .click();
  await expect(
    page.getByRole("button", { name: "Rimuovi dal contesto Nota.txt" }),
  ).toBeVisible();
  await page.getByRole("button", { name: /TXT Nota\.txt/ }).click();
  await expect(page.locator(".extract")).toContainText("Numero intervento 578.");
  await page.reload();
  const removeNota = page.getByRole("button", { name: "Rimuovi dal contesto Nota.txt" });
  await expect(removeNota).toBeVisible();
  await removeNota.click();
  await expect(page.getByRole("button", { name: "Rimuovi dal contesto Nota.txt" })).toHaveCount(0);
});

test("il compositore conserva un testo distinto per ogni conversazione", async ({ page }) => {
  await page.goto("/");
  const original = page.locator(".session-list").getByRole("button", { name: "Revisione del preavviso", exact: true });
  await original.click();
  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Nota da finire nella prima conversazione.");
  await page.getByRole("button", { name: "Nuova conversazione", exact: true }).first().click();
  await expect(message).toHaveValue("");
  await message.fill("Nota per la seconda conversazione.");
  const second = page.locator(".session-list").getByRole("button", { name: "Nuova conversazione", exact: true }).first();
  await original.click();
  await expect(message).toHaveValue("Nota da finire nella prima conversazione.");
  await second.click();
  await expect(message).toHaveValue("Nota per la seconda conversazione.");
});

test("l’upload controlla i file prima di inviarli e la coda resta modificabile", async ({
  page,
}) => {
  const uploads: string[] = [];
  page.on("request", (request) => {
    if (request.url().includes("/upload")) uploads.push(request.url());
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Allega documenti" }).click();
  const fileInput = page.locator("input[type=file]");

  // Formato non supportato: segnalato subito, senza chiamare il server
  await fileInput.setInputFiles({
    name: "Archivio.zip",
    mimeType: "application/zip",
    buffer: Buffer.from("non supportato"),
  });
  await expect(page.locator(".upload-row.upload-error")).toContainText("Formato non supportato");
  await expect(page.getByRole("button", { name: "Carica documenti", exact: true })).toBeDisabled();

  // File vuoto: stesso trattamento
  await fileInput.setInputFiles({
    name: "Vuoto.txt",
    mimeType: "text/plain",
    buffer: Buffer.alloc(0),
  });
  await expect(page.locator(".upload-row", { hasText: "Vuoto.txt" })).toContainText("vuoto");

  // I file successivi si aggiungono alla coda invece di sostituirla
  await fileInput.setInputFiles({
    name: "Verbale.txt",
    mimeType: "text/plain",
    buffer: Buffer.from("Verbale di sopralluogo del 4 marzo."),
  });
  await expect(page.locator(".upload-row")).toHaveCount(3);
  await expect(page.locator(".upload-count")).toHaveText("1 file pronto");
  expect(uploads).toEqual([]);

  // Si tolgono i file rifiutati e si carica solo quello valido
  await page.getByRole("button", { name: "Togli dalla coda Archivio.zip" }).click();
  await page.getByRole("button", { name: "Togli dalla coda Vuoto.txt" }).click();
  await expect(page.locator(".upload-row")).toHaveCount(1);
  await page.getByRole("button", { name: "Carica documenti", exact: true }).last().click();

  const removeVerbale = page.getByRole("button", { name: "Rimuovi dal contesto Verbale.txt" });
  await expect(removeVerbale).toBeVisible();
  expect(uploads).toHaveLength(1);

  // Ripulisce il contesto per i test successivi
  await removeVerbale.click();
  await expect(page.getByRole("button", { name: "Rimuovi dal contesto Verbale.txt" })).toHaveCount(0);
});

test("anteprima incrementale, interruzione e nuovo invio del messaggio", async ({ page }) => {
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window);
    let intercepted = false;
    window.fetch = (input, init) => {
      if (intercepted || typeof input !== "string" || !input.endsWith("/send-stream")) {
        return fetchOriginal(input, init);
      }
      intercepted = true;
      const encoder = new TextEncoder();
      const stream = new ReadableStream({
        start(controller) {
          const frame = JSON.stringify({ event: "delta", value: "Anteprima della risposta [s42]" });
          controller.enqueue(encoder.encode(frame.slice(0, 17)));
          controller.enqueue(encoder.encode(frame.slice(17) + "\n"));
          init?.signal?.addEventListener("abort", () => {
            controller.error(new DOMException("Interrotto", "AbortError"));
          }, { once: true });
        },
      });
      return Promise.resolve(new Response(stream, {
        headers: { "Content-Type": "application/x-ndjson" },
      }));
    };
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Nuova conversazione", exact: true }).first().click();
  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Qual è il termine di preavviso?");
  await message.press("Enter");
  await expect(page.locator(".streaming-card")).toContainText("Anteprima della risposta");
  await expect(page.locator(".streaming-card")).not.toContainText("[s42]");
  await page.getByRole("button", { name: "Interrompi risposta" }).click();
  await expect(page.locator(".compose-notice")).toContainText("Risposta interrotta");
  await expect(page.locator(".streaming-card")).toHaveCount(0);
  await expect(page.locator(".transcript .turn")).toHaveCount(0);
  await expect(message).toHaveValue("Qual è il termine di preavviso?");
  await message.press("Enter");
  await expect(page.locator(".answer").last()).toContainText("30 giorni");
  await expect(page.locator(".transcript .turn")).toHaveCount(1);
});

test("la risposta in corso resta nella sua conversazione e non blocca la navigazione", async ({
  page,
}) => {
  // Trattiene l'ultimo frame del backend reale finche' il test non da' il via.
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window);
    const gate = new Promise<void>((resolve) => {
      (window as unknown as { release: () => void }).release = resolve;
    });
    window.fetch = async (input, init) => {
      if (typeof input !== "string" || !input.endsWith("/send-stream")) {
        return fetchOriginal(input, init);
      }
      const response = await fetchOriginal(input, init);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const stream = new ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (decoder.decode(value, { stream: true }).includes('"done"')) await gate;
          controller.enqueue(value);
        },
      });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
    };
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Nuova conversazione", exact: true }).first().click();
  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Qual è il termine di preavviso?");
  await message.press("Enter");
  await expect(page.locator(".streaming-card")).toBeVisible();

  // Si puo' leggere un'altra conversazione mentre Gemini risponde
  await page.locator(".session-link").last().click();
  await expect(page.locator(".streaming-card")).toHaveCount(0);
  await expect(page.locator(".compose-notice")).toContainText("Risposta in corso");
  await expect(page.getByRole("button", { name: "Configurazione", exact: true })).toBeEnabled();
  await expect(page.locator(".transcript .turn")).toHaveCount(1); // il turno di esempio della pratica

  // Tornando indietro l'anteprima e' ancora al suo posto
  await page.locator(".session-link").first().click();
  await expect(page.locator(".streaming-card")).toBeVisible();
  await expect(page.locator(".compose-notice")).toHaveCount(0);

  await page.evaluate(() => (window as unknown as { release: () => void }).release());
  await expect(page.locator(".streaming-card")).toHaveCount(0);
  await expect(page.locator(".transcript .turn")).toHaveCount(1);
  await expect(page.locator(".answer").last()).toContainText("preavviso");
});

test("configurazione semplificata, modelli, tabelle/grafici, area retrieval con file nel browser e cancellazione", async ({
  page,
}) => {
  await page.goto("/");

  // 1. Configurazione: senza Orchestratore, con Strumenti (Retrieval + Ricerca web)
  await page
    .getByRole("button", { name: "Configurazione", exact: true })
    .click();
  const dialog = page.getByRole("dialog", { name: "Configurazione" });
  await expect(dialog.getByRole("button", { name: "Orchestratore", exact: true })).toHaveCount(0);

  await page
    .getByLabel("Chiave API Gemini", { exact: true })
    .fill("AIzaSyDemoPlaywright9999");
  await page.getByRole("button", { name: "Salva chiave" }).click();
  await expect(dialog).toContainText("Salvata in app");
  await page.getByRole("button", { name: "Rimuovi chiave" }).click();
  await expect(dialog).toContainText("Non configurata");

  await dialog.getByRole("button", { name: "Strumenti", exact: true }).click();
  await expect(dialog.getByRole("checkbox", { name: "Retrieval" })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Ricerca web" })).toBeVisible();
  await expect(dialog.getByRole("checkbox", { name: "Ricerca semantica" })).toHaveCount(0);

  await dialog.getByRole("button", { name: "Assistente", exact: true }).click();
  const instructions = page.getByLabel(/Prompt di sistema/);
  await instructions.fill("Scrivi in italiano e cita i documenti disponibili.");
  await page.getByRole("button", { name: "Salva configurazione" }).click();
  await expect(dialog).toHaveCount(0);

  // 1b. Nota su documento nel Contesto persiste al ricaricamento
  const firstDocNoteBtn = page.locator(".file-list .file-note-btn").first();
  await firstDocNoteBtn.click();
  const docNoteBox = page.locator(".file-list .source-note-editor textarea");
  await docNoteBox.fill("Nota sul contratto principale per LLM");
  await page.locator(".file-list .source-note-editor").getByRole("button", { name: "Salva" }).click();
  await expect(page.locator(".file-list .source-note-preview").first()).toContainText(
    "Nota sul contratto principale per LLM",
  );
  await page.reload();
  await expect(page.locator(".file-list .source-note-preview").first()).toContainText(
    "Nota sul contratto principale per LLM",
  );

  // 2. Modelli di documenti: svuotamento campi opzionali, rimozione Incolla testo, pannello file unificato in alto e uso in chat
  await page
    .getByRole("button", { name: "Modelli di documenti", exact: true })
    .click();
  await page.getByRole("button", { name: "Nuovo modello", exact: true }).click();
  await expect(page.getByRole("button", { name: "Incolla testo" })).toHaveCount(0);
  await expect(page.getByRole("button", { name: "Genera struttura da file…" })).toBeVisible();
  await expect(page.getByRole("button", { name: "Allega fac-simile o PDF…" })).toBeVisible();

  // Accodamento di un modulo PDF di riferimento prima ancora di compilare il Nome
  await page.getByRole("button", { name: "Allega fac-simile o PDF…" }).click();
  await page.locator(".example-box input[type=file]").setInputFiles({
    name: "Modulo_Originale.pdf",
    mimeType: "application/pdf",
    buffer: Buffer.from(
      "JVBERi0xLjcKJcK1wrYKJSBXcml0dGVuIGJ5IE11UERGIDEuMjguMgoKMSAwIG9iago8PC9UeXBlL0NhdGFsb2cvUGFnZXMgMiAwIFIvSW5mbzw8L1Byb2R1Y2VyKE11UERGIDEuMjguMik+Pj4+CmVuZG9iagoKMiAwIG9iago8PC9UeXBlL1BhZ2VzL0NvdW50IDEvS2lkc1s0IDAgUl0+PgplbmRvYmoKCjMgMCBvYmoKPDwvRm9udDw8L2hlbHYgNSAwIFI+Pj4+CmVuZG9iagoKNCAwIG9iago8PC9UeXBlL1BhZ2UvTWVkaWFCb3hbMCAwIDMwMCAyMDBdL1JvdGF0ZSAwL1Jlc291cmNlcyAzIDAgUi9QYXJlbnQgMiAwIFIvQ29udGVudHNbNiAwIFJdPj4KZW5kb2JqCgo1IDAgb2JqCjw8L1R5cGUvRm9udC9TdWJ0eXBlL1R5cGUxL0Jhc2VGb250L0hlbHZldGljYS9FbmNvZGluZy9XaW5BbnNpRW5jb2Rpbmc+PgplbmRvYmoKCjYgMCBvYmoKPDwvTGVuZ3RoIDcwPj4Kc3RyZWFtCgpxCkJUCjEgMCAwIDEgNDAgMTQwIFRtCi9oZWx2IDExIFRmIFs8NGQ2ZjY0NzU2YzZmMjA1NDY1NzM3ND5dVEoKRVQKUQoKZW5kc3RyZWFtCmVuZG9iagoKeHJlZgowIDcKMDAwMDAwMDAwMCA2NTUzNSBmIAowMDAwMDAwMDQyIDAwMDAwIG4gCjAwMDAwMDAxMjAgMDAwMDAgbiAKMDAwMDAwMDE3MiAwMDAwMCBuIAowMDAwMDAwMjEzIDAwMDAwIG4gCjAwMDAwMDAzMjAgMDAwMDAgbiAKMDAwMDAwMDQwOSAwMDAwMCBuIAoKdHJhaWxlcgo8PC9TaXplIDcvUm9vdCAxIDAgUi9JRFs8QzNBM0MzODgzQ0MyQTQxRUMzQjIzMzdBNjAyQjI5M0Y+PDU5Njg1QTA4RkY5OTUzMjk0MEQ1OUNCODQwNzk2NEJBPl0+PgpzdGFydHhyZWYKNTI4CiUlRU9GCg==",
      "base64",
    ),
  });
  await expect(page.locator(".example-item-pending")).toContainText("Modulo_Originale.pdf");
  await expect(page.locator(".example-item-pending")).toContainText("PDF compilabile");
  await expect(page.locator(".example-item-pending")).toContainText("Salvato con il modello");
  await page.getByLabel("Nome", { exact: true }).fill("Modulo PDF Test");
  await page.getByRole("button", { name: "Salva modello" }).click();
  const pdfCard = page.locator(".template-card").filter({ hasText: "Modulo PDF Test" });
  await expect(pdfCard).toContainText("1 esempio allegato");
  await expect(pdfCard).toContainText("PDF compilabile");

  await page.getByRole("button", { name: "Nuovo modello", exact: true }).click();
  await page.getByLabel("Nome", { exact: true }).fill("Promemoria udienza");
  await page.getByLabel("Giurisdizione / Riferimento normativo").fill("Codice civile");
  await page.getByLabel("Sezioni, una per riga").fill("Fatti\nRichieste");
  await page
    .getByLabel("Campi richiesti, uno per riga")
    .fill("Data udienza\nGiudice");
  await page.getByRole("button", { name: "Salva modello" }).click();

  // Verifica che svuotando "Giurisdizione / Riferimento normativo" e salvando il valore resti vuoto
  await page
    .locator(".template-card")
    .filter({ hasText: "Promemoria udienza" })
    .getByRole("button", { name: "Modifica" })
    .click();
  await expect(page.getByLabel("Giurisdizione / Riferimento normativo")).toHaveValue("Codice civile");
  await page.getByLabel("Giurisdizione / Riferimento normativo").fill("");
  await page.getByRole("button", { name: "Salva modello" }).click();
  await page
    .locator(".template-card")
    .filter({ hasText: "Promemoria udienza" })
    .getByRole("button", { name: "Modifica" })
    .click();
  await expect(page.getByLabel("Giurisdizione / Riferimento normativo")).toHaveValue("");
  await page.getByRole("button", { name: "Indietro" }).click();

  // Verifica creazione modello da documento (precompilazione AI + file aggiunto subito nei File allegati in alto)
  await page.locator(".models-toolbar input[type=file]").setInputFiles({
    name: "Incarico_Consulenza.md",
    mimeType: "text/markdown",
    buffer: Buffer.from("# Incarico professionale\n\n## Art. 1 Oggetto\nAssistenza per [Nome Cliente]."),
  });
  await expect(page.getByLabel("Nome", { exact: true })).toHaveValue("Incarico professionale");
  await expect(page.getByText("File allegati (1)")).toBeVisible();
  await expect(page.locator(".example-item-pending")).toContainText("Incarico_Consulenza.md");
  await page.getByLabel("Nome", { exact: true }).fill("Modello Incarico Custom");
  await page.getByRole("button", { name: "Salva modello" }).click();
  await expect(
    page.locator(".template-card").filter({ hasText: "Modello Incarico Custom" }),
  ).toContainText("1 esempio allegato");

  await page
    .locator(".template-card")
    .filter({ hasText: "Promemoria udienza" })
    .getByRole("button", { name: "Usa in chat" })
    .click();
  await page.getByRole("combobox", { name: "Modello Gemini" }).click();
  await page.getByRole("option", { name: "Neon" }).click();
  await expect(
    page.getByRole("combobox", { name: "Modello Gemini" }),
  ).toHaveText("Neon");

  const msgBox = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await msgBox.fill(
    "Compila per Data udienza: 15 dicembre 2025. Giudice: Dott.ssa Bianchi.",
  );
  await page.getByRole("button", { name: "Invia messaggio" }).click();
  const generatedDraft = page.getByRole("textbox", { name: "Testo della bozza" });
  await expect(generatedDraft).toContainText("15 dicembre 2025");
  await expect(generatedDraft).toContainText("Dott.ssa Bianchi");

  // Le esportazioni della bozza stanno in un unico menu
  const docCard = page.locator(".doc-card").last();
  await expect(docCard.getByRole("button", { name: "DOCX", exact: true })).toHaveCount(0);
  await docCard.getByRole("button", { name: /^Esporta/ }).click();
  const exportMenu = docCard.getByRole("menu");
  await expect(exportMenu.getByRole("menuitem", { name: /Markdown/ })).toBeVisible();
  await expect(exportMenu.getByRole("menuitem", { name: /Word/ })).toBeVisible();
  const [pdfResp] = await Promise.all([
    page.waitForResponse((r) => r.url().endsWith("/api/export/pdf") && r.request().method() === "POST"),
    exportMenu.getByRole("menuitem", { name: "PDF", exact: true }).click(),
  ]);
  expect(pdfResp.status()).toBe(200);
  expect(pdfResp.headers()["content-type"]).toContain("application/pdf");
  await expect(docCard.getByRole("menu")).toHaveCount(0);

  // 3. Output tabellare e grafico in chat (senza selettore Formato risposta)
  await page.getByRole("button", { name: "Rimuovi modello attivo" }).click();
  await msgBox.fill("Confronta in una tabella il preavviso tra contratto e addendum");
  await msgBox.press("Enter");
  await expect(page.locator(".rich-table").last()).toBeVisible();

  // L'ordinamento della tabella e' annunciato agli screen reader
  const sortHeader = page.locator(".rich-table th").first();
  await expect(sortHeader).toHaveAttribute("aria-sort", "none");
  await sortHeader.getByRole("button").click();
  await expect(sortHeader).toHaveAttribute("aria-sort", "ascending");
  await sortHeader.getByRole("button").click();
  await expect(sortHeader).toHaveAttribute("aria-sort", "descending");

  await msgBox.fill("Mostra in un grafico il preavviso e le date di decorrenza");
  await msgBox.press("Enter");
  await expect(page.locator(".chart-svg").last()).toBeVisible();

  // Il grafico ha titolo, descrizione, punti raggiungibili da tastiera e dati in tabella
  const chartCard = page.locator(".data-card").last();
  await expect(chartCard.locator(".chart-svg title")).toHaveText(/\S/);
  await expect(chartCard.locator(".chart-svg desc")).toHaveText(/valor/);
  const firstPoint = chartCard.locator(".chart-svg [tabindex='0']").first();
  await expect(firstPoint).toHaveAttribute("aria-label", /\S/);
  // Il fuoco da tastiera sul punto mostra la nota, come il passaggio del mouse
  await firstPoint.evaluate((el) => (el as unknown as HTMLElement).focus());
  expect(await firstPoint.evaluate((el) => document.activeElement === el)).toBe(true);
  await expect(chartCard.locator(".chart-tooltip")).toBeVisible();
  await chartCard.locator(".chart-data > summary").click();
  await expect(chartCard.locator(".chart-data-table")).toBeVisible();
  const chartAudit = await new AxeBuilder({ page })
    .include(".data-card")
    .withRules(["color-contrast", "button-name", "label", "aria-valid-attr-value", "aria-allowed-attr"])
    .analyze();
  expect(chartAudit.violations.map(({ id }) => id)).toEqual([]);

  await page.setViewportSize({ width: 320, height: 844 });
  expect(
    await page.evaluate(() => document.documentElement.scrollWidth),
  ).toBeLessThanOrEqual(320);
  await page.setViewportSize({ width: 1440, height: 900 });

  // 4. Area Retrieval: sfoglia computer mostra sia cartelle sia file nel livello corrente
  const tmpFolder = fs.mkdtempSync(path.join(os.tmpdir(), "indice-folder-"));
  try {
    fs.mkdirSync(path.join(tmpFolder, "Sottocartella"));
    fs.writeFileSync(
      path.join(tmpFolder, "Verbale_Test.txt"),
      "Clausola speciale retrieval_cartella_ok.",
      "utf-8",
    );
    fs.writeFileSync(
      path.join(tmpFolder, "Appunti.xyz"),
      "File non supportato ma visibile",
      "utf-8",
    );
    await page
      .getByRole("button", { name: "Retrieval", exact: true })
      .first()
      .click();
    const retrievalDialog = page.getByRole("dialog", { name: "Area Retrieval" });
    await retrievalDialog
      .getByRole("textbox", { name: "Percorso cartella" })
      .fill(tmpFolder);
    await retrievalDialog.getByRole("button", { name: "Sfoglia computer" }).click();
    await expect(retrievalDialog.locator(".browser-entry", { hasText: "Sottocartella" })).toBeVisible();
    await expect(retrievalDialog.locator(".browser-file", { hasText: "Verbale_Test.txt" })).toBeVisible();
    await expect(retrievalDialog.locator(".browser-file", { hasText: "Appunti.xyz" })).toBeVisible();

    // Il filtro per nome restringe cartelle e file
    const browseFilter = retrievalDialog.getByRole("textbox", {
      name: "Filtra cartelle e file per nome",
    });
    await browseFilter.fill("appunti");
    await expect(retrievalDialog.locator(".browser-file", { hasText: "Appunti.xyz" })).toBeVisible();
    await expect(
      retrievalDialog.locator(".browser-entry", { hasText: "Sottocartella" }),
    ).toHaveCount(0);
    await expect(
      retrievalDialog.locator(".browser-file", { hasText: "Verbale_Test.txt" }),
    ).toHaveCount(0);
    await browseFilter.fill("nessuna-corrispondenza");
    await expect(retrievalDialog.locator(".browser-entries")).toContainText(
      "Nessun nome corrisponde al filtro",
    );
    await retrievalDialog.getByRole("button", { name: "Azzera" }).click();
    await expect(retrievalDialog.locator(".browser-entry", { hasText: "Sottocartella" })).toBeVisible();

    // La scelta mostra i file indicizzabili, non il totale dei file presenti
    await retrievalDialog
      .getByRole("button", { name: /Scegli questa cartella \(1 file indicizzabile\)/ })
      .click();
    await retrievalDialog.getByRole("button", { name: "Aggiungi a Retrieval" }).click();
    // Avviata l'indicizzazione la finestra si chiude da sola
    await expect(retrievalDialog).toHaveCount(0);

    await page
      .getByRole("button", { name: "Retrieval", exact: true })
      .first()
      .click();
    await expect(retrievalDialog.locator(".folder-card")).toContainText("1 file rilevati");

    // Cliccando sul percorso della cartella collegata in Area Retrieval si vede cosa c'è dentro
    await retrievalDialog.locator(".folder-path-btn").first().click();
    const folderInspector = retrievalDialog.locator(".folder-inspector-box");
    await expect(folderInspector).toBeVisible();
    await expect(folderInspector.locator(".browser-entry", { hasText: "Sottocartella" })).toBeVisible();
    await expect(folderInspector.locator(".browser-file", { hasText: "Verbale_Test.txt" })).toBeVisible();
    await expect(folderInspector.locator(".browser-file", { hasText: "Appunti.xyz" })).toBeVisible();
    await page.keyboard.press("Escape");

    // Verifica nella scheda Retrieval dell'inspector, nota cartella, percorso cliccabile e toggle rapido in chat
    await page.getByRole("button", { name: "Fonti" }).click().catch(() => undefined);
    await page.getByRole("button", { name: /^Retrieval \d+$/ }).click();
    const foldersBox = await page.locator(".inspector-folders").boundingBox();
    expect(foldersBox?.height ?? 0).toBeGreaterThan(60);
    await expect(page.locator(".mini-folder-card")).toContainText("1 file rilevati");
    await page.locator(".mini-folder-card").getByRole("button", { name: /^Nota per cartella/ }).click();
    await page.locator(".mini-folder-card .source-note-editor textarea").fill("Verbali e sopralluoghi storici");
    await page.locator(".mini-folder-card .source-note-editor").getByRole("button", { name: "Salva" }).click();
    await expect(page.locator(".mini-folder-card .source-note-preview")).toContainText("Verbali e sopralluoghi storici");

    await page.locator(".mini-folder-card .folder-path-btn").first().click();
    const reopenedDialog = page.getByRole("dialog", { name: "Area Retrieval" });
    await expect(reopenedDialog.locator(".folder-card .source-note-preview")).toContainText("Verbali e sopralluoghi storici");
    await expect(reopenedDialog.locator(".folder-inspector-box .browser-file", { hasText: "Verbale_Test.txt" })).toBeVisible();
    await page.keyboard.press("Escape");

    const retToggle = page.getByRole("button", { name: "Strumento Retrieval" });
    await expect(retToggle).toHaveAttribute("aria-pressed", "true");
    await retToggle.click();
    await expect(retToggle).toHaveAttribute("aria-pressed", "false");
    await retToggle.click();
    await expect(retToggle).toHaveAttribute("aria-pressed", "true");

    // Scollegare una cartella chiede conferma e si puo' annullare
    await page.locator(".mini-folder-card .folder-path-btn").first().click();
    await expect(page.locator(".folder-card")).toHaveCount(1);
    await page.locator(".folder-card").getByRole("button", { name: "Scollega", exact: true }).click();
    await expect(page.locator(".confirm-box")).toContainText("Vuoi scollegare");
    await page.getByRole("button", { name: "Annulla" }).click();
    await expect(page.locator(".confirm-box")).toHaveCount(0);
    await expect(page.locator(".folder-card")).toHaveCount(1);

    await page.locator(".folder-card").getByRole("button", { name: "Scollega", exact: true }).click();
    await page.getByRole("button", { name: "Scollega cartella", exact: true }).click();
    await expect(page.locator(".folder-card")).toHaveCount(0);
    // Il pannello ignora Escape mentre salva: riprova finche' non si chiude.
    await expect(async () => {
      await page.keyboard.press("Escape");
      await expect(page.locator(".modal")).toHaveCount(0, { timeout: 1000 });
    }).toPass({ timeout: 10000 });
    await expect(page.locator(".mini-folder-card")).toHaveCount(0);
  } finally {
    fs.rmSync(tmpFolder, { recursive: true, force: true });
  }

  // 5. Creazione e cancellazione pratica e conversazione
  await page.getByRole("button", { name: "Pratiche", exact: true }).first().click();
  await page.getByPlaceholder("Nome della pratica").fill("Pratica Temporanea");
  await page.getByRole("button", { name: "Crea pratica" }).click();
  await expect(page.locator(".crumb")).toContainText("Pratica Temporanea");

  await page
    .getByRole("button", { name: "Elimina conversazione Nuova conversazione" })
    .click();
  await page
    .getByRole("button", { name: "Elimina conversazione", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);

  await page.getByRole("button", { name: "Pratiche", exact: true }).first().click();
  await page
    .getByRole("button", { name: "Elimina pratica Pratica Temporanea" })
    .click();
  await page
    .getByRole("button", { name: "Elimina pratica", exact: true })
    .click();
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(page.locator(".crumb")).toContainText("Fornitura Orione");
});

test("audio bidirezionale con interruzione, pausa e microfono rilasciato", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        const sourceContext = new AudioContext();
        await sourceContext.resume();
        const output = sourceContext.createMediaStreamDestination();
        const tone = sourceContext.createOscillator();
        tone.connect(output); tone.start();
        const track = output.stream.getAudioTracks()[0];
        const stop = track.stop.bind(track);
        track.stop = () => {
          stop(); tone.stop(); void sourceContext.close();
          document.documentElement.dataset.micStopped = "true";
        };
        return output.stream;
      },
    });
  });
  await page.route("**/api/studio", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...await response.json(), online: true } });
  });
  let packets = 0, paused = false;
  let interrupt = () => {};
  await page.routeWebSocket("**/voice-live", (socket) => {
    socket.send(JSON.stringify({ event: "ready" }));
    interrupt = () => socket.send(JSON.stringify({ event: "interrupted" }));
    socket.onMessage((data) => {
      if (typeof data === "string") { paused ||= data === "pause"; return; }
      expect(data.byteLength).toBe(1280);
      if (++packets !== 1) return;
      socket.send(JSON.stringify({ event: "user", text: "Qual è il preavviso?" }));
      socket.send(JSON.stringify({ event: "assistant", text: "Trenta giorni." }));
      socket.send(Buffer.alloc(24000 * 2 * 4));
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Modalità vocale", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Parla con Indice" });
  await expect(dialog.getByRole("status")).toHaveText("Indice sta parlando");
  await expect(dialog.getByText("Trenta giorni.", { exact: false })).toBeVisible();
  interrupt();
  await expect(dialog.getByRole("status")).toHaveText("Indice ti ascolta");
  await dialog.getByRole("button", { name: "Silenzia microfono" }).click();
  await expect.poll(() => paused).toBe(true);
  const before = packets;
  await dialog.getByRole("button", { name: "Riattiva microfono" }).click();
  await expect.poll(() => packets).toBeGreaterThan(before);
  await dialog.getByRole("button", { name: "Termina" }).click();
  await expect(page.locator("html")).toHaveAttribute("data-mic-stopped", "true");
  await expect(dialog).toHaveCount(0);
});

test("la ricerca web autonoma dell'orchestratore mostra le fonti cliccabili", async ({ page }) => {
  await page.route("**/api/sessions/*/send-stream", async (route) => {
    const request = route.request();
    const payload = request.postDataJSON();
    expect(payload.question).toBe("Quali sono le linee guida pubbliche?");
    expect(payload.web_query).toBeUndefined();
    const response = await page.request.get(request.url().replace("/send-stream", ""));
    const session = await response.json();
    const turn = {
      id: 999,
      question: payload.question,
      text: "Risultato [Web 1].",
      sources: [],
      webQuery: "linee guida pubbliche",
      webQueries: ["linee guida pubbliche"],
      webSources: [{ id: 1, title: "Fonte ufficiale", site: "example.org", excerpt: "Estratto", url: "https://example.org/fonte" }],
      plan: [{ strategy: "web_search", query: "linee guida pubbliche", reason: "Verifica esterna", hits: 1 }],
      trace: ["Ricerca web · 1 fonti"],
      mode: "local",
    };
    await route.fulfill({
      contentType: "application/x-ndjson",
      body: JSON.stringify({ event: "done", value: { ...session, turns: [...session.turns, turn] } }) + "\n",
    });
  });
  await page.goto("/");
  await page.getByRole("button", { name: "Strumento Ricerca web" }).click();
  const dialog = page.getByRole("dialog", { name: "Configurazione" });
  await dialog.getByLabel("Chiave API Tavily").fill("test-web-key");
  await dialog.getByRole("button", { name: "Salva chiave Tavily" }).click();
  await expect(dialog).toContainText("Attiva · Tavily");
  await page.keyboard.press("Escape");
  await expect(page.getByRole("button", { name: "Strumento Ricerca web" })).toHaveAttribute("aria-pressed", "true");

  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Quali sono le linee guida pubbliche?");
  await message.press("Enter");
  const answer = page.locator(".turn").last();
  await expect(answer.getByRole("heading", { name: "Fonti web" })).toBeVisible();
  await expect(answer.locator(".web-citation")).toHaveAttribute("href", "https://example.org/fonte");
});

test("una query da rivedere si può correggere prima di riprendere la risposta", async ({ page }) => {
  const question = "Cerca sul web per Cliente Fittizio.";
  const query = "criteri pubblici per la consegna";
  const attempts: (string | undefined)[] = [];
  await page.route("**/api/sessions/*/send-stream", async (route) => {
    const request = route.request();
    const payload = request.postDataJSON();
    expect(payload.question).toBe(question);
    attempts.push(payload.reviewed_web_query);
    let event;
    if (payload.reviewed_web_query) {
      const session = await (await page.request.get(request.url().replace("/send-stream", ""))).json();
      session.turns.push({
        id: 10000, question, text: "Risultato della ricerca confermata.", sources: [],
        trace: [], mode: "local",
      });
      event = { event: "done", value: session };
    } else {
      event = { event: "error", value: { code: "review_web_query", suggestion: question } };
    }
    await route.fulfill({ contentType: "application/x-ndjson", body: JSON.stringify(event) + "\n" });
  });
  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill(question);
  await message.press("Enter");
  const review = page.getByRole("dialog", { name: "Verifica la ricerca web" });
  const input = review.getByRole("textbox", { name: "Testo da inviare al motore di ricerca" });
  await expect(input).toHaveValue(question);
  await review.getByRole("button", { name: "Annulla" }).click();
  await expect(message).toHaveValue(question);
  expect(attempts).toEqual([undefined]);
  await message.press("Enter");
  await input.fill(query);
  await review.getByRole("button", { name: "Cerca sul web" }).click();
  await expect(page.locator(".answer").last()).toContainText("Risultato della ricerca confermata.");
  await expect(review).toHaveCount(0);
  await expect.poll(() => attempts).toEqual([undefined, undefined, query]);
});

test("una citazione da un CSV collegato mostra l’estratto e segnala una sostituzione", async ({ page }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "indice-csv-"));
  const csv = path.join(folder, "Importi.csv");
  fs.writeFileSync(csv, "Voce,Importo\nServizio Quercia,1250\n");
  const created = await page.request.post("/api/matters", { data: { name: "Verifica archivio Quercia" } });
  expect(created.ok()).toBeTruthy();
  const { id, session } = await created.json();
  try {
    const linked = await page.request.post(`/api/matters/${id}/folders`, { data: { path: folder } });
    expect(linked.ok()).toBeTruthy();
    const data = await (await page.request.get(`/api/sessions/${session}`)).json();
    const posted = await page.request.post(`/api/sessions/${session}/send`, {
      data: { question: "Cerca nelle cartelle il Servizio Quercia", revision: data.revision, nonce: "csv-quercia" },
    });
    expect(posted.ok()).toBeTruthy();
    await page.addInitScript((sid) => localStorage.setItem("indice.session", String(sid)), session);
    await page.goto("/");
    const citation = page.locator(".citations").getByRole("button", { name: "Importi", exact: true });
    await citation.click();
    await expect(page.locator(".extract [data-active=true]")).toContainText("1250");
    fs.writeFileSync(csv, "Voce,Importo\nServizio Quercia,2600\n");
    await citation.click();
    await expect(page.locator(".citation-version")).toContainText("Il file sul disco è cambiato");
    await expect(page.locator(".citation-version blockquote")).toContainText("1250");
    await expect(page.getByRole("link", { name: "Apri file attuale" })).toBeVisible();
  } finally {
    await page.request.delete(`/api/matters/${id}`);
    fs.unlinkSync(csv);
    fs.rmdirSync(folder);
  }
});

test("rinomina e modifica manuale della bozza persistono dopo il ricaricamento", async ({ page }) => {
  await page.goto("/");
  await page.locator(".new-chat").click();
  await page.locator(".chat-header").getByRole("button", { name: "Nuova conversazione", exact: true }).click();
  const inlineInput = page.locator(".chat-title-row").getByRole("textbox", { name: "Titolo della conversazione" });
  await inlineInput.fill("Verbale per il cliente");
  await inlineInput.press("Enter");
  await expect(page.locator(".chat-header").getByRole("button", { name: "Verbale per il cliente", exact: true })).toBeVisible();

  await page.getByRole("button", { name: "Scegli modello di documento" }).click();
  await page
    .locator(".template-card")
    .filter({ hasText: "Nota al cliente" })
    .getByRole("button", { name: "Usa in chat" })
    .click();

  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Verifica il termine di preavviso.");
  await message.press("Enter");
  await expect(page.locator(".assistant-mode").last()).toHaveText("Indice");
  const pane = page.getByRole("complementary", { name: "Bozza del documento" });
  await expect(pane).toBeVisible();
  await expect(message).toBeVisible();
  await pane.getByLabel("Titolo della bozza").fill("Nota aggiornata");
  await pane.getByRole("button", { name: "Sorgente Markdown" }).click();
  await pane.getByRole("textbox", { name: "Sorgente Markdown" }).fill("# Nota aggiornata\n\nTesto rivisto a mano.");
  await pane.getByRole("button", { name: "Editor visuale" }).click();
  const editor = pane.getByRole("textbox", { name: "Testo della bozza" });
  await expect(editor).toContainText("Testo rivisto a mano.");
  await editor.locator("p").evaluate((paragraph) => {
    (paragraph.parentElement as HTMLElement).focus();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await pane.getByRole("button", { name: "Grassetto" }).click();
  await pane.getByRole("button", { name: "Corsivo" }).click();
  await expect(editor.locator("strong")).toHaveText("Testo rivisto a mano.");
  await expect(editor.locator("em")).toHaveText("Testo rivisto a mano.");
  await page.getByRole("button", { name: "Mostra fonti" }).click();
  await expect(page.getByRole("complementary", { name: "Fonti" })).toBeVisible();
  await page.getByRole("button", { name: "Bozza", exact: true }).click();
  await expect(editor.locator("strong")).toHaveText("Testo rivisto a mano.");
  await pane.getByRole("button", { name: "Salva in chat" }).click();
  await expect(page.locator(".doc-card")).toContainText("Modificata a mano");
  await pane.getByRole("button", { name: "Archivia con nome…" }).click();
  const archive = page.getByRole("dialog", { name: "Archivia con nome" });
  await archive.getByLabel("Nome del file").fill("Nota per il cliente");
  await archive.getByLabel("Cartella di destinazione").selectOption("new");
  await archive.getByLabel("Nome della nuova cartella").fill("Pareri");
  await expect(archive.locator(".archive-preview")).toContainText("Pareri");
  await archive.getByRole("button", { name: "Archivia documento" }).click();
  await expect(pane.getByRole("status")).toContainText("Pareri / Nota per il cliente.docx");
  await page.reload();
  await expect(page.locator(".chat-header").getByRole("button", { name: "Verbale per il cliente", exact: true })).toBeVisible();
  await expect(page.locator(".doc-card strong em, .doc-card em strong")).toHaveText("Testo rivisto a mano.");
  await page.getByRole("button", { name: "Apri bozza Nota aggiornata" }).click();
  await expect(pane.getByRole("status")).toContainText("Pareri / Nota per il cliente.docx");
  await editor.fill("Revisione ancora da salvare.");
  await pane.getByRole("button", { name: "Affina in chat" }).click();
  await expect(page.getByText("Bozza nel contesto")).toBeVisible();
  await message.fill("Rendi più breve la nota.");
  const request = page.waitForRequest((req) => req.url().endsWith("/send-stream"));
  await message.press("Enter");
  expect((await request).postDataJSON().draft_context.content).toContain("Revisione ancora da salvare.");
  await expect(page.locator(".turn").last()).toContainText("Per analizzarla o revisionarla in chat");
  await expect(page.locator(".doc-card")).toHaveCount(1);
  await expect(editor).toContainText("Revisione ancora da salvare.");
});

test("rinomina dalla lista senza cambiare chat e mantiene i titoli lunghi dentro la sidebar", async ({ page }) => {
  await page.goto("/");
  await page.locator(".new-chat").click();
  const heading = page.locator(".chat-title-row h1");
  await expect(heading).toHaveText("Nuova conversazione");
  const composer = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await composer.fill("Domanda in preparazione");

  const list = page.getByRole("navigation", { name: "Conversazioni della pratica" });
  await list.getByRole("button", { name: "Revisione del preavviso", exact: true }).hover();
  await list.getByRole("button", { name: "Rinomina conversazione Revisione del preavviso", exact: true }).click();
  const title = "Verifica dell’accordo di riservatezza e della clausola di preavviso " + "Protocollo".repeat(8);
  const inlineName = list.getByRole("textbox", { name: "Titolo della conversazione" });
  await expect(inlineName).toHaveValue("Revisione del preavviso");
  await inlineName.fill(title);
  await inlineName.press("Enter");
  await expect(inlineName).toHaveCount(0);
  await expect(heading).toHaveText("Nuova conversazione");
  await expect(composer).toHaveValue("Domanda in preparazione");

  const row = list.getByRole("button", { name: title, exact: true });
  await expect(row).toHaveAttribute("title", title);
  for (const width of [1440, 740]) {
    await page.setViewportSize({ width, height: 820 });
    expect(await list.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  }
  await row.click();
  await expect(heading).toHaveText(title);
  await row.press("F2");
  await expect(inlineName).toHaveValue(title);
  await page.keyboard.press("Escape");
  await expect(inlineName).toHaveCount(0);

  await page.setViewportSize({ width: 320, height: 780 });
  await page.getByRole("button", { name: "Apri navigazione" }).click();
  const drawer = page.getByRole("dialog", { name: "Studio" });
  const mobileList = drawer.getByRole("navigation", { name: "Conversazioni della pratica" });
  expect(await mobileList.evaluate((element) => element.scrollWidth - element.clientWidth)).toBeLessThanOrEqual(1);
  await mobileList.getByRole("button", { name: `Rinomina conversazione ${title}`, exact: true }).click();
  const mobileInput = mobileList.getByRole("textbox", { name: "Titolo della conversazione" });
  await expect(mobileInput).toHaveValue(title);
  await mobileInput.press("Escape");
  await expect(drawer).toBeVisible();
  await mobileList.getByRole("button", { name: `Rinomina conversazione ${title}`, exact: true }).click();
  await mobileInput.fill("Revisione del preavviso aggiornata");
  await mobileInput.press("Enter");
  await expect(drawer).toBeVisible();
  await expect(mobileList.getByRole("button", { name: "Revisione del preavviso aggiornata", exact: true })).toBeVisible();
  await page.reload();
  await expect(heading).toHaveText("Revisione del preavviso aggiornata");
});

test("l’editor organizza una bozza compatta e permette di modificare una singola clausola", async ({ page }) => {
  await page.route(/\/api\/sessions\/\d+$/, async (route) => {
    const response = await route.fetch();
    const session = await response.json();
    const turn = {
      id: 10000,
      question: "Mostra la bozza.",
      text: "Bozza di esempio.",
      mode: "local",
      sources: [],
      trace: [],
      document: {
        title: "Accordo dimostrativo",
        content: "Accordo dimostrativo. Parti e Premesse: Le parti sono [DA COMPLETARE: Nome]. Art. 1 · Oggetto: Le parti definiscono l’oggetto. Art. 2 · Durata: L’accordo dura 12 mesi.",
      },
    };
    await route.fulfill({ response, json: { ...session, turns: [turn] } });
  });
  await page.goto("/");
  await page.setViewportSize({ width: 390, height: 844 });
  await page.getByRole("button", { name: "Apri bozza Accordo dimostrativo" }).click();
  const sheet = page.getByRole("dialog", { name: "Bozza del documento" });
  const editor = sheet.getByRole("textbox", { name: "Testo della bozza" });
  await expect(editor.locator(".draft-field")).toHaveText("[DA COMPLETARE: Nome]");
  await expect(sheet.getByRole("combobox", { name: "Vai a sezione" }).locator("option")).toHaveCount(4);
  await expect(sheet.getByRole("button", { name: "Archivia con nome…" })).toBeEnabled();
  await editor.getByText("L’accordo dura 12 mesi.").evaluate((paragraph) => {
    (paragraph.parentElement as HTMLElement).focus();
    const range = document.createRange();
    range.selectNodeContents(paragraph);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await page.keyboard.insertText("L’accordo dura 18 mesi.");
  await expect(editor.getByText("L’accordo dura 18 mesi.")).toBeVisible();
  await sheet.getByRole("button", { name: "Sorgente Markdown" }).click();
  await expect(sheet.getByRole("textbox", { name: "Sorgente Markdown" })).toHaveValue(/definiscono l’oggetto\.[\s\S]*## Art\. 2 · Durata:\n\nL’accordo dura 18 mesi\./);
  await page.keyboard.press("Escape");
  await page.getByRole("button", { name: "Bozza", exact: true }).click();
  await expect(editor.getByText("L’accordo dura 18 mesi.")).toBeVisible();
});

test("le modifiche non salvate in Configurazione sopravvivono al salvataggio della chiave", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Configurazione", exact: true }).click();
  const dialog = page.getByRole("dialog", { name: "Configurazione" });
  const instructions = page.getByLabel(/Prompt di sistema/);
  const saved = await instructions.inputValue();
  await instructions.fill("Bozza di prompt non ancora salvata.");

  await page.getByLabel("Chiave API Gemini", { exact: true }).fill("AIzaSyDemoPlaywright0001");
  await page.getByRole("button", { name: "Salva chiave" }).click();
  await expect(dialog).toContainText("Salvata in app");
  await expect(instructions).toHaveValue("Bozza di prompt non ancora salvata.");

  await page.getByRole("button", { name: "Rimuovi chiave" }).click();
  await expect(dialog).toContainText("Non configurata");
  await expect(instructions).toHaveValue("Bozza di prompt non ancora salvata.");

  await instructions.fill(saved);
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
});

test("la dettatura trascrive l’audio e lo aggiunge al compositore", async ({ page }) => {
  await page.addInitScript(() => {
    Object.defineProperty(navigator.mediaDevices, "getUserMedia", {
      value: async () => {
        const context = new AudioContext();
        await context.resume();
        const output = context.createMediaStreamDestination();
        const tone = context.createOscillator();
        tone.connect(output);
        tone.start();
        const track = output.stream.getAudioTracks()[0];
        const stop = track.stop.bind(track);
        track.stop = () => {
          stop();
          tone.stop();
          void context.close();
          document.documentElement.dataset.micStopped = "true";
        };
        return output.stream;
      },
    });
  });
  await page.route("**/api/studio", async (route) => {
    const response = await route.fetch();
    await route.fulfill({ response, json: { ...(await response.json()), online: true } });
  });
  let contentType = "";
  await page.route("**/transcribe", async (route) => {
    contentType = route.request().headers()["content-type"] ?? "";
    await route.fulfill({ json: { text: "Verifica il termine di preavviso." } });
  });

  await page.goto("/");
  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Nota iniziale.");
  await page.getByRole("button", { name: "Dettatura vocale", exact: true }).click();
  const stopDictation = page.getByRole("button", { name: "Ferma dettatura", exact: true });
  await expect(stopDictation).toBeVisible();
  await page.waitForTimeout(400); // qualche frame audio prima di chiudere la registrazione
  await stopDictation.click();

  await expect(message).toHaveValue("Nota iniziale. Verifica il termine di preavviso.");
  await expect(page.locator("html")).toHaveAttribute("data-mic-stopped", "true");
  expect(contentType).toContain("multipart/form-data");
  await expect(page.getByRole("button", { name: "Dettatura vocale", exact: true })).toBeVisible();
});

test("i grafici disegnano i valori negativi sotto la linea dello zero", async ({ page }) => {
  // Inietta un grafico con un valore positivo e uno negativo di pari modulo
  await page.route("**/api/sessions/*", async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const session = await response.json();
    const last = session.turns?.at(-1);
    if (last) {
      last.charts = [
        {
          title: "Scostamento",
          subtitle: "Test dei valori negativi",
          type: "bar",
          unit: "%",
          data: [
            { label: "Crescita", value: 12, note: "sopra lo zero" },
            { label: "Calo", value: -12, note: "sotto lo zero" },
          ],
        },
      ];
    }
    await route.fulfill({ response, json: session });
  });

  await page.goto("/");
  const chart = page.locator(".data-card", { hasText: "Scostamento" }).locator(".chart-svg");
  await expect(chart).toBeVisible();
  const bars = chart.locator("rect");
  await expect(bars).toHaveCount(2);

  const positive = await bars.first().boundingBox();
  const negative = await bars.last().boundingBox();
  expect(positive).not.toBeNull();
  expect(negative).not.toBeNull();
  // Stesso modulo, stessa altezza: il valore negativo non viene schiacciato
  expect(Math.abs(positive!.height - negative!.height)).toBeLessThan(1.5);
  // La barra negativa parte dove finisce quella positiva: la linea dello zero
  expect(Math.abs(negative!.y - (positive!.y + positive!.height))).toBeLessThan(1.5);

  // Il valore resta leggibile anche nella tabella dei dati
  await page.locator(".data-card", { hasText: "Scostamento" }).locator(".chart-data > summary").click();
  await expect(
    page.locator(".data-card", { hasText: "Scostamento" }).locator(".chart-data-table"),
  ).toContainText("-12");
});

test("durante la risposta si può già scrivere il messaggio successivo", async ({
  page,
}) => {
  // Trattiene il frame finale del backend reale finche' il test non da' il via
  await page.addInitScript(() => {
    const fetchOriginal = window.fetch.bind(window);
    const gate = new Promise<void>((resolve) => {
      (window as unknown as { release: () => void }).release = resolve;
    });
    window.fetch = async (input, init) => {
      if (typeof input !== "string" || !input.endsWith("/send-stream")) {
        return fetchOriginal(input, init);
      }
      const response = await fetchOriginal(input, init);
      const reader = response.body!.getReader();
      const decoder = new TextDecoder();
      const stream = new ReadableStream({
        async pull(controller) {
          const { done, value } = await reader.read();
          if (done) {
            controller.close();
            return;
          }
          if (decoder.decode(value, { stream: true }).includes('"done"')) await gate;
          controller.enqueue(value);
        },
      });
      return new Response(stream, { headers: { "Content-Type": "application/x-ndjson" } });
    };
  });

  await page.goto("/");
  await page.getByRole("button", { name: "Nuova conversazione", exact: true }).first().click();
  const message = page.getByRole("textbox", { name: "Messaggio", exact: true });
  await message.fill("Qual è il termine di preavviso?");
  await message.press("Enter");
  await expect(page.locator(".streaming-card")).toBeVisible();

  // Il campo si svuota subito e resta scrivibile
  await expect(message).toHaveValue("");
  await expect(message).toBeEnabled();
  await message.fill("Domanda già pronta per dopo");

  await page.evaluate(() => (window as unknown as { release: () => void }).release());
  await expect(page.locator(".transcript .turn")).toHaveCount(1);
  // Il testo scritto in anticipo non viene cancellato dalla risposta che arriva
  await expect(message).toHaveValue("Domanda già pronta per dopo");

  // Due invii identici restano due turni distinti (la chiave di idempotenza cambia)
  const stopButton = page.getByRole("button", { name: "Interrompi risposta" });
  await expect(stopButton).toHaveCount(0);
  await message.fill("Ripeti il termine di preavviso");
  await message.press("Enter");
  await expect(page.locator(".transcript .turn")).toHaveCount(2);
  await expect(stopButton).toHaveCount(0);
  await message.fill("Ripeti il termine di preavviso");
  await message.press("Enter");
  await expect(page.locator(".transcript .turn")).toHaveCount(3);
});

test("un documento citato rimosso dal contesto resta accessibile e può essere ripristinato", async ({
  page,
}) => {
  await page.goto("/");
  await page.getByRole("button", { name: "Rimuovi dal contesto Contratto.pdf" }).click();
  const detachedSummary = page.locator("details.detached-docs > summary");
  await expect(detachedSummary).toContainText("Nella pratica, fuori dal contesto");
  await expect(page.locator(".answer button", { hasText: "[1]" }).first()).toBeEnabled();
  await page.locator(".answer button", { hasText: "[1]" }).first().click();
  await expect(page.locator(".highlight")).toBeVisible();

  await detachedSummary.click();
  await page.locator(".detached-row", { hasText: "Contratto.pdf" }).getByRole("button", { name: "Nel contesto" }).click();
  await expect(page.getByRole("button", { name: "Rimuovi dal contesto Contratto.pdf" })).toBeVisible();
});

test("l’esportazione PDF dall’editor laterale usa le modifiche live non salvate", async ({
  page,
}) => {
  await page.route(/\/api\/sessions\/\d+$/, async (route) => {
    if (route.request().method() !== "GET") return route.fallback();
    const response = await route.fetch();
    const session = await response.json();
    const turn = {
      id: 10001,
      question: "Prepara una nota.",
      text: "Nota pronta.",
      mode: "local",
      sources: [],
      trace: [],
      document: {
        title: "Nota esportabile",
        content: "Art. 1 · Oggetto: Testo iniziale della bozza.",
      },
    };
    await route.fulfill({ response, json: { ...session, turns: [turn] } });
  });

  let exportedPayload: { title?: string; content?: string } | null = null;
  await page.route("**/api/export/pdf", async (route) => {
    exportedPayload = route.request().postDataJSON();
    await route.fulfill({
      status: 200,
      contentType: "application/pdf",
      body: Buffer.from("%PDF-1.4\n%%EOF"),
    });
  });

  await page.setViewportSize({ width: 1440, height: 900 });
  await page.goto("/");
  await page.getByRole("button", { name: "Apri bozza Nota esportabile" }).click();
  const pane = page.locator(".document-pane");
  const editor = pane.getByRole("textbox", { name: "Testo della bozza" });
  await expect(editor).toBeVisible();
  await editor.getByText("Testo iniziale della bozza.").evaluate((node) => {
    (node.parentElement as HTMLElement).focus();
    const range = document.createRange();
    range.selectNodeContents(node);
    window.getSelection()!.removeAllRanges();
    window.getSelection()!.addRange(range);
  });
  await page.keyboard.insertText("Clausola export live 991.");
  await expect(editor).toContainText("Clausola export live 991.");

  await pane.getByRole("button", { name: /^Esporta/ }).click();
  await page.getByRole("menuitem", { name: "PDF", exact: true }).click();
  await expect.poll(() => exportedPayload?.content ?? "").toContain("Clausola export live 991.");
});

test("navigare in una sottocartella azzera il filtro di ricerca file", async ({ page }) => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "indice-folder-"));
  const sub = path.join(folder, "Sottocartella");
  fs.mkdirSync(sub);
  fs.writeFileSync(path.join(sub, "Verbale_sub.txt"), "Contenuto verbale sottocartella");
  try {
    await page.goto("/");
    await page.getByRole("button", { name: "Retrieval", exact: true }).first().click();
    const dialog = page.getByRole("dialog", { name: "Area Retrieval" });
    await dialog.getByRole("textbox", { name: "Percorso cartella" }).fill(folder);
    await dialog.getByRole("button", { name: "Sfoglia computer" }).click();

    const filterInput = dialog.getByRole("textbox", { name: "Filtra cartelle e file per nome" });
    await filterInput.fill("Sottocartella");
    await expect(filterInput).toHaveValue("Sottocartella");
    await dialog.locator(".browser-entry", { hasText: "Sottocartella" }).click();
    await expect(filterInput).toHaveValue("");
    await expect(dialog.locator(".browser-file", { hasText: "Verbale_sub.txt" })).toBeVisible();
  } finally {
    fs.rmSync(folder, { recursive: true, force: true });
  }
});

test.describe("prima apertura", () => {
  test.use({ guideSeen: false });

  test("la guida rapida si apre alla prima visita e resta chiusa dopo il ricaricamento", async ({ page }) => {
    await page.goto("/");
    const guide = page.getByRole("dialog", { name: "Guida rapida" });
    await expect(guide).toBeVisible();
    await expect(guide.getByRole("heading", { name: "Fonti nel contesto" })).toBeVisible();
    await guide.getByRole("button", { name: "Avanti" }).click();
    await expect(guide.getByRole("heading", { name: "Retrieval e Ricerca web" })).toBeVisible();
    await guide.getByRole("button", { name: "Avanti" }).click();
    await expect(guide.getByRole("heading", { name: "Modelli, Word e PDF originale" })).toBeVisible();
    await guide.getByRole("button", { name: "Avanti" }).click();
    await expect(guide.getByRole("heading", { name: "Voce e configurazione" })).toBeVisible();
    await guide.getByRole("button", { name: "Fine" }).click();
    await expect(guide).toHaveCount(0);
    await page.reload();
    await expect(page.getByRole("button", { name: "Rinomina conversazione", exact: true })).toBeVisible();
    await expect(guide).toHaveCount(0);
    await page.getByRole("button", { name: "Guida rapida", exact: true }).click();
    await expect(guide).toBeVisible();
  });
});
