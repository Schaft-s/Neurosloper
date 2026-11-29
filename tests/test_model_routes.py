"""Per-document routing: real MCP subprocess and offline model-transport fixtures."""

import asyncio
import json
import os
import unittest
from unittest.mock import patch

import httpx
from fastapi.testclient import TestClient

import engine
import web
from bot import Bot
from provider import Endpoint, judges
from routing import ROUTES, model_route
from workspace import document_detector, propose

ENV = {
    "PO_DELU_LOCAL_BASE_URL": "http://127.0.0.1:8010/v1", "PO_DELU_LOCAL_MODEL": "local-search",
    "PO_DELU_LOCAL_VERIFY_MODEL": "local-review", "PO_DELU_LOCAL_REWRITER_MODEL": "local-edit",
    "OPENROUTER_API_KEY": "router-fixture", "PO_DELU_ROUTER_PANEL": "openai/gpt-5.4-mini,google/gemma-4-31b-it",
    "EDITOR_REWRITER_BASE_URL": "https://unselected.invalid", "EDITOR_REWRITER_API_KEY": "unselected",
    "EDITOR_DETECTOR": "baseline", "PO_DELU_BUDGET_DB": "", "PO_DELU_REQUIRE_MODEL_CONSENT": "1",
}
TEXT = "Срок передачи указан в реестре."


class RouteTests(unittest.IsolatedAsyncioTestCase):
    async def test_web_routes_use_selected_hosts_and_real_mcp(self):
        async def run(mode):
            hosts = []
            vote_hosts = []
            rewrite_hosts = []
            def handler(req):
                body = json.loads(req.content)
                model = body["model"]
                host = req.url.host
                expect_router = host == "openrouter.ai"
                self.assertEqual(req.headers.get("Authorization"), "Bearer router-fixture" if expect_router else None)
                hosts.append(host)
                msg = {"role": "assistant", "content": ""}
                if body.get("tools"):
                    tools = [m for m in body["messages"] if m["role"] == "tool"]
                    calls = [("read_blocks", {"start": 0, "count": 1}), ("locate_finding", {
                        "block_id": "0", "quote": TEXT, "pattern": "Пропущен срок", "effect": "Срок не виден.",
                        "normal_explanation": "Адресат может знать срок."})]
                    if len(tools) < len(calls):
                        name, args = calls[len(tools)]
                        msg["tool_calls"] = [{"id": str(len(tools)), "type": "function",
                                              "function": {"name": name, "arguments": json.dumps(args)}}]
                else:
                    packet = json.loads(body["messages"][1]["content"])
                    if "selected" in packet and "style" in packet:
                        rewrite_hosts.append((host, model))
                        answer = {"reason": "Сохраняем исходную формулировку.", "replacements": [], "alternatives": []}
                    elif expect_router:
                        vote_hosts.append((host, model))
                        cid = packet["candidates"][0]["id"]
                        answer = {"votes": [{"id": cid, "decision": "flag", "why": "Проверено по тексту.",
                                             "normal": "Допустимо в реестре.", "ref": "b0.s0", "question": ""}]}
                    elif model == "local-search":
                        answer = {"candidates": [{"id": "U1", "quote": TEXT, "effect": "Не видно срока."}]}
                    else:
                        self.assertEqual(model, "local-review")
                        answer = {"decisions": [{"id": cid, "decision": "flag", "quote": item["quote"],
                                  "normal": "Есть реестр.", "reason": "Не видно срока."}
                                  for cid, item in packet["candidates"].items()]}
                    msg["content"] = json.dumps(answer)
                return httpx.Response(200, json={"model": model, "choices": [{"message": msg}]})

            async def analyze(*args, **kwargs):
                return await engine.analyze(*args, **kwargs, transport=httpx.MockTransport(handler))

            async def edit(job, data, ids):
                return await engine.rewrite(job, data, ids, transport=httpx.MockTransport(handler))

            with TestClient(web.app) as browser, patch("web.analyze", new=analyze), patch("workspace.rewrite", new=edit):
                for allowed in (False, True):
                    r = browser.post("/review", data={"text": TEXT, "analysis_mode": mode, "share_document": allowed})
                    if not allowed:
                        self.assertEqual(r.status_code, 422)
                        self.assertEqual(hosts, [])
                self.assertEqual(r.status_code, 200, r.text)
                job = r.json()
                self.assertEqual(job["model_route"], mode)
                self.assertNotIn("router-fixture", r.text)
                self.assertEqual(len(job["findings"]), 1, job["errors"])
                self.assertTrue(any(t["tool"] == "locate_finding" and t["result"]["accepted"] for t in job["trace"]))
                self.assertEqual(set(hosts), {"local_llm": {"127.0.0.1"}, "openrouter": {"openrouter.ai"},
                                              "hybrid": {"127.0.0.1", "openrouter.ai"}}[mode])
                if mode != "local_llm":
                    self.assertEqual(len(set(vote_hosts)), 2)
                    self.assertTrue(job["verdicts"][0]["quorum_met"])
                edited = browser.post("/rewrite/" + job["token"], json={"ids": [job["findings"][0]["id"]]})
                self.assertEqual(edited.status_code, 200, edited.text)
                self.assertFalse(edited.json()["changes"])
                self.assertTrue(edited.json()["refusals"])
                wanted = ("openrouter.ai", "openai/gpt-5.4-mini") if mode == "openrouter" else ("127.0.0.1", "local-edit")
                self.assertEqual(set(rewrite_hosts), {wanted})
                copy = browser.post("/export/" + edited.json()["token"], json={"ids": []})
                self.assertEqual(copy.content, TEXT.encode())

        with patch.dict(os.environ, ENV):
            for mode in ROUTES:
                with self.subTest(mode=mode):
                    await run(mode)

    async def test_concurrent_followups_keep_route_and_keys(self):
        async def edit(job, data, ids):
            await asyncio.sleep(0)
            writer = Endpoint.role("REWRITER")
            panel, _ = judges("FIDELITY")
            return dict(job, changes=[], selected_spans={}, refusals=[], writer=writer.model, panel=len(panel))

        async def followup(mode):
            job = engine.init_job("demo.txt", TEXT.encode(), "", "", document_detector(mode, True),
                                  engine.settings("voice", "short", "minimal", ""))
            job["model_route"] = mode
            return await propose(job, TEXT.encode(), ["0"], "test")

        with patch.dict(os.environ, ENV), patch("workspace.rewrite", new=edit), patch("workspace.preferences.entries", return_value=[]):
            jobs = await asyncio.gather(*(followup(m) for m in ROUTES))
            self.assertEqual([(j["writer"], j["panel"]) for j in jobs],
                             [("local-edit", 0), ("openai/gpt-5.4-mini", 2), ("local-edit", 2)])
            self.assertEqual(Endpoint.role("REWRITER").base, "https://unselected.invalid")

    async def test_invalid_panel_offline_and_bot_one_document_consent(self):
        async def say(method, **kwargs):
            return {}
        async def analyze(*args, **kwargs):
            return engine.init_job("doc.txt", TEXT.encode(), "", "", kwargs["detector"],
                                   engine.settings("voice", "short", "minimal", "")) | {"backend": "", "summary": ""}
        bot = Bot("fixture", None)
        async def send(text):
            await bot.handle({"chat": {"type": "private", "id": 1}, "text": text})
        with patch.dict(os.environ, ENV), patch.object(bot, "api", new=say), patch("bot.analyze", new=analyze):
            for mode in ROUTES:
                await send("/models " + mode)
                await send(TEXT)
                self.assertEqual(bot.sessions[1]["job"]["model_route"], mode)
                await send(TEXT)
                self.assertFalse(bot.sessions[1]["job"]["document_model_consent"])
            for key, value in (("OPENROUTER_API_KEY", ""), ("PO_DELU_ROUTER_PANEL", "qwen/a-qwen,qwen/b-qwen"),
                               ("EDITOR_DETECTOR", "offline")):
                with patch.dict(os.environ, {key: value}), self.assertRaises(ValueError), model_route("hybrid"):
                    self.fail("invalid configuration accepted")
