import io
import base64
import asyncio
import json
import os
import sqlite3
import tempfile
import time
import unittest
from pathlib import Path
from unittest.mock import patch
from uuid import uuid4

import pymupdf
import httpx
from docx import Document
from fastapi import HTTPException
from fastapi.testclient import TestClient
from openpyxl import Workbook
from PIL import Image

from server import assistant, gemini, orchestrator, pdf_filler, retrieval, web_search
from server.app import Draft, Send, app
from server.demo import _cleanup_mismatched_tavily_key
from server.store import db, normalize_config


class Workflows(unittest.TestCase):
    def setUp(self):
        folder = tempfile.TemporaryDirectory()
        self.addCleanup(folder.cleanup)
        env = patch.dict(
            os.environ,
            {
                "INDICE_DATA_DIR": folder.name,
                "GEMINI_API_KEY": "",
                "GOOGLE_API_KEY": "",
                "TAVILY_API_KEY": "",
            },
        )
        env.start()
        self.addCleanup(env.stop)
        self.client = TestClient(app)
        self.client.__enter__()
        self.addCleanup(self.client.__exit__, None, None, None)
        self.session = self.req(
            "post", "/matters/1/sessions", json={"name": "Prova fonti"}
        )["id"]

    def req(self, method, path, **kwargs):
        response = getattr(self.client, method)("/api" + path, **kwargs)
        self.assertLess(response.status_code, 300, response.text[:800])
        return response.json()

    def session_data(self):
        return self.req("get", "/sessions/" + str(self.session))

    def draft(self, q, **kwargs):
        return {
            "question": q,
            "revision": self.session_data()["revision"],
            "nonce": uuid4().hex,
            **kwargs,
        }

    def send(self, q, **kwargs):
        return self.req(
            "post", f"/sessions/{self.session}/send", json=self.draft(q, **kwargs)
        )["turns"][-1]

    def change(self, **kwargs):
        s = self.session_data()
        return self.req(
            "put",
            f"/sessions/{self.session}",
            json={
                **{k: s[k] for k in ("model", "level", "selected", "revision")},
                **kwargs,
            },
        )

    def upload(self, name, data, attach=True):
        return self.req(
            "post",
            f"/sessions/{self.session}/upload",
            files={"file": (name, data)},
            data={"attach": str(attach).lower()},
        )

    def test_named_archive_writes_docx_and_updates_folder_count(self):
        turn = self.send("Prepara una nota sul preavviso", template=1)
        path = f"/sessions/{self.session}/turns/{turn['id']}/document"
        body = {
            "title": "Nota",
            "content": "Testo **concordato** per protocollo Primula.",
            "revision": self.session_data()["revision"],
            "archive": {"filename": "Nota firmata", "new_folder": "Pareri", "request": uuid4().hex},
        }
        saved = self.req("patch", path, json=body)
        receipt = saved["turns"][-1]["document"]["archived"]
        output = Path(receipt["path"])
        self.assertEqual(output.name, "Nota firmata.docx")
        self.assertEqual(output.parent.name, "Pareri")
        self.assertIn("protocollo Primula", " ".join(p.text for p in Document(output).paragraphs))
        pareri = next(f for f in saved["folders"] if f["id"] == receipt["folderId"])
        self.assertEqual(pareri["fileCount"], 1)
        self.assertEqual(self.req("patch", path, json=body)["revision"], saved["revision"])
        before = output.read_bytes()
        body.update(revision=saved["revision"], content="Altra versione")
        body["archive"] = {"filename": output.name, "folder_id": receipt["folderId"], "request": uuid4().hex}
        self.assertEqual(self.client.patch("/api" + path, json=body).status_code, 409)
        self.assertEqual(output.read_bytes(), before)
        body["archive"]["filename"] = "../fuori"
        self.assertEqual(self.client.patch("/api" + path, json=body).status_code, 422)
        self.assertEqual(self.session_data()["revision"], saved["revision"])
        with tempfile.TemporaryDirectory() as external:
            body["archive"] = {"filename": "Revisione", "directory": external, "request": uuid4().hex}
            saved = self.req("patch", path, json=body)
            self.assertTrue((Path(external) / "Revisione.docx").is_file())
            self.assertEqual(saved["turns"][-1]["document"]["content"], "Altra versione")

    def test_literal_citations_reject_changed_quantities(self):
        passage = dict(id=1, doc=1, page=1, name="Contratto", label="p. 1",
                       text="Il preavviso è di 130 giorni.", rects="[]", visual=0)
        for quote in ("Il preavviso è di 90 giorni.", "30 giorni"):
            with self.subTest(quote=quote), self.assertRaises(ValueError):
                assistant.verify({"text": quote + " [s1]", "citations": [{"id": 1, "quote": quote}]}, {1: passage})

    def test_web_fallback_requires_confirmed_query_and_respects_chat_tools(self):
        self.req("put", "/config/web-search-key", json={"apiKey": "tvly-test"})
        question = "Cerca sul web la regola per Cliente Prova, pratica TEST-42."
        query = "regola pubblica"
        with patch.object(web_search, "search_many", return_value=([], [{"query": query, "hits": 0}], [])) as search:
            request = self.draft(question)
            path = f"/api/sessions/{self.session}/send"
            denied = self.client.post(path, json=request)
            self.assertEqual(denied.status_code, 409)
            self.assertEqual(denied.json()["detail"]["code"], "review_web_query")
            search.assert_not_called()
            self.assertEqual(self.session_data()["turns"], [])
            approved = self.client.post(path, json={**request, "reviewed_web_query": query})
            self.assertEqual(approved.status_code, 200, approved.text[:300])
            self.assertEqual(search.call_args.args[0], [query])
            self.assertEqual(approved.json()["turns"][-1]["webQueries"], [query])
            self.change(disabled_tools=["web"])
            search.reset_mock()
            self.send(question, reviewed_web_query=query)
            search.assert_not_called()
            self.change(level="high")
            self.assertEqual(self.session_data()["disabledTools"], ["web"])
            other = self.req("post", "/matters/1/sessions", json={"name": "Seconda"})["id"]
            self.assertEqual(self.req("get", f"/sessions/{other}")["disabledTools"], [])
            self.assertIn("web", self.req("get", "/studio")["settings"]["tools"])

    def test_saved_draft_controls_original_pdf_values(self):
        raw_form = pymupdf.open()
        page = raw_form.new_page()
        widget = pymupdf.Widget()
        widget.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        widget.field_name = "Destinatario"
        widget.rect = pymupdf.Rect(20, 40, 300, 70)
        page.add_widget(widget)
        raw = raw_form.tobytes()
        raw_form.close()
        old_fields = [{"field": "Destinatario", "value": "Alfa"}]
        for value in ("Beta", "[DA COMPLETARE: Destinatario]", ""):
            with self.subTest(value=value):
                result, _ = pdf_filler.fill_original_pdf(raw, "Nota", "- **Destinatario:** " + value, old_fields)
                with pymupdf.open(stream=result, filetype="pdf") as out:
                    self.assertEqual(next(out[0].widgets()).field_value or "", "Beta" if value == "Beta" else "")
        turn = self.send("Prepara la nota", template=1, field_values={"Oggetto della richiesta": "Alfa"})
        self.assertTrue(turn["document"]["compiledFields"])
        saved = self.req("patch", f"/sessions/{self.session}/turns/{turn['id']}/document", json={
            "title": "Nota", "content": "Testo rivisto con il campo eliminato.", "revision": self.session_data()["revision"],
        })
        self.assertEqual(saved["turns"][-1]["document"]["compiledFields"], [])

    def test_retrieval_citations_and_partial_index_after_file_replacement(self):
        with tempfile.TemporaryDirectory() as folder:
            path = Path(folder) / "Clausola.txt"
            path.write_bytes(b"Preavviso contrattuale di 30 giorni.")
            invalid = Path(folder) / "Illeggibile.pdf"
            invalid.write_bytes(b"file non leggibile")
            copied = self.upload(path.name, path.read_bytes(), attach=False)["doc"]
            fid = self.req("post", "/matters/1/folders", json={"path": folder})["folder"]["id"]
            retrieval.ensure_matter_indexed(1)
            indexed = self.session_data()["folders"][0]
            self.assertEqual((indexed["indexStatus"], indexed["indexedFiles"], indexed["fileCount"]), ("partial", 1, 2))
            self.assertIn(invalid.name, indexed["indexError"])
            self.change(selected=[])
            turn = self.send("Cerca nelle cartelle il preavviso contrattuale")
            source = next(s for s in turn["sources"] if s.get("retrievalDocId"))
            self.assertEqual(source["copyDocId"], copied)
            base = f"/api/retrieval-docs/{source['retrievalDocId']}"
            params = {"digest": source["digest"]}
            self.assertTrue(self.client.get(base + "/version", params=params).json()["matches"])
            self.assertEqual(self.client.get(base + "/original", params=params).content, path.read_bytes())
            path.write_bytes(b"Il contratto ora impone un preavviso di 60 giorni.")
            self.assertFalse(self.client.get(base + "/version", params=params).json()["matches"])
            self.assertEqual(self.client.get(base + "/original", params=params).status_code, 409)
            invalid.unlink()
            self.req("post", f"/matters/1/folders/{fid}/sync")
            retrieval.ensure_matter_indexed(1)
            self.assertEqual(self.session_data()["folders"][0]["indexStatus"], "ready")
            self.assertEqual(self.client.get(base + "/passages", params=params).status_code, 409)
            self.req("delete", f"/matters/1/folders/{fid}")
            historical = self.session_data()["turns"][-1]["sources"][0]
            self.assertIn("30 giorni", historical["quote"])
            self.assertEqual(historical["copyDocId"], copied)

    def test_voice_live_relays_audio_tools_and_persists_transcript(self):
        class Upstream:
            async def __aenter__(self):
                self.queue = asyncio.Queue()
                self.events = []
                return self

            async def __aexit__(self, *args):
                pass

            async def recv(self):
                return '{"setupComplete":{}}'

            async def send(self, message):
                payload = json.loads(message)
                self.events.append(payload)
                if "audio" in payload.get("realtimeInput", {}):
                    await self.queue.put({"toolCall": {"functionCalls": [
                        {"id": "lookup", "name": "cerca_passaggi", "args": {"query": "preavviso"}}]}})
                if "toolResponse" in payload:
                    await self.queue.put({"serverContent": {"inputTranscription": {"text": "Quanto preavviso?"},
                        "modelTurn": {"parts": [{"inlineData": {"data": "AAAAAA==", "mimeType": "audio/pcm;rate=24000"}}]},
                        "outputTranscription": {"text": "Trenta giorni."}, "turnComplete": True}})
                if "audioStreamEnd" in payload.get("realtimeInput", {}):
                    await self.queue.put({"serverContent": {"interrupted": True}})

            def __aiter__(self):
                return self

            async def __anext__(self):
                return json.dumps(await self.queue.get())

        path = f"/api/sessions/{self.session}/voice-live"
        with self.client.websocket_connect(path) as socket:
            self.assertEqual(socket.receive_json()["event"], "error")
        upstream = Upstream()
        with patch("server.live_voice.key", return_value="test-key"), patch("server.live_voice.connect", return_value=upstream):
            with self.client.websocket_connect(path) as socket:
                self.assertEqual(socket.receive_json()["event"], "ready")
                socket.send_bytes(b"\0\0" * 640)
                self.assertEqual(socket.receive_json()["event"], "user")
                self.assertEqual(socket.receive_json()["event"], "assistant")
                self.assertEqual(socket.receive_bytes(), b"\0" * 4)
                self.assertEqual(socket.receive_json()["event"], "saved")
                self.assertEqual(socket.receive_json()["event"], "turn")
                socket.send_text("pause")
                self.assertEqual(socket.receive_json()["event"], "interrupted")
                socket.send_text("end")
        session = self.session_data()
        turn = session["turns"][-1]
        self.assertEqual((turn["mode"], turn["question"], turn["text"]), ("voice", "Quanto preavviso?", "Trenta giorni."))
        self.assertTrue(turn["sources"])
        self.assertLessEqual({r["doc"] for r in turn["sources"]}, set(session["selected"]))
        self.assertIn("cerca_passaggi", json.dumps(upstream.events[0]))

    def test_context_citations_and_missing_and_removed_search(self):
        turn = self.send("Qual è il preavviso?")
        self.assertIn("60 giorni", turn["text"])
        self.assertIn("30 giorni", turn["text"])
        cited = next(s for s in turn["sources"] if "60 giorni" in s["quote"])
        self.assertEqual(cited["page"], 1)
        self.assertTrue(cited["rects"])
        original = self.client.get(f"/api/docs/{cited['doc']}/original")
        with pymupdf.open(stream=original.content, filetype="pdf") as pdf:
            self.assertIn(cited["quote"], pdf[cited["page"] - 1].get_text())
            self.assertIn("Addendum", pdf[0].get_text())
        self.assertIn("non ha trovato", self.send("Arbitrato marittimo?")["text"])
        self.assertIn(
            self.client.post("/api/matters/1/search", json={"query": "preavviso"}).status_code,
            (404, 405),
        )
        # Grouped citations like [s1, s2] and [w1, w2] are expanded and verified cleanly
        by_id = {
            10: {"id": 10, "doc": 1, "page": 1, "label": "p. 1", "name": "Doc.pdf", "text": "Alfa uno", "rects": "[]", "visual": 0},
            11: {"id": 11, "doc": 1, "page": 2, "label": "p. 2", "name": "Doc.pdf", "text": "Beta due", "rects": "[]", "visual": 0},
        }
        grouped_answer = {
            "outcome": "documented",
            "text": "Vedi [s10, s11] e [w1, w2].",
            "citations": [{"id": 10, "quote": "Alfa uno"}, {"id": 11, "quote": "Beta due"}],
        }
        clean_text, sources, *_ = assistant.verify(grouped_answer, by_id, {1, 2})
        self.assertEqual(clean_text, "Vedi [1][2] e [Web 1][Web 2].")
        self.assertEqual(len(sources), 2)
        with self.assertRaises(ValueError):
            assistant.verify(
                {"outcome": "documented", "text": "Vedi [s10, s999].", "citations": [{"id": 10, "quote": "Alfa uno"}]},
                by_id,
            )

    def test_formats_and_source_locators(self):
        word = Document()
        word.add_paragraph("Condizione speciale concordata")
        word.add_table(1, 1).cell(0, 0).text = "Indennizzo una tantum"
        stream = io.BytesIO()
        word.save(stream)
        a = self.upload("Allegato.docx", stream.getvalue())
        parts = self.req("get", f"/docs/{a['doc']}/passages")
        self.assertEqual(
            [p["label"] for p in parts], ["Paragrafo 1", "Tabella 2 · riga 1"]
        )
        self.assertIn(a["doc"], a["session"]["selected"])
        comma = self.upload("Importi.csv", b"Voce;Importo\nAcconto;500")
        self.assertIn(comma["doc"], comma["session"]["selected"])
        cells = self.req("get", f"/docs/{comma['doc']}/passages")
        self.assertTrue(any(p["label"] == "B2" and p["quote"] == "500" for p in cells))

        book = Workbook()
        sheet = book.active
        sheet.title = "Prezzi"
        sheet.append(["Articolo", "Prezzo EUR"])
        sheet.append(["Kit Orione", 1250])
        xls_stream = io.BytesIO()
        book.save(xls_stream)
        xls = self.upload("Listino.xlsx", xls_stream.getvalue())
        xls_cells = self.req("get", f"/docs/{xls['doc']}/passages")
        self.assertTrue(
            any(p["label"] == "Prezzi!B2" and p["quote"] == "1250" for p in xls_cells)
        )

        t = self.upload("Nota.txt", b"Prima riga\nGaranzia documentata.")
        self.assertEqual(
            self.req("get", f"/docs/{t['doc']}/passages")[1]["label"], "Riga 2"
        )
        for extension, kind in [("png", "PNG"), ("jpg", "JPEG")]:
            buffer = io.BytesIO()
            Image.new("RGB", (20, 20), "white").save(buffer, kind)
            im = self.upload("Scansione." + extension, buffer.getvalue())
            self.assertTrue(self.req("get", f"/docs/{im['doc']}/passages")[0]["visual"])
        with pymupdf.open() as pdf:
            pdf.new_page()
            scan = self.upload("Scansione.pdf", pdf.tobytes())
        self.assertTrue(self.req("get", f"/docs/{scan['doc']}/passages")[0]["visual"])

    def test_isolation_versions_idempotence_and_restart(self):
        self.change(model="gemini-4-neon", level="medium", selected=[2])
        st = self.req("get", "/studio")
        self.assertNotIn("agentBlueprint", st)
        self.assertEqual(st["tools"], {"retrieval": "Retrieval", "web": "Ricerca web"})
        config = st["settings"]
        self.assertEqual(config["level"], "low")
        self.assertNotIn("semantic", config)
        config["prompt"] = "Usa un elenco numerato."
        config["tools"] = ["web"]
        saved_cfg = self.req("put", "/config", json=config)
        self.assertEqual(saved_cfg["tools"], ["web"])
        t = next(x for x in st["templates"] if x["id"] == 1)
        t["fields"] = "Cliente\nNumero pratica"
        self.req("put", "/templates/1", json=t)
        question = self.draft("Prepara una nota", template=1)
        self.req("post", f"/sessions/{self.session}/send", json=question)
        result = self.req("post", f"/sessions/{self.session}/send", json=question)
        self.assertEqual(len(result["turns"]), 1)
        turn = result["turns"][-1]
        self.assertEqual(turn["configVersion"], 2)
        self.assertEqual(turn["template"]["version"], 2)
        self.assertIn("Numero pratica", turn["text"])
        from server.demo import initialize

        initialize()
        self.assertEqual(self.session_data()["selected"], [2])
        self.assertEqual(self.session_data()["model"], "gemini-4-neon")
        other = self.req("post", "/matters", json={"name": "Separata"})
        self.assertEqual(self.req("get", f"/sessions/{other['session']}")["docs"], [])
        resp = self.client.put(
            f"/api/sessions/{other['session']}",
            json={
                "selected": [1],
                "revision": 0,
                "model": "gemini-4-neon",
                "level": "low",
            },
        )
        self.assertEqual(resp.status_code, 422)
        self.assertEqual(self.client.put("/api/config", json=config).status_code, 409)

        # Legacy config migration drops old tool names and semantic flag
        migrated = normalize_config({"version": 4, "tools": ["search", "read", "analytics"], "semantic": True})
        self.assertEqual(migrated["tools"], ["retrieval", "web"])
        self.assertNotIn("semantic", migrated)

    def test_context_payload_attachment_removal_and_limit(self):
        from server.app import Draft

        def build():
            with db() as con:
                return assistant.prepare(con, self.session, Draft(question="Verifica"))[
                    "body"
                ]

        def media_count(body):
            return sum("inlineData" in p for c in body["contents"] for p in c["parts"])

        first = build()
        self.assertEqual(media_count(first), 2)
        self.send("Preavviso?")
        self.change(selected=[])
        second = build()
        self.assertEqual(media_count(second), 0)
        self.assertIn("60 giorni", second["contents"][1]["parts"][0]["text"])
        self.assertNotIn("ORIONE   /", second["contents"][-1]["parts"][-1]["text"])
        with patch.object(
            gemini,
            "count",
            return_value={"used": 101, "limit": 100, "estimated": False},
        ):
            r = self.client.post(
                f"/api/sessions/{self.session}/send",
                json=self.draft("Controllo limite"),
            )
        self.assertEqual(r.status_code, 413)
        self.assertEqual(len(self.session_data()["turns"]), 1)

    def test_context_estimate_stays_local_and_generation_reuses_prefix(self):
        from server.app import Draft

        with (
            patch.dict(os.environ, {"GEMINI_API_KEY": "fixture"}),
            patch.object(gemini, "request") as remote,
            patch.object(gemini, "media") as media,
        ):
            estimate = self.req(
                "post", f"/sessions/{self.session}/context",
                json={"question": "Qual è il preavviso"},
            )
            self.assertTrue(estimate["estimated"])
            self.assertGreater(estimate["used"], 0)
            remote.assert_not_called()
            media.assert_not_called()

        with db() as con:
            first = assistant.prepare(con, self.session, Draft(question="Preavviso?"))["body"]
            second = assistant.prepare(
                con, self.session, Draft(question="Confronta gli importi")
            )["body"]
        self.assertEqual(first["systemInstruction"], second["systemInstruction"])
        self.assertEqual(first["contents"][:-1], second["contents"][:-1])
        self.assertNotEqual(first["contents"][-1], second["contents"][-1])

    def test_autonomous_web_search_and_graceful_fallback(self):
        self.assertFalse(self.req("get", "/studio")["webSearch"]["configured"])
        saved_key = self.req("put", "/config/web-search-key", json={"apiKey": "test-tavily-key"})
        self.assertTrue(saved_key["webSearch"]["configured"])
        self.assertNotIn("test-tavily-key", json.dumps(saved_key))

        def transport(url, headers, json, timeout):
            self.assertEqual(url, "https://api.tavily.com/search")
            self.assertEqual(headers["Authorization"], "Bearer test-tavily-key")
            sources = [
                {"url": "https://example.org/norma", "title": "Norma pubblica", "content": "Estratto norma"},
                {"url": "https://example.org/norma", "content": "Duplicata"},
                {"url": "javascript:example", "content": "URL inadatto"},
            ]
            return httpx.Response(200, json={"results": sources}, request=httpx.Request("POST", url))

        orchestrator.interpret.cache_clear()
        plan_payload = {
            "use_web": True,
            "web_queries": ["normativa resi b2b", "normativa resi b2b", "codice civile consegna"],
            "web_reason": "Verifica normativa esterna",
            "use_retrieval": False,
        }
        with (
            patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else "test-tavily-key"),
            patch("server.orchestrator.interpret", return_value=plan_payload),
            patch("server.web_search.httpx.post", side_effect=transport) as search_call,
        ):
            self.req("post", f"/sessions/{self.session}/context", json={"question": "Normativa esterna"})
            search_call.assert_not_called()
            turn = self.send("Quali norme pubbliche regolano la consegna?")
            self.assertEqual(search_call.call_count, 2)

        self.assertEqual(len(turn["webSources"]), 1)
        self.assertEqual(turn["webSources"][0]["url"], "https://example.org/norma")
        self.assertEqual(turn["webQueries"], ["normativa resi b2b", "codice civile consegna"])
        self.assertEqual(turn["plan"][0]["strategy"], "web_search")
        self.assertEqual(self.session_data()["turns"][0]["webSources"], turn["webSources"])

        answer = {"outcome": "documented", "text": "Fonte esterna [w1].", "citations": []}
        self.assertEqual(assistant.verify(answer, {}, {1})[0], "Fonte esterna [Web 1].")
        with self.assertRaises(ValueError):
            assistant.verify(answer, {})

        # Graceful degradation when Tavily rejects search
        with (
            patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else "test-tavily-key"),
            patch("server.orchestrator.interpret", return_value=plan_payload),
            patch("server.web_search.httpx.post", side_effect=httpx.ConnectError("offline")),
        ):
            failed_turn = self.send("Altra domanda web")
        self.assertEqual(failed_turn["webSources"], [])
        self.assertTrue(any("non riuscita" in t for t in failed_turn["trace"]))

        # Disabling 'web' in Config prevents web search even with Tavily key present
        cfg = self.req("get", "/studio")["settings"]
        cfg["tools"] = ["retrieval"]
        self.req("put", "/config", json=cfg)
        with (
            patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else "test-tavily-key"),
            patch("server.orchestrator.interpret", return_value=plan_payload) as interp,
            patch("server.web_search.httpx.post") as search_call,
        ):
            off_turn = self.send("Domanda con web disattivato")
            interp.assert_not_called()
            search_call.assert_not_called()
        self.assertNotIn("webSources", off_turn)

    def test_web_search_falls_back_to_google_when_tavily_fails(self):
        def transport(url, headers=None, json=None, timeout=None):
            if "tavily" in url:
                return httpx.Response(429, json={}, request=httpx.Request("POST", url))
            self.assertIn("generativelanguage.googleapis.com", url)
            self.assertEqual(headers["x-goog-api-key"], "gem-key")
            return httpx.Response(
                200,
                request=httpx.Request("POST", url),
                json={
                    "candidates": [
                        {
                            "content": {"parts": [{"text": "Sintesi aggiornata."}]},
                            "groundingMetadata": {
                                "groundingChunks": [
                                    {"web": {"uri": "https://example.org/fonte", "title": "Esempio"}}
                                ],
                                "webSearchQueries": ["norma consegna"],
                            },
                        }
                    ]
                },
            )

        with (
            patch(
                "server.web_search.key",
                side_effect=lambda p="gemini": "gem-key" if p == "gemini" else "tvly-test",
            ),
            patch("server.web_search.httpx.post", side_effect=transport),
        ):
            sources, logs, errors = web_search.search_many(["norma consegna"])

        self.assertEqual([s["url"] for s in sources], ["https://example.org/fonte"])
        self.assertEqual(errors, [])
        self.assertTrue(
            any(e.get("provider") == "tavily" and e.get("error") for e in logs),
            logs,
        )
        self.assertTrue(any(e.get("provider") == "gemini" for e in logs), logs)

        # Senza chiave Gemini l'errore Tavily resta visibile all'utente.
        with (
            patch(
                "server.web_search.key",
                side_effect=lambda p="gemini": "" if p == "gemini" else "tvly-test",
            ),
            patch("server.web_search.httpx.post", side_effect=transport),
        ):
            no_fallback, _, tav_errors = web_search.search_many(["norma consegna"])
        self.assertEqual(no_fallback, [])
        self.assertTrue(tav_errors)

    def test_execute_plan_reports_tool_phases(self):
        steps: list[str] = []
        plan = {
            "model": "gemini-4-hydrogen",
            "query": "normativa consegna",
            "use_web": True,
            "web_queries": ["normativa consegna"],
            "web_reason": "Verifica esterna",
            "use_retrieval": True,
            "retrieval_reason": "Cartelle collegate",
            "local_routing": False,
        }
        with (
            db() as con,
            patch.object(web_search, "search_many", return_value=([], [], [])),
            patch.object(
                retrieval,
                "run_agentic_retrieval",
                return_value={
                    "passages": [],
                    "catalog": None,
                    "visual_media": [],
                    "plan_steps": [],
                    "trace": [],
                },
            ),
        ):
            orchestrator.execute_plan(con, 1, plan, [], progress=steps.append)
        self.assertEqual(steps, ["searching", "retrieving"])

        # In anteprima (stima del contesto) nessuno strumento viene eseguito
        steps.clear()
        with db() as con:
            orchestrator.execute_plan(con, 1, plan, [], preview=True, progress=steps.append)
        self.assertEqual(steps, [])

    def test_browse_filter_and_truncation(self):
        with tempfile.TemporaryDirectory() as raw:
            root = Path(raw)
            for i in range(130):
                (root / f"Cartella_{i:03d}").mkdir()
            (root / "Verbale_2025.txt").write_text("Sopralluogo", encoding="utf-8")
            (root / "Contratto_2025.pdf").write_bytes(b"%PDF-1.4\n")

            full = self.req("get", "/fs/browse", params={"path": str(root)})
            self.assertEqual(len(full["entries"]), 120)
            self.assertEqual(full["entriesCount"], 130)
            self.assertTrue(full["entriesTruncated"])
            self.assertFalse(full["filesTruncated"])
            self.assertEqual(full["totalFilesCount"], 2)

            # Il filtro lavora sul server: raggiunge anche le voci oltre il limite
            filtered = self.req(
                "get", "/fs/browse", params={"path": str(root), "q": "Cartella_129"}
            )
            self.assertEqual([e["name"] for e in filtered["entries"]], ["Cartella_129"])
            self.assertFalse(filtered["entriesTruncated"])
            self.assertEqual(filtered["query"], "Cartella_129")
            # I conteggi della cartella restano quelli reali, non quelli filtrati
            self.assertEqual(filtered["totalFilesCount"], 2)
            self.assertEqual(filtered["supportedFilesCount"], 2)

            by_file = self.req("get", "/fs/browse", params={"path": str(root), "q": "verbale"})
            self.assertEqual([f["name"] for f in by_file["files"]], ["Verbale_2025.txt"])
            self.assertEqual(by_file["entries"], [])

    def test_agentic_retrieval_indexing_microtools_and_citations(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            # 1. Multi-page PDF with embedded TOC/bookmarks
            doc = pymupdf.open()
            for i, body in enumerate(
                [
                    "Capitolo 1\nIntroduzione ai sistemi distribuiti.",
                    "Capitolo 2\nIl protocollo two-phase commit coordina le transazioni atomiche.",
                ],
                1,
            ):
                pg = doc.new_page()
                pg.insert_text((40, 60), body)
            doc.set_toc([[1, "Capitolo 1 · Introduzione", 1], [1, "Capitolo 2 · Transazioni distribuite", 2]])
            (root / "Manuale_Sistemi.pdf").write_bytes(doc.tobytes())
            doc.close()

            # 2. Plain text file
            (root / "Appunti_Corso.txt").write_text(
                "Nota tecnica: il consensus quorum richiede la maggioranza dei nodi.", encoding="utf-8"
            )

            # 3. Scanned visual PDF (no text layer)
            img = Image.new("RGB", (200, 100), "white")
            buf = io.BytesIO()
            img.save(buf, format="PNG")
            scan = pymupdf.open()
            sp = scan.new_page(width=200, height=100)
            sp.insert_image(pymupdf.Rect(0, 0, 200, 100), stream=buf.getvalue())
            (root / "Scansione_Libreria.pdf").write_bytes(scan.tobytes())
            scan.close()

            created = self.req("post", "/matters/1/folders", json={"path": raw_dir, "label": "Biblioteca"})
            fid = created["folder"]["id"]
            stats = retrieval.index_folder(fid)
            self.assertEqual(stats["status"], "ready")
            self.assertEqual(stats["indexedFiles"], 3)
            self.assertGreaterEqual(stats["indexedPages"], 4)

            # Ensure Context docs (session.docs) are NOT polluted by Retrieval indexing
            sess_before = self.session_data()
            self.assertFalse(any(d["name"] == "Manuale_Sistemi.pdf" for d in sess_before["docs"]))

            # Direct verification of the 4 progressive micro-tools
            with db() as con:
                lib = retrieval.tool_browse_library(con, 1)
                self.assertEqual(lib["total_docs"], 3)
                pdf_meta = next(d for d in lib["docs"] if d["name"] == "Manuale_Sistemi.pdf")
                rid = pdf_meta["doc_id"]

                outline = retrieval.tool_get_outline(con, 1, rid)
                self.assertEqual(len(outline["outline"]), 2)
                self.assertIn("Transazioni", outline["outline"][1]["title"])

                hits = retrieval.tool_search_text(con, 1, "two-phase commit")
                self.assertTrue(hits["hits"])
                self.assertEqual(hits["hits"][0]["doc_id"], rid)
                self.assertEqual(hits["hits"][0]["page"], 2)

                obs, chunks, media = retrieval.tool_read_pages(con, 1, rid, 2, 2)
                self.assertEqual(obs["range"], "2-2")
                self.assertEqual(len(chunks), 1)
                self.assertEqual(chunks[0]["retrieval_doc_id"], rid)
                self.assertEqual(media, [])
                target_chunk_id = chunks[0]["id"]

                # Scanned visual PDF triggers raster image rendering on read_pages
                scan_meta = next(d for d in lib["docs"] if d["name"] == "Scansione_Libreria.pdf")
                _, scan_chunks, scan_media = retrieval.tool_read_pages(con, 1, scan_meta["doc_id"], 1, 1)
                self.assertEqual(scan_chunks[0]["visual"], 1)
                self.assertEqual(len(scan_media), 1)

            # Full online agentic loop + verified citation + readable original from disk
            orchestrator.interpret.cache_clear()
            plan_payload = {
                "use_web": False,
                "web_queries": [],
                "use_retrieval": True,
                "retrieval_reason": "Ricerca nella libreria collegata",
            }
            scout_steps = iter(
                [
                    {
                        "done": False,
                        "calls": [
                            {"tool": "search_text", "query": "two-phase commit", "reason": "Cerca nel testo"},
                            {"tool": "get_outline", "doc_id": rid, "reason": "Controlla indice"},
                        ],
                    },
                    {
                        "done": True,
                        "calls": [
                            {"tool": "read_pages", "doc_id": rid, "start_page": 2, "end_page": 2, "reason": "Leggi pagina 2"},
                        ],
                    },
                ]
            )
            answer_payload = {
                "outcome": "documented",
                "text": f"Il protocollo two-phase commit coordina le transazioni [s{target_chunk_id}].",
                "citations": [{"id": target_chunk_id, "quote": "two-phase commit coordina le transazioni"}],
            }

            def fake_generate(model, level, body, schema):
                if "calls" in schema.get("properties", {}):
                    return next(scout_steps)
                return answer_payload

            with (
                patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else ""),
                patch("server.retrieval.key", return_value="gem-key"),
                patch("server.assistant.key", return_value="gem-key"),
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 400, "limit": 100000, "estimated": False}),
                patch.object(gemini, "generate", side_effect=fake_generate),
            ):
                turn = self.send("Cosa dice il manuale sul two-phase commit?")

            self.assertEqual(turn["sources"][0]["retrievalDocId"], rid)
            self.assertEqual(turn["sources"][0]["doc"], -rid)
            self.assertIn("[1]", turn["text"])
            self.assertTrue(any(p["strategy"] == "read_pages" for p in turn["plan"]))

            sess_after = self.session_data()
            self.assertTrue(any(d["retrievalDocId"] == rid for d in sess_after["retrievalDocs"]))
            orig = self.client.get(f"/api/retrieval-docs/{rid}/original")
            self.assertEqual(orig.status_code, 200)
            self.assertEqual(orig.headers["content-type"], "application/pdf")

            # Removing folder cleans up retrieval_docs, retrieval_pages, and retrieval_fts
            self.req("delete", f"/matters/1/folders/{fid}")
            with db() as con:
                self.assertEqual(con.execute("SELECT COUNT(*) FROM retrieval_docs WHERE folder_id=?", (fid,)).fetchone()[0], 0)
                self.assertEqual(con.execute("SELECT COUNT(*) FROM retrieval_fts").fetchone()[0], 0)

    def wait_for_folder(self, ready, timeout=15.0):
        """Attende il lavoro in background dell'indicizzatore."""
        folder = None
        deadline = time.monotonic() + timeout
        while time.monotonic() < deadline:
            folder = self.session_data()["folders"][0]
            if ready(folder):
                return folder
            time.sleep(0.05)
        self.fail(f"Cartella mai arrivata allo stato atteso: {folder}")

    def test_index_reuses_unchanged_files_and_notices_the_ones_that_changed(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            (root / "Contratto.txt").write_text("Preavviso di trenta giorni.", encoding="utf-8")
            (root / "Allegato.txt").write_text("Allegato tecnico alla fornitura.", encoding="utf-8")
            fid = self.req("post", "/matters/1/folders", json={"path": raw_dir})["folder"]["id"]
            retrieval.ensure_matter_indexed(1)
            self.wait_for_folder(lambda f: f["indexStatus"] == "ready")

            reads = []
            original = retrieval.read_index_file
            with patch.object(retrieval, "read_index_file", lambda p: reads.append(Path(p).name) or original(p)):
                # Niente è cambiato: nessun file va riletto dal disco per calcolarne l'impronta.
                self.assertEqual(retrieval.index_folder(fid)["status"], "ready")
                self.assertEqual(reads, [])

                # Un file nuovo entra nell'indice al riavvio dell'app, senza sincronizzazioni a mano.
                (root / "Penale.txt").write_text("Penale per ritardo: cinquemila euro.", encoding="utf-8")
                retrieval.schedule_pending_folders()
                self.wait_for_folder(lambda f: f["indexedFiles"] == 3)
                self.assertEqual(reads, ["Penale.txt"])

                # Un file modificato viene riletto e reindicizzato; gli altri no.
                reads.clear()
                (root / "Contratto.txt").write_text(
                    "Il preavviso passa a sessanta giorni dalla comunicazione.", encoding="utf-8"
                )
                retrieval.index_folder(fid)
                self.assertEqual(reads, ["Contratto.txt"])
                with db() as con:
                    hits = retrieval.tool_search_text(con, 1, "sessanta giorni")
                self.assertEqual([h["name"] for h in hits["hits"]], ["Contratto.txt"])

                # Una domanda riverifica la cartella controllata troppo tempo prima.
                reads.clear()
                (root / "Foro.txt").write_text("Foro competente: Milano.", encoding="utf-8")
                retrieval.ensure_matter_indexed(1)
                self.assertEqual(reads, [])
                with db() as con:
                    con.execute(
                        "UPDATE matter_folders SET last_sync='2024-01-01T00:00:00+00:00' WHERE id=?", (fid,)
                    )
                retrieval.ensure_matter_indexed(1)
                self.wait_for_folder(lambda f: f["indexedFiles"] == 4)
                self.assertEqual(reads, ["Foro.txt"])

                # La sincronizzazione chiesta a mano rilegge tutto, data e dimensione a parte.
                reads.clear()
                self.req("post", f"/matters/1/folders/{fid}/sync")
                self.wait_for_folder(lambda f: f["indexStatus"] == "ready" and f["indexedFiles"] == 4)
                self.assertEqual(sorted(reads), ["Allegato.txt", "Contratto.txt", "Foro.txt", "Penale.txt"])
            retrieval.stop_all_indexing()

    def test_unreadable_subfolder_keeps_the_files_already_indexed(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            (root / "Citazione.txt").write_text("Atto di citazione in appello.", encoding="utf-8")
            sub = root / "Riservata"
            sub.mkdir()
            (sub / "Perizia.txt").write_text("Perizia riservata di parte.", encoding="utf-8")
            fid = self.req("post", "/matters/1/folders", json={"path": raw_dir})["folder"]["id"]
            retrieval.ensure_matter_indexed(1)
            self.wait_for_folder(lambda f: f["indexedFiles"] == 2)

            real_walk = os.walk

            def blind_walk(top, onerror=None, **kwargs):
                """La sottocartella diventa illeggibile: os.walk lo segnala e tira avanti."""
                for dirpath, _dirnames, filenames in real_walk(top, **kwargs):
                    if onerror:
                        onerror(PermissionError(13, "Accesso negato", str(sub)))
                    yield dirpath, [], filenames
                    return

            with patch("server.retrieval.os.walk", blind_walk):
                retrieval.index_folder(fid)

            folder = self.session_data()["folders"][0]
            self.assertEqual(folder["indexStatus"], "partial")
            self.assertIn("non si è potuta leggere", folder["indexError"])
            # Il file non più visto resta consultabile invece di essere cancellato dall'indice.
            self.assertEqual(folder["indexedFiles"], 2)
            with db() as con:
                kept = retrieval.tool_search_text(con, 1, "perizia riservata")
            self.assertEqual([h["name"] for h in kept["hits"]], ["Perizia.txt"])
            retrieval.stop_all_indexing()

    def test_unexpected_indexing_failure_is_reported_instead_of_hanging(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            (Path(raw_dir) / "Nota.txt").write_text("Nota di studio.", encoding="utf-8")
            fid = self.req("post", "/matters/1/folders", json={"path": raw_dir})["folder"]["id"]
            retrieval.ensure_matter_indexed(1)
            self.wait_for_folder(lambda f: f["indexStatus"] == "ready")
            failure = sqlite3.OperationalError("database is locked")
            with patch.object(retrieval, "_scan_folder_files", side_effect=failure):
                retrieval.schedule_folder_index(fid)
                folder = self.wait_for_folder(lambda f: f["indexStatus"] == "error")
            # La cartella non resta in lavorazione e il motivo è leggibile nell'interfaccia.
            self.assertIn("database is locked", folder["indexError"])
            self.assertIsNone(folder["indexProgress"])
            # Al riavvio ci si riprova da soli: l'errore può essere passeggero.
            retrieval.schedule_pending_folders()
            self.wait_for_folder(lambda f: f["indexStatus"] == "ready" and not f["indexError"])
            retrieval.stop_all_indexing()

    def test_voice_transcription_does_not_create_turn_or_send_history(self):
        path = f"/api/sessions/{self.session}/transcribe"
        upload = {"audio": ("clip", b"audio prova", "audio/webm;codecs=opus")}
        self.assertEqual(self.client.post(path, files=upload).status_code, 409)

        def transport(method, suffix, payload):
            self.assertTrue(suffix.endswith(":generateContent"))
            self.assertEqual(payload["contents"], [{
                "role": "user",
                "parts": [{"inlineData": {
                    "mimeType": "audio/webm",
                    "data": base64.b64encode(b"audio prova").decode(),
                }}],
            }])
            return {"candidates": [{"content": {"parts": [{"text": '{"text":"Verifica la clausola."}'}]}}]}

        with patch.dict(os.environ, {"GEMINI_API_KEY": "fixture"}), patch.object(
            gemini, "request", side_effect=transport
        ):
            response = self.client.post(path, files=upload)
        self.assertEqual(response.status_code, 200)
        self.assertEqual(response.json(), {"text": "Verifica la clausola."})
        self.assertEqual(self.session_data()["turns"], [])

    def test_greeting_title_is_replaced_by_the_next_substantive_message(self):
        with db() as con:
            con.execute("UPDATE sessions SET title='# Ciao!' WHERE id=?", (self.session,))
        self.assertEqual(self.session_data()["title"], "Nuova conversazione")
        self.send("Ciao!")
        self.assertEqual(self.session_data()["title"], "Nuova conversazione")
        self.send("## Verifica del preavviso")
        self.assertEqual(self.session_data()["title"], "Verifica del preavviso")
        self.assertEqual(len(self.session_data()["turns"]), 2)

    def test_manual_title_is_saved_and_never_overwritten_by_a_message(self):
        path = f"/sessions/{self.session}/title"
        revision = self.session_data()["revision"]
        renamed = self.req("patch", path, json={"name": " Nuova conversazione ", "revision": revision})
        self.assertEqual(renamed["title"], "Nuova conversazione")
        self.assertEqual(renamed["revision"], revision + 1)
        stale = self.client.patch("/api" + path, json={"name": "Altro", "revision": revision})
        self.assertEqual(stale.status_code, 409)
        self.send("Verifica il preavviso")
        self.assertEqual(self.session_data()["title"], "Nuova conversazione")
        sidebar_title = next(item["title"] for item in self.req("get", "/studio")["sessions"] if item["id"] == self.session)
        self.assertEqual(sidebar_title, "Nuova conversazione")

    def test_manual_document_edit_survives_reopen_and_exports_the_updated_text(self):
        turn = self.send("Qual è il preavviso?", template=1)
        self.assertIn("30 giorni", turn["document"]["content"])
        initial = self.session_data()
        path = f"/sessions/{self.session}/turns/{turn['id']}/document"
        form = {
            "title": "Nota interna",
            "content": "# Nota interna\n\nTesto rivisto. **Importante** e *urgente*, ~~superato~~. [DA COMPLETARE: Data]",
            "revision": initial["revision"],
        }
        self.req("patch", path, json=form)
        self.assertEqual(self.client.patch("/api" + path, json=form).status_code, 409)
        saved = self.session_data()["turns"][0]
        self.assertEqual(saved["sources"], initial["turns"][0]["sources"])
        self.assertEqual(saved["document"]["content"], form["content"])
        self.assertEqual(saved["document"]["missingFields"], ["Data"])
        self.assertTrue(saved["document"]["editedAt"])
        export = self.client.post("/api/export/docx", json={
            "title": saved["document"]["title"], "content": saved["document"]["content"],
        })
        self.assertEqual(export.status_code, 200)
        paragraphs = Document(io.BytesIO(export.content)).paragraphs
        self.assertIn("Testo rivisto.", "\n".join(p.text for p in paragraphs))
        runs = {run.text: run for paragraph in paragraphs for run in paragraph.runs}
        self.assertTrue(runs["Importante"].bold)
        self.assertTrue(runs["urgente"].italic)
        self.assertTrue(runs["superato"].font.strike)

    def test_draft_context_uses_current_editor_text_within_its_conversation(self):
        turn = self.send("Qual è il preavviso?", template=1)
        content = "# Nota in corso\n\nTesto rivisto nell’editor."
        request = self.draft("Abbrevia la nota.", template=1, draft_context={
            "turn_id": turn["id"], "title": "Nota in corso", "content": content,
        })
        with db() as con:
            work = assistant.prepare(con, self.session, Send(**request))
        included = json.loads(work["body"]["contents"][-1]["parts"][0]["text"].split("\n", 1)[1])
        self.assertEqual(included["content"], content)
        self.assertIn("Bozza di lavoro inclusa nel contesto", work["trace"])
        other = self.req("post", "/matters/1/sessions", json={"name": "Altra conversazione"})["id"]
        revision = self.req("get", f"/sessions/{other}")["revision"]
        response = self.client.post(f"/api/sessions/{other}/send", json={**request, "revision": revision})
        self.assertEqual(response.status_code, 404)
        local_result = self.req("post", f"/sessions/{self.session}/send", json=request)["turns"][-1]
        self.assertNotIn("document", local_result)
        self.assertEqual(self.session_data()["turns"][0]["document"], turn["document"])

    def test_stream_retries_unverified_output_and_preserves_cache_metadata(self):
        attempts = []
        final_text = 'Bozza "verificata"\ncon un simbolo ⚖ e un carattere 𐍈.'

        def transport(request):
            self.assertTrue(request.url.path.endswith(":streamGenerateContent"))
            self.assertEqual(request.url.params["alt"], "sse")
            body = json.loads(request.content)
            schema = body["generationConfig"]["responseJsonSchema"]
            self.assertEqual(schema["propertyOrdering"][0], "text")
            attempts.append(body)
            data = {
                "text": "Prima bozza [s999]." if len(attempts) == 1 else final_text,
                "outcome": "conversation",
                "citations": [],
            }
            raw = json.dumps(data, ensure_ascii=True)
            packets = [
                {"candidates": [{"content": {"parts": [{"text": "Pensiero", "thought": True}]}}]},
                *(
                    {"candidates": [{"content": {"parts": [{"text": raw[i:i + 3]}]}}]}
                    for i in range(0, len(raw), 3)
                ),
                {
                    "candidates": [{"finishReason": "STOP"}],
                    "usageMetadata": {"promptTokenCount": 4120, "cachedContentTokenCount": 4096},
                },
            ]
            body = "".join("data: " + json.dumps(packet) + "\r\n\r\n" for packet in packets)
            return httpx.Response(200, text=body, headers={"content-type": "text/event-stream"})

        path = f"/api/sessions/{self.session}/send-stream"
        draft = self.draft("Verifica streaming")
        make_client = httpx.AsyncClient
        meter = {"used": 350, "limit": 1048576, "estimated": False}
        with (
            patch.dict(os.environ, {"GEMINI_API_KEY": "fixture"}),
            patch("server.orchestrator.interpret", return_value={"use_web": False, "web_queries": [], "use_retrieval": False}),
            patch.object(gemini, "count", return_value=meter),
            patch.object(gemini.httpx, "AsyncClient", side_effect=lambda **kwargs: make_client(
                transport=httpx.MockTransport(transport), **kwargs,
            )),
        ):
            response = self.client.post(path, json=draft)
            repeated = self.client.post(path, json=draft)
        self.assertEqual(response.status_code, 200)
        self.assertIn("application/x-ndjson", response.headers["content-type"])
        events = [json.loads(line) for line in response.iter_lines()]
        phases = [event["value"] for event in events if event["event"] == "phase"]
        self.assertEqual(phases[:2], ["preparing", "planning"])
        self.assertLess(phases.index("planning"), phases.index("generating"))
        first_retry = next(i for i, event in enumerate(events) if event["value"] == "retrying")
        self.assertIn("Prima bozza", "".join(e["value"] for e in events[:first_retry] if e["event"] == "delta"))
        self.assertEqual(
            "".join(e["value"] for e in events[first_retry:] if e["event"] == "delta"),
            final_text,
        )
        self.assertEqual(events[-1]["event"], "done")
        turn = events[-1]["value"]["turns"][0]
        self.assertEqual(turn["text"], final_text)
        self.assertEqual(turn["meter"]["used"], 4120)
        self.assertEqual(turn["meter"]["cached"], 4096)
        self.assertEqual(len(attempts), 2)
        self.assertEqual(attempts[0]["contents"][:-1], attempts[1]["contents"][:-1])
        self.assertEqual(json.loads(repeated.text.splitlines()[-1]), events[-1])

    def test_stream_discards_an_incomplete_generation(self):
        async def incomplete(*args):
            yield {
                "candidates": [{
                    "content": {"parts": [{"text": '{"text":"Bozza non conclusa'}]},
                    "finishReason": "MAX_TOKENS",
                }]
            }

        draft = self.draft("Risposta interrotta")
        before = self.session_data()
        with (
            patch.dict(os.environ, {"GEMINI_API_KEY": "fixture"}),
            patch("server.orchestrator.interpret", return_value={"use_web": False, "web_queries": [], "use_retrieval": False}),
            patch.object(gemini, "count", return_value={"used": 100, "limit": 1000, "estimated": False}),
            patch.object(gemini, "stream_responses", incomplete),
        ):
            response = self.client.post(f"/api/sessions/{self.session}/send-stream", json=draft)
        events = [json.loads(line) for line in response.iter_lines()]
        self.assertEqual(events[-1]["event"], "error")
        self.assertTrue(any(event["event"] == "delta" for event in events))
        self.assertEqual(self.session_data(), before)

    def test_live_adapter_contract_with_simulated_transport(self):
        orchestrator.interpret.cache_clear()
        gemini.input_limit.cache_clear()
        calls = []

        def transport(method, path, payload=None):
            calls.append((path, payload))
            if method == "GET":
                return {"inputTokenLimit": 1048576}
            if path.endswith(":countTokens"):
                self.assertIn("systemInstruction", payload["generateContentRequest"])
                return {"totalTokens": 350}
            schema = payload["generationConfig"]["responseJsonSchema"]
            if "use_web" in schema["properties"]:
                data = {
                    "use_web": False,
                    "web_queries": [],
                    "use_retrieval": False,
                }
            else:
                self.assertEqual(
                    payload["generationConfig"]["thinkingConfig"]["thinkingLevel"],
                    "LOW",
                )
                catalog_text = payload["contents"][0]["parts"][-1]["text"]
                catalog = json.loads(catalog_text.split(":\n", 1)[1])
                clause = next(c for c in catalog if "60 giorni" in c["testo"])
                data = {
                    "text": "Il termine è di 60 giorni [s" + str(clause["id"]) + "].",
                    "citations": [{"id": clause["id"], "quote": clause["testo"]}],
                }
            return {
                "candidates": [{"content": {"parts": [{"text": json.dumps(data)}]}}]
            }

        with (
            patch.dict(os.environ, {"GEMINI_API_KEY": "fixture"}),
            patch.object(gemini, "request", side_effect=transport),
        ):
            turn = self.send("Verifica il preavviso.")
        self.assertEqual(turn["mode"], "gemini")
        self.assertEqual(turn["sources"][0]["name"], "Addendum.pdf")
        self.assertEqual(turn["sources"][0]["page"], 1)
        self.assertEqual(turn["meter"]["used"], 350)
        self.assertFalse(any(":batchEmbedContents" in path for path, _ in calls))

    def test_invalid_citation_and_failed_upload(self):
        with self.assertRaises(ValueError):
            assistant.verify(
                {"text": "Fatto [s1]", "citations": [{"id": 999, "quote": "assente"}]},
                {},
            )
        before = self.session_data()
        r = self.client.post(
            f"/api/sessions/{self.session}/upload",
            files={"file": ("file.pdf", b"corrotto")},
        )
        self.assertEqual(r.status_code, 422)
        self.assertEqual(before, self.session_data())

    def test_api_key_in_app_save_mask_and_clear(self):
        st0 = self.req("get", "/studio")
        self.assertFalse(st0["online"])
        self.assertEqual(st0["apiKey"]["source"], "none")
        saved = self.req("put", "/config/api-key", json={"apiKey": "AIzaSyTest12345678"})
        self.assertTrue(saved["online"])
        self.assertEqual(saved["apiKey"]["source"], "app")
        self.assertEqual(saved["apiKey"]["masked"], "AIza••••5678")
        st1 = self.req("get", "/studio")
        self.assertTrue(st1["online"])
        self.assertNotIn("AIzaSyTest12345678", json.dumps(st1))
        cleared = self.req("put", "/config/api-key", json={"apiKey": ""})
        self.assertFalse(cleared["online"])
        self.assertEqual(cleared["apiKey"]["source"], "none")

    def test_delete_session_and_delete_matter(self):
        other = self.req("post", "/matters", json={"name": "Da eliminare"})
        m_id = other["id"]
        s1 = other["session"]
        s2 = self.req("post", f"/matters/{m_id}/sessions", json={"name": "Seconda chat"})["id"]
        del_s2 = self.req("delete", f"/sessions/{s2}")
        self.assertEqual(del_s2["nextSession"], s1)
        s1_turn = self.req(
            "post",
            f"/sessions/{s1}/send",
            json={
                "question": "Ciao",
                "revision": self.req("get", f"/sessions/{s1}")["revision"],
                "nonce": uuid4().hex,
            },
        )
        self.assertEqual(len(s1_turn["turns"]), 1)
        # Deleting the last session of a matter creates a clean fallback session
        del_s1 = self.req("delete", f"/sessions/{s1}")
        self.assertNotEqual(del_s1["nextSession"], s1)
        fallback = self.req("get", f"/sessions/{del_s1['nextSession']}")
        self.assertEqual(fallback["title"], "Nuova conversazione")
        self.assertEqual(fallback["turns"], [])
        # Deleting the entire matter removes all its sessions and docs
        del_m = self.req("delete", f"/matters/{m_id}")
        self.assertEqual(del_m["deleted"], m_id)
        st = self.req("get", "/studio")
        self.assertFalse(any(m["id"] == m_id for m in st["matters"]))
        # Deleting the remaining demo matter works cleanly and stays deleted across initialize()
        self.req("delete", "/matters/1")
        st_empty = self.req("get", "/studio")
        self.assertEqual(st_empty["matters"], [])
        from server.demo import initialize

        initialize()
        self.assertEqual(self.req("get", "/studio")["matters"], [])

    def test_retrieval_folders_sync_toggle_and_browse_shows_files(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            (root / "sub").mkdir()
            (root / "Nota_Verbale.txt").write_text(
                "Verbale sopralluogo clausola speciale alfa99.", encoding="utf-8"
            )
            (root / "Archivio.bin").write_bytes(b"\x00\x01\x02")
            (root / "sub" / "Allegato_Tecnico.md").write_text(
                "# Specifiche\nValore indennizzo beta44 pari a 9000 EUR.", encoding="utf-8"
            )
            browse = self.req("get", f"/fs/browse?path={raw_dir}")
            self.assertEqual(browse["supportedFilesCount"], 1)
            self.assertEqual(browse["totalFilesCount"], 2)
            self.assertEqual(browse["entries"][0]["name"], "sub")
            self.assertEqual(
                [(f["name"], f["supported"]) for f in browse["files"]],
                [("Archivio.bin", False), ("Nota_Verbale.txt", True)],
            )

            before_docs = len(self.session_data()["docs"])
            added = self.req(
                "post",
                "/matters/1/folders",
                json={"path": raw_dir, "label": "Cartella Verbali", "recursive": True},
            )
            fid = added["folder"]["id"]
            self.assertEqual(added["folder"]["fileCount"], 2)
            self.assertEqual(added["sync"]["totalFiles"], 3)
            # Linking a folder does NOT ingest its files into session docs
            self.assertEqual(len(self.session_data()["docs"]), before_docs)

            # Toggle folder enabled
            updated_folder = self.req("put", f"/matters/1/folders/{fid}", json={"enabled": False})
            self.assertFalse(updated_folder["enabled"])
            self.req("put", f"/matters/1/folders/{fid}", json={"enabled": True})

            # La pausa ferma l'indicizzazione e la riporta "da fare": alla riattivazione riparte
            retrieval.ensure_matter_indexed(1)
            with db() as con:
                con.execute(
                    "UPDATE matter_folders SET index_status='indexing' WHERE id=?", (fid,)
                )
            paused = self.req("put", f"/matters/1/folders/{fid}", json={"enabled": False})
            self.assertEqual(paused["indexStatus"], "idle")
            self.assertIsNone(paused["indexProgress"])
            self.req("put", f"/matters/1/folders/{fid}", json={"enabled": True})
            retrieval.ensure_matter_indexed(1)
            self.assertEqual(
                self.req("get", "/matters/1/folders")[0]["indexStatus"], "ready"
            )

            # Add/remove file on disk and re-sync updates counts
            retrieval.ensure_matter_indexed(1)
            (root / "Nota_Verbale.txt").unlink()
            (root / "Nuovo_Atto.txt").write_text("Clausola gamma77 aggiornata.", encoding="utf-8")
            (root / "Terzo_Atto.pdf").write_bytes(b"%PDF-1.4")
            synced = self.req("post", f"/matters/1/folders/{fid}/sync")
            self.assertEqual(synced["folder"]["fileCount"], 3)

            # Unlink folder
            self.req("delete", f"/matters/1/folders/{fid}")
            self.assertEqual(self.req("get", "/matters/1/folders"), [])

    def test_document_models_examples_chat_compilation_and_docx_export(self):
        st = self.req("get", "/studio")
        names = {t["name"] for t in st["templates"]}
        self.assertGreaterEqual(len(names), 6)
        self.assertIn("Lettera di diffida e messa in mora", names)
        self.assertIn("Accordo di riservatezza (NDA)", names)

        created = self.req(
            "post",
            "/templates",
            json={
                "name": "Memoria difensiva test",
                "category": "Contenzioso",
                "purpose": "Difesa in giudizio",
                "tone": "Formale giudiziale",
                "audience": "Tribunale",
                "jurisdiction": "Codice di procedura civile",
                "output_format": "Atto giudiziario",
                "sections": "Epigrafe\nFatto\nDiritto\nConclusioni",
                "fields": "Tribunale competente\nParte convenuta",
                "clause_rules": "Indicare numero ruolo se noto",
                "instructions": "Redigi in stile forense.",
                "custom_attrs": [{"key": "Massima estensione", "value": "10 pagine"}],
            },
        )
        tid = created["id"]
        self.assertEqual(created["custom_attrs"][0]["key"], "Massima estensione")

        # 1. Clearing optional metadata (e.g. jurisdiction, tone, audience, output_format) persists cleanly
        cleared_form = {
            **created,
            "jurisdiction": "",
            "tone": "",
            "audience": "",
            "output_format": "",
        }
        updated_tpl = self.req("put", f"/templates/{tid}", json=cleared_form)
        self.assertEqual(updated_tpl["jurisdiction"], "")
        self.assertEqual(updated_tpl["tone"], "")
        self.assertEqual(updated_tpl["audience"], "")
        self.assertEqual(updated_tpl["output_format"], "")
        refetched = next(t for t in self.req("get", "/studio")["templates"] if t["id"] == tid)
        self.assertEqual(refetched["jurisdiction"], "")
        self.assertEqual(refetched["tone"], "")

        # 2. Paste-text endpoint removed; only file example upload remains
        removed_text = self.client.post(
            f"/api/templates/{tid}/examples/text",
            json={"name": "Vecchio.txt", "text": "Contenuto", "notes": ""},
        )
        self.assertIn(removed_text.status_code, (404, 405))

        with_file_ex = self.req(
            "post",
            f"/templates/{tid}/examples/file",
            files={"file": ("modello_stile.txt", b"Conclusioni: voglia l'Ill.mo Tribunale...")},
            data={"notes": "Stile conclusioni"},
        )
        self.assertEqual(len(with_file_ex["examples"]), 1)

        # 3. Document-to-template analysis works in both local and mocked Gemini modes without saving prematurely
        sample_doc = Document()
        sample_doc.add_heading("Accordo di consulenza tecnica", level=1)
        sample_doc.add_heading("Art. 1 · Oggetto", level=2)
        sample_doc.add_paragraph("Il consulente [Nome Consulente] presta assistenza a favore di [Cliente].")
        sample_stream = io.BytesIO()
        sample_doc.save(sample_stream)

        count_before = len(self.req("get", "/studio")["templates"])
        local_draft = self.req(
            "post",
            "/templates/analyze-document",
            files={
                "file": (
                    "accordo_consulenza.docx",
                    sample_stream.getvalue(),
                    "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                )
            },
        )
        self.assertEqual(local_draft["mode"], "local")
        self.assertEqual(local_draft["template"]["id"], 0)
        self.assertTrue(local_draft["canAttachAsExample"])
        self.assertIn("Oggetto", local_draft["template"]["sections"])
        self.assertIn("Nome Consulente", local_draft["template"]["fields"])
        self.assertEqual(len(self.req("get", "/studio")["templates"]), count_before)

        ai_payload = {
            "name": "Accordo di consulenza tecnica",
            "category": "Contrattualistica",
            "purpose": "Disciplinare incarichi di consulenza specialistica.",
            "tone": "Contrattuale chiaro",
            "audience": "Imprese B2B",
            "jurisdiction": "",
            "output_format": "Contratto per articoli",
            "sections": ["Epigrafe e Parti", "Art. 1 · Oggetto", "Art. 2 · Corrispettivo"],
            "fields": ["Committente", "Consulente", "Compenso"],
            "clause_rules": ["Indicare durata e foro"],
            "instructions": "Compila ogni articolo mantenendo il registro contrattuale.",
            "custom_attrs": [{"key": "Forma", "value": "Scrittura privata"}],
        }
        with (
            patch("server.template_builder.key", return_value="gem-key"),
            patch.object(gemini, "generate", return_value=ai_payload) as gen_mock,
        ):
            ai_draft = self.req(
                "post",
                "/templates/analyze-document",
                files={
                    "file": (
                        "accordo_consulenza.docx",
                        sample_stream.getvalue(),
                        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
                    )
                },
            )
            self.assertEqual(ai_draft["mode"], "gemini")
            self.assertEqual(ai_draft["template"]["jurisdiction"], "")
            self.assertIn("Epigrafe e Parti", ai_draft["template"]["sections"])
            self.assertTrue(gen_mock.called)

            # Scanned visual PDF triggers multimodal inlineData path
            img = Image.new("RGB", (200, 100), "white")
            ibuf = io.BytesIO()
            img.save(ibuf, format="PNG")
            scan_pdf = pymupdf.open()
            spg = scan_pdf.new_page(width=200, height=100)
            spg.insert_image(pymupdf.Rect(0, 0, 200, 100), stream=ibuf.getvalue())
            scan_draft = self.req(
                "post",
                "/templates/analyze-document",
                files={"file": ("Scansione.pdf", scan_pdf.tobytes(), "application/pdf")},
            )
            scan_pdf.close()
            self.assertTrue(scan_draft["canAttachAsExample"])
            last_body = gen_mock.call_args.args[2]
            self.assertTrue(any("inlineData" in p for p in last_body["contents"][0]["parts"]))

        # Multi-turn compilation from chat directives
        t1 = self.send(
            "Compila per Tribunale competente: Tribunale di Milano. Parte convenuta: Beta S.r.l.",
            template=tid,
        )
        self.assertIn("document", t1)
        compiled_fields = {f["field"]: f["value"] for f in t1["document"]["compiledFields"]}
        self.assertEqual(compiled_fields["Tribunale competente"], "Tribunale di Milano")
        self.assertEqual(compiled_fields["Parte convenuta"], "Beta S.r.l.")

        # Export DOCX
        docx_res = self.client.post(
            "/api/export/docx",
            json={"title": t1["document"]["title"], "content": t1["document"]["content"]},
        )
        self.assertEqual(docx_res.status_code, 200)
        self.assertTrue(docx_res.content.startswith(b"PK"))

        # Delete example and model
        eid = with_file_ex["examples"][0]["id"]
        self.req("delete", f"/templates/{tid}/examples/{eid}")
        self.req("delete", f"/templates/{tid}")

    def test_tabular_and_chart_outputs_from_natural_language(self):
        turn_table = self.send("Confronta in una tabella il preavviso tra contratto e addendum.")
        self.assertTrue(turn_table.get("tables"))
        self.assertIn("30 giorni", turn_table["text"])
        self.assertIn("60 giorni", turn_table["text"])

        turn_chart = self.send("Mostra in un grafico il preavviso e le date di decorrenza.")
        self.assertTrue(turn_chart.get("charts"))

    def test_web_search_gemini_grounding_validation_and_error_visibility(self):
        # 1. Gemini API key automatically enables web search via Google Search grounding
        self.req("put", "/config/api-key", json={"apiKey": "AIzaSyGeminiKeyTest999"})
        st = self.req("get", "/studio")
        self.assertTrue(st["webSearch"]["configured"])
        self.assertEqual(st["webSearch"]["provider"], "gemini")
        self.assertFalse(st["webSearch"]["tavilyConfigured"])

        # 2. Saving a Gemini-like key in Tavily field is rejected with HTTP 400
        bad_save = self.client.put("/api/config/web-search-key", json={"apiKey": "AQ.AbcDefGh12345"})
        self.assertEqual(bad_save.status_code, 400)
        same_save = self.client.put("/api/config/web-search-key", json={"apiKey": "AIzaSyGeminiKeyTest999"})
        self.assertEqual(same_save.status_code, 400)

        # 3. Migration removes mistaken Gemini key copied into tavily_api_key
        with db() as con:
            con.execute("DELETE FROM demo_seeds WHERE name='cleanup-mismatched-tavily-key-v1'")
            con.execute(
                "INSERT OR REPLACE INTO secrets(name, value) VALUES('tavily_api_key', 'AQ.MistakenKey')"
            )
            _cleanup_mismatched_tavily_key(con)
            remaining = con.execute(
                "SELECT value FROM secrets WHERE name='tavily_api_key'"
            ).fetchone()
        self.assertIsNone(remaining)

        # 4. Gemini Google Search grounding extracts real site title, URL, snippet, and tests cleanly
        orchestrator.interpret.cache_clear()
        mock_grounding = {
            "candidates": [
                {
                    "content": {"parts": [{"text": "Notizia sportiva verificata oggi."}]},
                    "groundingMetadata": {
                        "webSearchQueries": ["notizie sport italia oggi"],
                        "groundingChunks": [
                            {"web": {"uri": "https://vertexaisearch.cloud.google.com/grounding-api-redirect/abc", "title": "sky.it"}},
                        ],
                        "groundingSupports": [
                            {"segment": {"text": "Finale Italia-Spagna a Bologna."}, "groundingChunkIndices": [0]},
                        ],
                    },
                }
            ]
        }

        def post_grounding(url, headers=None, json=None, timeout=None):
            self.assertIn(":generateContent", url)
            self.assertEqual(json["tools"], [{"google_search": {}}])
            return httpx.Response(200, json=mock_grounding, request=httpx.Request("POST", url))

        with patch("server.web_search.httpx.post", side_effect=post_grounding):
            test_res = self.req("post", "/config/web-search-key/test", json={"apiKey": ""})
            self.assertTrue(test_res["ok"])
            self.assertEqual(test_res["provider"], "gemini")

            plan_payload = {
                "use_web": True,
                "web_queries": ["notizie sport italia oggi"],
                "web_reason": "Notizie aggiornate",
                "use_retrieval": False,
            }
            with (
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 200, "limit": 100000, "estimated": False}),
                patch.object(
                    gemini,
                    "generate",
                    return_value={"outcome": "documented", "text": "Oggi Italia-Spagna [w1].", "citations": []},
                ),
            ):
                turn = self.send("Notizie sportive di oggi?")

        self.assertEqual(len(turn["webSources"]), 1)
        self.assertEqual(turn["webSources"][0]["site"], "sky.it")
        self.assertIn("Finale Italia-Spagna", turn["webSources"][0]["excerpt"])
        self.assertIn("[Web 1]", turn["text"])
        self.assertNotIn("webError", turn)

        # 5. Web search failures persist webError on the turn for clear UI display
        with (
            patch("server.orchestrator.interpret", return_value=plan_payload),
            patch("server.web_search.httpx.post", side_effect=httpx.ConnectError("offline")),
            patch.object(gemini, "count", return_value={"used": 200, "limit": 100000, "estimated": False}),
            patch.object(
                gemini,
                "generate",
                return_value={"outcome": "missing", "text": "Ricerca web non disponibile al momento.", "citations": []},
            ),
        ):
            err_turn = self.send("Altra ricerca web fallita")
        self.assertEqual(err_turn["webSources"], [])
        self.assertIn("non disponibile", err_turn.get("webError", ""))

        # 6. Optional Tavily test endpoint works for valid key
        def post_tavily(url, headers=None, json=None, timeout=None):
            self.assertEqual(url, "https://api.tavily.com/search")
            self.assertEqual(headers["Authorization"], "Bearer tvly-valid-key-123")
            return httpx.Response(200, json={"results": []}, request=httpx.Request("POST", url))

        with patch("server.web_search.httpx.post", side_effect=post_tavily):
            tav_test = self.req("post", "/config/web-search-key/test", json={"apiKey": "tvly-valid-key-123"})
            self.assertTrue(tav_test["ok"])
            self.assertEqual(tav_test["provider"], "tavily")

    def test_verify_handles_real_gemini_citation_edge_cases(self):
        by_id = {
            101: {"id": 101, "doc": 5, "page": None, "label": "Riga 1", "name": "Lista.txt", "text": "2 Bitter Triumph", "rects": "[]", "visual": 0},
            102: {"id": 102, "doc": 5, "page": None, "label": "Riga 2", "name": "Lista.txt", "text": "3 The Dawning Archaic", "rects": "[]", "visual": 0},
            103: {"id": 103, "doc": 6, "page": 1, "label": "p. 1", "name": "Scansione.pdf", "text": "", "rects": "[]", "visual": 1},
            104: {"id": 104, "doc": 7, "page": 1, "label": "p. 1", "name": "Atto.pdf", "text": "L’appaltatore esegue l’opera – art. 1", "rects": "[]", "visual": 0},
        }

        # 1. Inline [s102] present in by_id even though omitted from citations array
        ans_omitted = {
            "outcome": "documented",
            "text": "Contiene Bitter Triumph [s101] e The Dawning Archaic [s102].",
            "citations": [{"id": 101, "quote": "2 Bitter Triumph"}],
        }
        clean_text, sources, *_ = assistant.verify(ans_omitted, by_id)
        self.assertEqual(clean_text, "Contiene Bitter Triumph [1] e The Dawning Archaic [2].")
        self.assertEqual([s["id"] for s in sources], [101, 102])
        self.assertEqual(sources[1]["quote"], "3 The Dawning Archaic")

        # 2. Visual/scanned PDF chunk where Gemini also filled a visual quote
        ans_visual = {
            "outcome": "documented",
            "text": "Documento scansionato leggibile [s103].",
            "citations": [{"id": 103, "quote": "Testo letto visivamente da Gemini"}],
        }
        clean_text, sources, *_ = assistant.verify(ans_visual, by_id)
        self.assertEqual(clean_text, "Documento scansionato leggibile [1].")
        self.assertEqual(sources[0]["quote"], "")
        self.assertTrue(sources[0]["visual"])

        # 3. Typographic apostrophe / dash mismatch or empty quote falls back to canonical chunk text
        ans_typo = {
            "outcome": "documented",
            "text": "Obbligo dell'appaltatore [s104].",
            "citations": [{"id": 104, "quote": "L'appaltatore esegue l'opera - art. 1"}],
        }
        clean_text, sources, *_ = assistant.verify(ans_typo, by_id)
        self.assertEqual(clean_text, "Obbligo dell'appaltatore [1].")
        self.assertEqual(sources[0]["quote"], by_id[104]["text"])

        # 4. General documented overview listing files without inline [sID]
        ans_overview = {
            "outcome": "documented",
            "text": "Nel contesto è presente il file Lista.txt.",
            "citations": [],
        }
        clean_text, sources, *_ = assistant.verify(ans_overview, by_id)
        self.assertEqual(clean_text, "Nel contesto è presente il file Lista.txt.")
        self.assertEqual(sources, [])

        # 5. Invented chunk ID or invented web ID still fails strictly
        with self.assertRaises(ValueError):
            assistant.verify(
                {"outcome": "documented", "text": "Fatto inesistente [s999].", "citations": []},
                by_id,
            )
        with self.assertRaises(ValueError):
            assistant.verify(
                {"outcome": "documented", "text": "Fonte web inesistente [w99].", "citations": []},
                by_id,
                {1},
            )

    def test_pdf_export_and_direct_original_pdf_form_filling(self):
        import pymupdf
        from server import pdf_filler

        # 1. Markdown -> PDF export handles headings, formatted runs, tables, Italian chars
        res_pdf = self.client.post(
            "/api/export/pdf",
            json={
                "title": "Nota Deck & Accordi",
                "content": (
                    "# Nota Deck & Accordi\n\n"
                    "Valore economico: **1.500 €** — Città di Torino.\n\n"
                    "| # in deck | Card Name |\n"
                    "| --- | --- |\n"
                    "| 4 | Lightning Bolt |\n"
                    "| 2 | Bitter Triumph |\n\n"
                    "- Verifica finale: [DA COMPLETARE: firma]\n"
                ),
            },
        )
        self.assertEqual(res_pdf.status_code, 200)
        self.assertEqual(res_pdf.headers["content-type"], "application/pdf")
        self.assertTrue(res_pdf.content.startswith(b"%PDF"))
        with pymupdf.open(stream=res_pdf.content, filetype="pdf") as out_doc:
            extracted = out_doc[0].get_text()
            self.assertIn("Nota Deck & Accordi", extracted)
            self.assertIn("Lightning Bolt", extracted)
            self.assertIn("1.500 €", extracted)

        # 2. Tier 1: AcroForm PDF widget filling (offline deterministic + placeholder filtering)
        acro_src = pymupdf.open()
        acro_page = acro_src.new_page()
        acro_page.insert_text((40, 60), "Event Name:", fontsize=11)
        w1 = pymupdf.Widget()
        w1.field_name = "event_name"
        w1.field_label = "Event"
        w1.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        w1.rect = pymupdf.Rect(140, 46, 360, 68)
        acro_page.add_widget(w1)

        w2 = pymupdf.Widget()
        w2.field_name = "table_number"
        w2.field_label = "Table Number"
        w2.field_type = pymupdf.PDF_WIDGET_TYPE_TEXT
        w2.rect = pymupdf.Rect(140, 80, 220, 102)
        acro_page.add_widget(w2)

        acro_bytes = acro_src.tobytes()
        acro_src.close()

        filled_acro, info_acro = pdf_filler.fill_original_pdf(
            acro_bytes,
            "Scheda Torneo",
            "- **event_name**: Regional Milano\n- **table_number**: [DA COMPLETARE: table_number]",
            [
                {"field": "event_name", "value": "Regional Milano"},
                {"field": "table_number", "value": "[DA COMPLETARE: table_number]"},
            ],
        )
        self.assertEqual(info_acro["mode"], "acroform")
        self.assertEqual(info_acro["filledCount"], 1)
        with pymupdf.open(stream=filled_acro, filetype="pdf") as check_acro:
            vals = {w.field_name: w.field_value for w in check_acro[0].widgets()}
            self.assertEqual(vals["event_name"], "Regional Milano")
            self.assertEqual(vals["table_number"] or "", "")

        # 3. Tier 2: Vector-drawn form (boxes + write-lines) via POST /api/export/fill-template-pdf
        vec_src = pymupdf.open()
        vp = vec_src.new_page(width=595, height=842)
        vp.insert_text((40, 68), "Date:", fontsize=10)
        vp.draw_rect(pymupdf.Rect(110, 52, 260, 74), color=(0, 0, 0), width=1)
        vp.insert_text((280, 68), "Event:", fontsize=10)
        vp.draw_rect(pymupdf.Rect(330, 52, 520, 74), color=(0, 0, 0), width=1)
        vp.insert_text((40, 115), "# in deck", fontsize=10)
        vp.insert_text((110, 115), "Card Name", fontsize=10)
        for idx in range(3):
            y = 140 + idx * 22
            vp.draw_line((40, y), (95, y), color=(0, 0, 0), width=0.8)
            vp.draw_line((110, y), (340, y), color=(0, 0, 0), width=0.8)
        vec_bytes = vec_src.tobytes()
        vec_src.close()

        tpl = self.req(
            "post",
            "/templates",
            json={"name": "Modulo Vettoriale Test", "sections": "Dati", "fields": "Date\nEvent"},
        )
        tpl = self.req(
            "post",
            f"/templates/{tpl['id']}/examples/file",
            files={"file": ("Modulo_Vettoriale.pdf", vec_bytes, "application/pdf")},
        )
        ex_id = tpl["examples"][0]["id"]

        res_fill = self.client.post(
            "/api/export/fill-template-pdf",
            json={
                "template_id": tpl["id"],
                "example_id": ex_id,
                "title": "Deck Compilato",
                "content": (
                    "- **Date**: 29/11/2026\n"
                    "- **Event**: [DA COMPLETARE: event]\n\n"
                    "| # in deck | Card Name |\n"
                    "| --- | --- |\n"
                    "| 4 | Lightning Bolt |\n"
                    "| 2 | Consider |\n"
                ),
                "compiled_fields": [
                    {"field": "Date", "value": "29/11/2026"},
                    {"field": "Event", "value": "[DA COMPLETARE: event]"},
                ],
            },
        )
        self.assertEqual(res_fill.status_code, 200)
        self.assertEqual(res_fill.headers["content-type"], "application/pdf")
        self.assertEqual(res_fill.headers.get("X-Fill-Mode"), "slots")
        self.assertGreaterEqual(int(res_fill.headers.get("X-Filled-Count") or "0"), 3)
        with pymupdf.open(stream=res_fill.content, filetype="pdf") as out_vec:
            txt = out_vec[0].get_text()
            self.assertIn("29/11/2026", txt)
            self.assertIn("Lightning Bolt", txt)
            self.assertIn("Consider", txt)
            self.assertNotIn("DA COMPLETARE", txt)

        # 4. session_data enriches turn documents with templateId & sourcePdfExampleId
        turn = self.send(
            "Compila per Date: 29/11/2026",
            template=tpl["id"],
        )
        self.assertEqual(turn["document"]["templateId"], tpl["id"])
        self.assertEqual(turn["document"]["sourcePdfExampleId"], ex_id)
        self.assertEqual(turn["document"]["sourcePdfName"], "Modulo_Vettoriale.pdf")

        # Cleanup temporary template
        self.req("delete", f"/templates/{tpl['id']}")

    def test_context_doc_and_retrieval_folder_notes_persist_and_guide_llm(self):
        from server.store import db as open_db

        # 1. Context doc note: save, persist across session_data, include in prepare() & orchestrator, clear
        s0 = self.session_data()
        doc_id = s0["docs"][0]["id"]
        doc_name = s0["docs"][0]["name"]
        upd = self.req("patch", f"/docs/{doc_id}", json={"note": "Versione firmata 2025, allegato B prioritario."})
        self.assertEqual(upd["note"], "Versione firmata 2025, allegato B prioritario.")
        s1 = self.session_data()
        target_doc = next(d for d in s1["docs"] if d["id"] == doc_id)
        self.assertEqual(target_doc["note"], "Versione firmata 2025, allegato B prioritario.")

        with open_db() as con:
            work = assistant.prepare(con, self.session, Draft(question="Riassumi i punti chiave"), route_live=False)
        selected_texts = "\n".join(
            p.get("text", "") for p in work["body"]["contents"][0]["parts"] if isinstance(p, dict)
        )
        self.assertIn("Versione firmata 2025, allegato B prioritario.", selected_texts)
        self.assertIn(doc_name, selected_texts)

        # 2. Retrieval folder note: create with note, update note, expose in browse_library & orchestrator
        with tempfile.TemporaryDirectory() as raw_dir:
            root = Path(raw_dir)
            (root / "Manuale_Distribuito.txt").write_text(
                "Architettura sistemi distribuiti e consenso Raft.", encoding="utf-8"
            )
            created = self.req(
                "post",
                "/matters/1/folders",
                json={
                    "path": raw_dir,
                    "label": "Archivio Ingegneria",
                    "note": "Contiene manuali su sistemi distribuiti, tolleranza ai guasti e protocollo consenso.",
                },
            )
            fid = created["folder"]["id"]
            self.assertEqual(
                created["folder"]["note"],
                "Contiene manuali su sistemi distribuiti, tolleranza ai guasti e protocollo consenso.",
            )
            retrieval.ensure_matter_indexed(1)

            with open_db() as con:
                lib = retrieval.tool_browse_library(con, 1)
            folder_entry = next(f for f in lib["folders"] if f["label"] == "Archivio Ingegneria")
            self.assertEqual(
                folder_entry["note"],
                "Contiene manuali su sistemi distribuiti, tolleranza ai guasti e protocollo consenso.",
            )

            # Offline fallback routes to retrieval using keywords extracted from folder note
            s_cur = self.session_data()
            plan = orchestrator.plan_turn(
                s_cur["model"],
                "Cosa dice sul protocollo consenso?",
                s_cur["docs"],
                [
                    {
                        "id": fid,
                        "label": "Archivio Ingegneria",
                        "file_count": 1,
                        "note": folder_entry["note"],
                    }
                ],
                [],
                self.req("get", "/studio")["settings"],
                route_live=True,
            )
            self.assertTrue(plan["use_retrieval"])

            # Online orchestrator interpret() receives both context doc note and folder note
            with (
                patch.dict(os.environ, {"GEMINI_API_KEY": "fixture"}),
                patch("server.orchestrator.gemini.generate") as gen_mock,
            ):
                orchestrator.interpret.cache_clear()
                gen_mock.return_value = {"use_web": False, "web_queries": [], "use_retrieval": False}
                orchestrator.plan_turn(
                    s_cur["model"],
                    "Domanda di test",
                    s_cur["docs"],
                    [{"id": fid, "label": "Archivio Ingegneria", "file_count": 1, "note": "Nota test RAG"}],
                    [],
                    self.req("get", "/studio")["settings"],
                    route_live=True,
                )
                req_json = json.loads(gen_mock.call_args.args[2]["contents"][0]["parts"][0]["text"])
                self.assertTrue(any("Versione firmata 2025" in item for item in req_json["documenti_nel_contesto"]))
                self.assertTrue(any("Nota test RAG" in item for item in req_json["cartelle_retrieval"]))

            # Update & clear notes cleanly
            upd_folder = self.req("put", f"/matters/1/folders/{fid}", json={"note": "Nota aggiornata"})
            self.assertEqual(upd_folder["note"], "Nota aggiornata")
            self.req("delete", f"/matters/1/folders/{fid}")

        cleared = self.req("patch", f"/docs/{doc_id}", json={"note": ""})
        self.assertEqual(cleared["note"], "")

    def test_docx_tracked_changes_comments_footnotes_and_retrieval(self):
        import zipfile
        from xml.etree import ElementTree as ET

        W = "http://schemas.openxmlformats.org/wordprocessingml/2006/main"
        doc_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="{W}">
  <w:body>
    <w:p>
      <w:pPr><w:numPr><w:ilvl w:val="0"/><w:numId w:val="1"/></w:numPr></w:pPr>
      <w:r><w:t>Limitation of liability: fees paid in the </w:t></w:r>
      <w:del w:id="1" w:author="Bluefin"><w:r><w:delText>twelve (12)</w:delText></w:r></w:del>
      <w:ins w:id="2" w:author="Bluefin"><w:r><w:t>twenty-four (24)</w:t></w:r></w:ins>
      <w:r><w:t> months.</w:t></w:r>
      <w:r><w:commentReference w:id="0"/></w:r>
      <w:r><w:footnoteReference w:id="1"/></w:r>
    </w:p>
  </w:body>
</w:document>"""
        numbering_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:numbering xmlns:w="{W}">
  <w:abstractNum w:abstractNumId="0">
    <w:lvl w:ilvl="0">
      <w:start w:val="9"/>
      <w:numFmt w:val="decimal"/>
      <w:lvlText w:val="%1."/>
    </w:lvl>
  </w:abstractNum>
  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>
</w:numbering>"""
        comments_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:comments xmlns:w="{W}">
  <w:comment w:id="0" w:author="Pat Rivera">
    <w:p><w:r><w:t>We need 24 months. Marigold offered 12.</w:t></w:r></w:p>
  </w:comment>
</w:comments>"""
        footnotes_xml = f"""<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:footnotes xmlns:w="{W}">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:t>sep</w:t></w:r></w:p></w:footnote>
  <w:footnote w:id="1"><w:p><w:r><w:t>Nota integrativa clausola nove.</w:t></w:r></w:p></w:footnote>
</w:footnotes>"""

        buf = io.BytesIO()
        with zipfile.ZipFile(buf, "w") as z:
            z.writestr("word/document.xml", doc_xml)
            z.writestr("word/numbering.xml", numbering_xml)
            z.writestr("word/comments.xml", comments_xml)
            z.writestr("word/footnotes.xml", footnotes_xml)
        raw_docx = buf.getvalue()

        up = self.upload("Markup_Test.docx", raw_docx)
        passages = self.req("get", f"/docs/{up['doc']}/passages")
        joined = "\n".join(f"{p['label']}: {p['quote']}" for p in passages)
        self.assertIn("9. Limitation of liability:", joined)
        self.assertIn("[eliminato: twelve (12)]", joined)
        self.assertIn("[inserito: twenty-four (24)]", joined)
        self.assertIn("[commento 0]", joined)
        self.assertIn("[nota 1]", joined)
        self.assertIn("Commento 0 (Pat Rivera): We need 24 months. Marigold offered 12.", joined)
        self.assertIn("Nota 1: Nota integrativa clausola nove.", joined)
        self.assertNotIn("sep", joined)

        with tempfile.TemporaryDirectory() as rdir:
            (Path(rdir) / "Markup_Test.docx").write_bytes(raw_docx)
            self.req("post", "/matters/1/folders", json={"path": rdir, "label": "Markup Folder", "recursive": False})
            retrieval.ensure_matter_indexed(1)
            with db() as con:
                hits_ins = retrieval.tool_search_text(con, 1, "twenty-four")
                hits_cmt = retrieval.tool_search_text(con, 1, "Pat Rivera")
            self.assertTrue(hits_ins["hits"])
            self.assertTrue(hits_cmt["hits"])

    def test_eml_context_upload_attachments_and_retrieval(self):
        from email.message import EmailMessage

        pdf_doc = pymupdf.open()
        page = pdf_doc.new_page()
        page.insert_text((72, 72), "Consegna completata allegato_pdf_token 11 marzo 2026.")
        pdf_bytes = pdf_doc.tobytes()
        pdf_doc.close()

        word = Document()
        word.add_paragraph("Allegato docx clausola omega55 accettata.")
        docx_buf = io.BytesIO()
        word.save(docx_buf)

        msg = EmailMessage()
        msg["From"] = "Sam Okafor <sam@marigold.example>"
        msg["To"] = "Pat Rivera <pat@bluefin.example>"
        msg["Date"] = "Mon, 19 Jan 2026 16:05:00 -0500"
        msg["Subject"] = "RE: Bluefin supply agreement"
        msg.set_content("<p>Corpo HTML email con <b>clausola alfa88</b>.</p>", subtype="html")
        msg.add_attachment(pdf_bytes, maintype="application", subtype="pdf", filename="Delivery_DN1182B.pdf")
        msg.add_attachment(
            docx_buf.getvalue(),
            maintype="application",
            subtype="vnd.openxmlformats-officedocument.wordprocessingml.document",
            filename="Open_Points.docx",
        )
        msg.add_attachment(b"\x00\x01\x02", maintype="application", subtype="octet-stream", filename="raw.bin")
        eml_bytes = msg.as_bytes()

        up = self.upload("Aggiornamento.eml", eml_bytes)
        passages = self.req("get", f"/docs/{up['doc']}/passages")
        joined = "\n".join(f"{p['label']}: {p['quote']}" for p in passages)
        self.assertIn("Subject: RE: Bluefin supply agreement", joined)
        self.assertIn("Corpo HTML email con clausola alfa88.", joined)
        self.assertIn("Allegato: Delivery_DN1182B.pdf", joined)
        self.assertIn("allegato_pdf_token", joined)
        self.assertIn("Allegato: Open_Points.docx", joined)
        self.assertIn("clausola omega55 accettata", joined)
        self.assertIn("[Allegato non letto automaticamente: raw.bin", joined)

        with tempfile.TemporaryDirectory() as rdir:
            (Path(rdir) / "Aggiornamento.eml").write_bytes(eml_bytes)
            browse = self.req("get", f"/fs/browse?path={rdir}")
            self.assertEqual(browse["supportedFilesCount"], 1)
            self.assertEqual(browse["files"][0], {"name": "Aggiornamento.eml", "ext": ".eml", "size": len(eml_bytes), "supported": True})
            added = self.req("post", "/matters/1/folders", json={"path": rdir, "label": "Email Pratica", "recursive": False})
            self.assertEqual(added["folder"]["fileCount"], 1)
            retrieval.ensure_matter_indexed(1)
            with db() as con:
                hits_body = retrieval.tool_search_text(con, 1, "alfa88")
                hits_att = retrieval.tool_search_text(con, 1, "allegato_pdf_token")
                docs = con.execute("SELECT id FROM retrieval_docs WHERE matter=1 AND name='Aggiornamento.eml'").fetchall()
                outline = retrieval.tool_get_outline(con, 1, docs[0][0])
            self.assertTrue(hits_body["hits"])
            self.assertTrue(hits_att["hits"])
            self.assertTrue(any("Bluefin supply agreement" in o["title"] for o in outline["outline"]))

    def test_removed_cited_doc_remains_in_detached_docs(self):
        demo_session = self.req("get", "/sessions/1")
        cited_ids = {s["doc"] for t in demo_session["turns"] for s in t.get("sources", [])}
        self.assertIn(1, cited_ids)
        self.assertIn(1, demo_session["selected"])
        updated = self.req(
            "put",
            "/sessions/1",
            json={
                "model": demo_session["model"],
                "level": demo_session["level"],
                "selected": [d for d in demo_session["selected"] if d != 1],
                "revision": demo_session["revision"],
            },
        )
        self.assertNotIn(1, updated["selected"])
        self.assertIn(1, [d["id"] for d in updated["detachedDocs"]])
        self.assertIn(1, [d["id"] for d in updated["docs"]])

    def test_archive_and_reenable_folder_trigger_retrieval_indexing(self):
        turn = self.send("Prepara una nota sul preavviso", template=1)
        path = f"/sessions/{self.session}/turns/{turn['id']}/document"
        body = {
            "title": "Nota archiviata",
            "content": "Clausola risolutiva per protocollo Iris77.",
            "revision": self.session_data()["revision"],
            "archive": {"filename": "Nota Iris", "new_folder": "Pareri", "request": uuid4().hex},
        }
        with patch.object(retrieval, "schedule_folder_index", wraps=retrieval.schedule_folder_index) as sched:
            saved = self.req("patch", path, json=body)
            pareri = next(f for f in saved["folders"] if f["label"] == "Pareri")
            self.assertGreaterEqual(sched.call_count, 1)
            self.assertEqual(sched.call_args.args, (pareri["id"],))
        retrieval.ensure_matter_indexed(1, wait_seconds=20.0)
        with db() as con:
            row = con.execute("SELECT index_status FROM matter_folders WHERE id=?", (pareri["id"],)).fetchone()
            hits = retrieval.tool_search_text(con, 1, "Iris77")
        self.assertEqual(row["index_status"], "ready")
        self.assertTrue(any(h["name"] == "Nota Iris.docx" for h in hits["hits"]))

        paused = self.req("put", f"/matters/1/folders/{pareri['id']}", json={"enabled": False})
        self.assertFalse(paused["enabled"])
        with db() as con:
            con.execute("UPDATE matter_folders SET index_status='idle' WHERE id=?", (pareri["id"],))
            con.commit()
        with patch.object(retrieval, "schedule_folder_index", wraps=retrieval.schedule_folder_index) as sched:
            resumed = self.req("put", f"/matters/1/folders/{pareri['id']}", json={"enabled": True})
            self.assertTrue(resumed["enabled"])
            sched.assert_called_once_with(pareri["id"])
        retrieval.ensure_matter_indexed(1, wait_seconds=20.0)

    def test_docx_export_deduplicates_h1_and_supports_code_fences(self):
        from server import documents

        raw = documents.export_markdown_to_docx(
            "Titolo Test",
            "# Titolo Test\n\nIntroduzione.\n\n```python\nx = 42\n```\n\n---\n\n- [x] Attività completata\n- [ ] Da verificare",
        )
        doc = Document(io.BytesIO(raw))
        texts = [p.text for p in doc.paragraphs]
        self.assertEqual(sum(1 for t in texts if t == "Titolo Test"), 1)
        self.assertTrue(any("x = 42" in t for t in texts))
        self.assertFalse(any("```" in t for t in texts))
        self.assertNotIn("---", texts)
        self.assertIn("☑ Attività completata", texts)
        self.assertIn("☐ Da verificare", texts)

    def test_retrieval_visual_media_respects_collected_pages_and_resizes_large_images(self):
        import hashlib

        buf = io.BytesIO()
        Image.new("RGB", (2000, 2000), color="navy").save(buf, format="PNG")
        img_bytes = buf.getvalue()
        rendered = retrieval._render_visual_page(img_bytes, "image/png", 1)
        self.assertIsNotNone(rendered)
        mime, b64 = rendered
        self.assertEqual(mime, "image/jpeg")
        with Image.open(io.BytesIO(base64.b64decode(b64))) as out_img:
            self.assertLessEqual(max(out_img.size), 1600)

        digest = hashlib.sha256(img_bytes).hexdigest()
        with tempfile.TemporaryDirectory() as extra_dir:
            img_path = Path(extra_dir) / "scan.png"
            img_path.write_bytes(img_bytes)
            with patch.object(retrieval, "schedule_folder_index"):
                created = self.req("post", "/matters/1/folders", json={"path": extra_dir, "label": "Scansioni"})
            fid = created["folder"]["id"]
            with db() as con:
                doc_id = con.execute(
                    """INSERT INTO retrieval_docs(matter, folder_id, rel_path, abs_path, name, mime, size, mtime, digest, pages, visual_pages, outline)
                       VALUES(1, ?, 'scan.png', ?, 'scan.png', 'image/png', 100, 1, ?, 2, 2, '[]')""",
                    (fid, str(img_path), digest),
                ).lastrowid
                for pg in (1, 2):
                    pg_id = con.execute(
                        "INSERT INTO retrieval_pages(doc_id, page, label, text, visual) VALUES(?, ?, ?, ?, 1)",
                        (doc_id, pg, f"p. {pg}", f"Contenuto tokenvisivo pagina {pg}"),
                    ).lastrowid
                    con.execute(
                        "INSERT INTO retrieval_fts(rowid, title, text) VALUES(?, 'scan.png', ?)",
                        (pg_id, f"Contenuto tokenvisivo pagina {pg}"),
                    )
                con.commit()
                with patch.object(retrieval, "MAX_COLLECTED_PAGES", 1):
                    res = retrieval._run_offline_retrieval(con, 1, "tokenvisivo")
                passage_ids = {p["id"] for p in res["passages"]}
                self.assertEqual(len(passage_ids), 1)
                self.assertTrue(all(m["chunk_id"] in passage_ids for m in res["visual_media"]))


    def _contract_folder_with_the_penalty_on_page_two(self, raw_dir):
        """Contratto in due pagine: il recesso sulla prima, la penale richiamata sulla seconda."""
        doc = pymupdf.open()
        for body in (
            "Articolo 3 - Recesso\nIl recesso resta ammesso con preavviso di trenta giorni, "
            "salva la penale di cui all'articolo 14.",
            "Articolo 14 - Penale\nIn caso di recesso anticipato la penale ammonta a euro cinquemila.",
        ):
            page = doc.new_page()
            page.insert_text((40, 60), body)
        Path(raw_dir, "Contratto_Fornitura.pdf").write_bytes(doc.tobytes())
        doc.close()
        created = self.req("post", "/matters/1/folders", json={"path": raw_dir, "label": "Contratti"})
        self.assertEqual(retrieval.index_folder(created["folder"]["id"])["status"], "ready")
        with db() as con:
            lib = retrieval.tool_browse_library(con, 1)
            rid = next(d["doc_id"] for d in lib["docs"] if d["name"] == "Contratto_Fornitura.pdf")
            _, chunks, _ = retrieval.tool_read_pages(con, 1, rid, 1, 2)
        return rid, chunks[0]["id"], chunks[1]["id"]

    def test_answering_model_calls_the_retrieval_subagent_for_the_page_it_misses(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            rid, recesso_id, penale_id = self._contract_folder_with_the_penalty_on_page_two(raw_dir)
            orchestrator.interpret.cache_clear()
            plan_payload = {
                "use_web": False,
                "web_queries": [],
                "use_retrieval": True,
                "retrieval_reason": "Contratto collegato in archivio",
            }
            scout_steps = iter([
                {"done": True, "calls": [
                    {"tool": "read_pages", "doc_id": rid, "start_page": 1, "end_page": 1, "reason": "Pagina sul recesso"},
                ]},
                {"done": True, "calls": [
                    {"tool": "read_pages", "doc_id": rid, "start_page": 2, "end_page": 2, "reason": "Pagina sulla penale"},
                ]},
            ])
            answers = iter([
                {
                    "outcome": "missing",
                    "text": "La clausola sul recesso rimanda a una penale che non ho tra le fonti.",
                    "citations": [],
                    "sourceRequest": "Articolo 14 sulla penale nel contratto di fornitura",
                },
                {
                    "outcome": "documented",
                    "text": f"Il recesso resta possibile [s{recesso_id}] con una penale [s{penale_id}].",
                    "citations": [
                        {"id": recesso_id, "quote": "preavviso di trenta giorni"},
                        {"id": penale_id, "quote": "la penale ammonta a euro cinquemila"},
                    ],
                },
            ])

            def fake_generate(model, level, body, schema):
                if "calls" in schema.get("properties", {}):
                    return next(scout_steps)
                return next(answers)

            with (
                patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else ""),
                patch("server.retrieval.key", return_value="gem-key"),
                patch("server.assistant.key", return_value="gem-key"),
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 400, "limit": 100000, "estimated": False}),
                patch.object(gemini, "generate", side_effect=fake_generate),
            ):
                turn = self.send("Posso recedere senza pagare penali?")

            # La pagina 2 non era nel materiale del primo giro: c'e solo perche il modello l'ha chiesta.
            self.assertEqual([s["page"] for s in turn["sources"]], [1, 2])
            self.assertIn("[2]", turn["text"])
            self.assertEqual(len([p for p in turn["plan"] if p["strategy"] == "read_pages"]), 2)
            self.assertTrue(any("Richiesta di fonti" in line for line in turn["trace"]))
            self.assertNotIn("sourceRequest", turn)

    def test_a_second_request_in_a_row_does_not_reopen_the_retrieval_search(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            rid, recesso_id, _ = self._contract_folder_with_the_penalty_on_page_two(raw_dir)
            orchestrator.interpret.cache_clear()
            plan_payload = {
                "use_web": False,
                "web_queries": [],
                "use_retrieval": True,
                "retrieval_reason": "Contratto collegato in archivio",
            }
            answers = iter([
                {
                    "outcome": "missing",
                    "text": "Mi manca la penale.",
                    "citations": [],
                    "sourceRequest": "Articolo 14 sulla penale",
                },
                {
                    "outcome": "missing",
                    "text": "Nelle fonti disponibili la penale non compare.",
                    "citations": [],
                    "sourceRequest": "Ancora l'articolo 14 sulla penale",
                },
            ])
            scout_runs = []

            def fake_generate(model, level, body, schema):
                if "calls" in schema.get("properties", {}):
                    scout_runs.append(body)
                    return {"done": True, "calls": [
                        {"tool": "read_pages", "doc_id": rid, "start_page": 1, "end_page": 1, "reason": "Pagina sul recesso"},
                    ]}
                return next(answers)

            with (
                patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else ""),
                patch("server.retrieval.key", return_value="gem-key"),
                patch("server.assistant.key", return_value="gem-key"),
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 400, "limit": 100000, "estimated": False}),
                patch.object(gemini, "generate", side_effect=fake_generate),
            ):
                turn = self.send("Posso recedere senza pagare penali?")

            # Un solo richiamo del sub-agente oltre al giro iniziale, e la seconda richiesta diventa la risposta.
            self.assertEqual(len(scout_runs), 2)
            self.assertIn("non compare", turn["text"])
            self.assertNotIn("sourceRequest", turn)



    def test_the_scout_receives_the_previous_exchanges_of_an_elliptical_follow_up(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            rid, recesso_id, _ = self._contract_folder_with_the_penalty_on_page_two(raw_dir)
            orchestrator.interpret.cache_clear()
            plan_payload = {
                "use_web": False,
                "web_queries": [],
                "use_retrieval": True,
                "retrieval_reason": "Contratto collegato in archivio",
            }
            scout_bodies = []

            def fake_generate(model, level, body, schema):
                if "calls" in schema.get("properties", {}):
                    scout_bodies.append(body)
                    return {"done": True, "calls": [
                        {"tool": "read_pages", "doc_id": rid, "start_page": 1, "end_page": 1, "reason": "Pagina sul recesso"},
                    ]}
                return {
                    "outcome": "documented",
                    "text": f"Il preavviso resta di trenta giorni [s{recesso_id}].",
                    "citations": [{"id": recesso_id, "quote": "preavviso di trenta giorni"}],
                }

            with (
                patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else ""),
                patch("server.retrieval.key", return_value="gem-key"),
                patch("server.assistant.key", return_value="gem-key"),
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 400, "limit": 100000, "estimated": False}),
                patch.object(gemini, "generate", side_effect=fake_generate),
            ):
                self.send("Quanto preavviso serve per il recesso?")
                self.send("E nella versione precedente?")

            self.assertEqual(len(scout_bodies), 2)
            opening = scout_bodies[0]["contents"][0]["parts"][0]["text"]
            self.assertNotIn("conversazione_precedente", opening)

            follow_up = scout_bodies[1]["contents"][0]["parts"][0]["text"]
            self.assertIn("Quanto preavviso serve per il recesso?", follow_up)
            self.assertIn('"documenti_citati": ["Contratto_Fornitura.pdf"]', follow_up)
            self.assertIn("conversazione_precedente", scout_bodies[1]["systemInstruction"]["parts"][0]["text"])



    def test_an_unverifiable_citation_reopens_the_retrieval_search_once(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            rid, recesso_id, penale_id = self._contract_folder_with_the_penalty_on_page_two(raw_dir)
            orchestrator.interpret.cache_clear()
            plan_payload = {
                "use_web": False,
                "web_queries": [],
                "use_retrieval": True,
                "retrieval_reason": "Contratto collegato in archivio",
            }
            pages = iter([(1, 1), (2, 2), (1, 1)])
            scout_runs = []
            answers = iter([
                # 1. Il giro di fonti previsto: il modello chiede la penale.
                {
                    "outcome": "missing",
                    "text": "Mi manca la penale.",
                    "citations": [],
                    "sourceRequest": "Articolo 14 sulla penale",
                },
                # 2. Cita un ID che non esiste nel catalogo del turno: la verifica non passa.
                {
                    "outcome": "documented",
                    "text": "Il recesso costa una penale [s999999].",
                    "citations": [{"id": 999999, "quote": "penale"}],
                },
                # 3. Alla nuova verifica dichiara che il passaggio non c'e, invece di forzare la citazione.
                {
                    "outcome": "missing",
                    "text": "Il preavviso non e fra le fonti che ho.",
                    "citations": [],
                    "sourceRequest": "La clausola sul preavviso di recesso",
                },
                # 4. Con il materiale riaperto cita per davvero.
                {
                    "outcome": "documented",
                    "text": f"Il preavviso resta di trenta giorni [s{recesso_id}] e la penale e dovuta [s{penale_id}].",
                    "citations": [
                        {"id": recesso_id, "quote": "preavviso di trenta giorni"},
                        {"id": penale_id, "quote": "la penale ammonta a euro cinquemila"},
                    ],
                },
            ])

            def fake_generate(model, level, body, schema):
                if "calls" in schema.get("properties", {}):
                    scout_runs.append(body)
                    start, end = next(pages)
                    return {"done": True, "calls": [
                        {"tool": "read_pages", "doc_id": rid, "start_page": start, "end_page": end, "reason": "Lettura mirata"},
                    ]}
                return next(answers)

            with (
                patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else ""),
                patch("server.retrieval.key", return_value="gem-key"),
                patch("server.assistant.key", return_value="gem-key"),
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 400, "limit": 100000, "estimated": False}),
                patch.object(gemini, "generate", side_effect=fake_generate),
            ):
                turn = self.send("Posso recedere senza pagare penali?")

            # Giro iniziale, richiesta del modello e ricerca riaperta dopo la verifica fallita.
            self.assertEqual(len(scout_runs), 3)
            self.assertEqual(
                len([line for line in turn["trace"] if "Richiesta di fonti" in line]), 2
            )
            self.assertEqual([s["page"] for s in turn["sources"]], [1, 2])
            self.assertIn("trenta giorni", turn["text"])



    def test_a_model_that_keeps_failing_the_verification_stops_instead_of_looping(self):
        with tempfile.TemporaryDirectory() as raw_dir:
            rid, _, _ = self._contract_folder_with_the_penalty_on_page_two(raw_dir)
            orchestrator.interpret.cache_clear()
            plan_payload = {
                "use_web": False,
                "web_queries": [],
                "use_retrieval": True,
                "retrieval_reason": "Contratto collegato in archivio",
            }
            scout_runs, answer_runs = [], []
            asking = {"outcome": "missing", "text": "Mi manca.", "citations": [], "sourceRequest": "La penale"}
            broken = {
                "outcome": "documented",
                "text": "Una penale e dovuta [s999999].",
                "citations": [{"id": 999999, "quote": "penale"}],
            }
            # Chiede fonti, poi cita male, e non smette mai di citare male.
            answers = iter([asking, broken, asking, broken, broken, broken, broken])

            def fake_generate(model, level, body, schema):
                if "calls" in schema.get("properties", {}):
                    scout_runs.append(body)
                    return {"done": True, "calls": [
                        {"tool": "read_pages", "doc_id": rid, "start_page": 1, "end_page": 1, "reason": "Lettura mirata"},
                    ]}
                answer_runs.append(body)
                return next(answers)

            with (
                patch("server.orchestrator.key", side_effect=lambda p="gemini": "gem-key" if p == "gemini" else ""),
                patch("server.retrieval.key", return_value="gem-key"),
                patch("server.assistant.key", return_value="gem-key"),
                patch("server.orchestrator.interpret", return_value=plan_payload),
                patch.object(gemini, "count", return_value={"used": 400, "limit": 100000, "estimated": False}),
                patch.object(gemini, "generate", side_effect=fake_generate),
            ):
                response = self.client.post(
                    f"/api/sessions/{self.session}/send", json=self.draft("Posso recedere senza penali?")
                )

            self.assertEqual(response.status_code, 502)
            self.assertIn("non verificabili", response.json()["detail"])
            # Due giri di fonti al massimo (quello previsto e quello di recupero) e cinque generazioni.
            self.assertEqual(len(scout_runs), 3)
            self.assertEqual(len(answer_runs), 5)
            self.assertEqual(self.session_data()["turns"], [])

    def test_the_wait_between_two_attempts_grows_and_follows_the_service(self):
        self.assertEqual(gemini.retry_delay(0), 0.5)
        self.assertEqual(gemini.retry_delay(1), 1.0)
        # Quando il servizio dice quanto aspettare, la sua richiesta vince se e' piu' lunga.
        self.assertEqual(gemini.retry_delay(0, "3"), 3.0)
        self.assertEqual(gemini.retry_delay(0, "0.1"), 0.5)
        self.assertEqual(gemini.retry_delay(0, "900"), gemini.RETRY_DELAY_MAX)
        # Retry-After puo' arrivare come data: non si interpreta, si tiene l'attesa calcolata.
        self.assertEqual(gemini.retry_delay(1, "Mon, 01 Jan 2035 00:00:00 GMT"), 1.0)

    def test_a_passing_gemini_failure_is_repeated_instead_of_losing_the_turn(self):
        esiti = [
            httpx.ConnectError("rete assente"),
            httpx.Response(429, json={}, headers={"Retry-After": "2"},
                           request=httpx.Request("POST", "https://g")),
            httpx.Response(200, json={"totalTokens": 11},
                           request=httpx.Request("POST", "https://g")),
        ]
        chiamate = []

        def transport(method, url, **kwargs):
            chiamate.append(url)
            esito = esiti[len(chiamate) - 1]
            if isinstance(esito, Exception):
                raise esito
            return esito

        with (
            patch.object(gemini, "retry_delay", return_value=0) as attesa,
            patch.object(gemini.httpx, "request", side_effect=transport),
        ):
            out = gemini.request("POST", "modello:countTokens", {"a": 1})

        self.assertEqual(out, {"totalTokens": 11})
        self.assertEqual(len(chiamate), 3)
        # Un'attesa per ogni ripetizione, con il numero del tentativo e cio' che chiede il servizio.
        self.assertEqual([c.args for c in attesa.call_args_list], [(0,), (1, "2")])

    def test_a_refused_request_or_a_silent_read_is_not_repeated(self):
        rifiutata = httpx.Response(401, json={}, request=httpx.Request("POST", "https://g"))
        with (
            patch.object(gemini, "retry_delay", return_value=0),
            patch.object(gemini.httpx, "request", return_value=rifiutata) as chiamata,
        ):
            with self.assertRaises(HTTPException) as chiave:
                gemini.request("POST", "modello:generateContent", {})
        self.assertEqual(chiamata.call_count, 1)
        self.assertIn("Chiave Gemini non valida", chiave.exception.detail)

        # Una lettura rimasta muta per tutto il timeout non e' un inciampo: ripeterla
        # farebbe solo aspettare un altro timeout intero.
        with (
            patch.object(gemini, "retry_delay", return_value=0),
            patch.object(gemini.httpx, "request", side_effect=httpx.ReadTimeout("muta")) as muta,
        ):
            with self.assertRaises(HTTPException) as caduta:
                gemini.request("POST", "modello:generateContent", {})
        self.assertEqual(muta.call_count, 1)
        self.assertEqual(caduta.exception.status_code, 503)

    def test_a_quota_that_stays_exhausted_gives_up_with_its_own_message(self):
        esaurita = httpx.Response(429, json={}, request=httpx.Request("POST", "https://g"))
        with (
            patch.object(gemini, "retry_delay", return_value=0),
            patch.object(gemini.httpx, "request", return_value=esaurita) as chiamata,
        ):
            with self.assertRaises(HTTPException) as quota:
                gemini.request("POST", "modello:generateContent", {})
        self.assertEqual(chiamata.call_count, gemini.RETRY_ATTEMPTS)
        self.assertIn("Quota Gemini esaurita", quota.exception.detail)

    def test_a_stream_refused_before_the_first_frame_starts_over(self):
        pacchetti = [
            {"candidates": [{"content": {"parts": [{"text": '{"text": "Risposta"}'}]},
                             "finishReason": "STOP"}]},
        ]
        corpo = "".join("data: " + json.dumps(p) + "\r\n\r\n" for p in pacchetti)
        tentativi = []

        def transport(request):
            tentativi.append(request.url.path)
            if len(tentativi) == 1:
                return httpx.Response(503, json={})
            return httpx.Response(200, text=corpo,
                                  headers={"content-type": "text/event-stream"})

        make_client = httpx.AsyncClient

        async def leggi():
            return [frame async for frame in gemini.stream_responses(
                "modello", "low", {"contents": []}, {}, "chiave")]

        with (
            patch.object(gemini, "retry_delay", return_value=0),
            patch.object(gemini.httpx, "AsyncClient", side_effect=lambda **kwargs: make_client(
                transport=httpx.MockTransport(transport), **kwargs,
            )),
        ):
            frames = asyncio.run(leggi())

        self.assertEqual(len(tentativi), 2)
        self.assertEqual(frames, pacchetti)

    def test_a_stream_that_breaks_after_the_first_frame_is_not_started_over(self):
        pacchetto = {"candidates": [{"content": {"parts": [{"text": "Prima parte"}]}}]}
        tentativi = []

        async def corpo_interrotto():
            yield ("data: " + json.dumps(pacchetto) + "\r\n\r\n").encode()
            raise httpx.ReadError("connessione caduta")

        def transport(request):
            tentativi.append(request.url.path)
            return httpx.Response(200, content=corpo_interrotto(),
                                  headers={"content-type": "text/event-stream"})

        emesso = []

        async def leggi():
            async for frame in gemini.stream_responses(
                "modello", "low", {"contents": []}, {}, "chiave"
            ):
                emesso.append(frame)

        make_client = httpx.AsyncClient
        with (
            patch.object(gemini, "retry_delay", return_value=0),
            patch.object(gemini.httpx, "AsyncClient", side_effect=lambda **kwargs: make_client(
                transport=httpx.MockTransport(transport), **kwargs,
            )),
        ):
            with self.assertRaises(HTTPException) as caduta:
                asyncio.run(leggi())

        # Un frame e' gia' uscito: chi chiama sta scrivendo la risposta alla persona,
        # quindi il turno non si rifa' da capo e l'errore arriva cosi' com'e'.
        self.assertEqual(len(tentativi), 1)
        self.assertEqual(emesso, [pacchetto])
        self.assertEqual(caduta.exception.status_code, 503)


if __name__ == "__main__":
    unittest.main()
