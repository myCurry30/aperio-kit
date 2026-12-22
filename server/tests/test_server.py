"""Photon Server 单元测试：认证、待办/便签/文件夹、撤销、令牌与权限、HTTP 工具、MCP、AI 配置/整理/应用/用量。

运行：python -m unittest discover -s tests -v（在 server 目录下）
"""
from __future__ import annotations

import json
import os
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, HTTPServer
from pathlib import Path

SERVER_DIR = Path(__file__).resolve().parents[1]
if str(SERVER_DIR) not in sys.path:
    sys.path.insert(0, str(SERVER_DIR))


class _MockAIHandler(BaseHTTPRequestHandler):
    calls: list[dict] = []
    mode: str = "ok"  # ok | bad_json | error | delay

    def log_message(self, *args):  # noqa: D401
        return

    def do_POST(self):  # noqa: N802
        length = int(self.headers.get("Content-Length") or 0)
        raw = self.rfile.read(length) if length else b"{}"
        try:
            body = json.loads(raw.decode("utf-8"))
        except Exception:
            body = {}
        type(self).calls.append({"path": self.path, "headers": dict(self.headers), "body": body})
        if type(self).mode == "delay":
            time.sleep(0.2)
        if type(self).mode == "error":
            self.send_response(401)
            self.send_header("Content-Type", "application/json")
            self.end_headers()
            self.wfile.write(json.dumps({"error": {"message": "invalid api key"}}).encode())
            return
        if self.path.endswith("/responses"):
            text = json.dumps([{"title": "写周报", "description": "", "due": "2026-12-25", "after": []}])
            out = {"output_text": text, "usage": {"input_tokens": 10, "output_tokens": 20, "total_tokens": 30}}
        elif "normal" in raw.decode("utf-8", "ignore") or any(
                m.get("content") == "请回复两个字：正常" for m in (body.get("messages") or [])):
            out = {"choices": [{"message": {"content": "正常"}}],
                   "usage": {"prompt_tokens": 5, "completion_tokens": 2, "total_tokens": 7}}
        elif type(self).mode == "bad_json":
            out = {"choices": [{"message": {"content": "我无法整理，抱歉。"}}], "usage": {}}
        else:
            suggestions = [
                {"title": "把周报发给老王", "description": "本周周报", "due": "2026-12-23T15:00", "after": []},
                {"title": "把发票交给财务", "description": "", "due": "2026-12-24", "after": []},
                {"title": "记一笔报销", "description": "到账后再记", "due": "", "after": [1]},
            ]
            content = "```json\n" + json.dumps(suggestions, ensure_ascii=False) + "\n```"
            out = {"choices": [{"message": {"content": content}}],
                   "usage": {"prompt_tokens": 100, "completion_tokens": 50, "total_tokens": 150}}
        data = json.dumps(out, ensure_ascii=False).encode("utf-8")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(data)))
        self.end_headers()
        self.wfile.write(data)


class ServerTests(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        import uuid
        # 不用 tempfile.mkdtemp：其 0700 ACL 在沙箱下会拦截子目录创建
        base = Path(__file__).resolve().parent / "_tmp"
        base.mkdir(parents=True, exist_ok=True)
        cls.tmp = base / ("t_" + uuid.uuid4().hex[:10])
        cls.tmp.mkdir()
        os.environ["PHOTON_DB_PATH"] = str(cls.tmp / "photon.db")
        cls.mock = HTTPServer(("127.0.0.1", 0), _MockAIHandler)
        cls.mock_port = cls.mock.server_address[1]
        cls.mock_thread = threading.Thread(target=cls.mock.serve_forever, daemon=True)
        cls.mock_thread.start()
        from fastapi.testclient import TestClient
        from app.main import app
        from app import db
        db.init_db()
        cls.client = TestClient(app)
        cls.token = None
        r = cls.client.post("/api/auth/register", json={"username": "alice", "password": "secret1"})
        assert r.status_code == 200, r.text
        r = cls.client.post("/api/auth/login", json={"username": "alice", "password": "secret1"})
        assert r.status_code == 200, r.text
        cls.token = r.json()["token"]

    @classmethod
    def tearDownClass(cls):
        try:
            cls.mock.shutdown()
            cls.mock.server_close()
        except Exception:
            pass
        import shutil
        shutil.rmtree(str(cls.tmp), ignore_errors=True)

    def h(self, token=None):
        return {"Authorization": "Bearer " + (token or self.token)}

    def test_01_health_and_auth_errors(self):
        r = self.client.get("/api/health")
        self.assertEqual(r.status_code, 200)
        self.assertEqual(r.json()["app"], "photon-server")
        r = self.client.post("/api/auth/login", json={"username": "alice", "password": "wrong"})
        self.assertEqual(r.status_code, 401)
        r = self.client.get("/api/snapshot")
        self.assertEqual(r.status_code, 401)
        r = self.client.post("/api/auth/register", json={"username": "alice", "password": "secret1"})
        self.assertEqual(r.status_code, 409)

    def test_02_snapshot_tasks_folders_notes(self):
        r = self.client.post("/api/folders", json={"name": "工作"}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        fid = r.json()["folder"]["id"]
        r = self.client.post("/api/tasks", json={"title": "写周报", "folder": fid, "due": "2026-12-25"}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        tid = r.json()["task"]["id"]
        self.assertEqual(r.json()["task"]["folder_id"], fid)
        r = self.client.post("/api/tasks", json={"title": "发邮件", "after": [tid]}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        tid2 = r.json()["task"]["id"]
        r = self.client.patch("/api/tasks/" + tid2, json={"title": "发邮件给客户"}, headers=self.h())
        self.assertEqual(r.json()["task"]["title"], "发邮件给客户")
        r = self.client.post("/api/tasks/%s/done" % tid, headers=self.h())
        self.assertIsNotNone(r.json()["task"]["done_at"])
        r = self.client.post("/api/tasks/%s/reopen" % tid, headers=self.h())
        self.assertIsNone(r.json()["task"]["done_at"])
        r = self.client.post("/api/notes", json={"title": "灵感", "body": "记得买菜"}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        nid = r.json()["note"]["id"]
        r = self.client.patch("/api/notes/" + nid, json={"body": "记得买牛奶"}, headers=self.h())
        self.assertEqual(r.json()["note"]["body"], "记得买牛奶")
        r = self.client.get("/api/snapshot", headers=self.h())
        snap = r.json()
        self.assertEqual(len(snap["tasks"]), 2)
        self.assertEqual(len(snap["notes"]), 1)
        self.assertEqual(len(snap["folders"]), 1)
        self.assertTrue(any(t["folder_name"] == "工作" for t in snap["tasks"]))
        self.assertGreater(snap["seq"], 0)
        self.assertTrue(any(c["kind"] == "task_add" for c in snap["changes"]))

    def test_03_undo(self):
        r = self.client.post("/api/tasks", json={"title": "临时任务"}, headers=self.h())
        tid = r.json()["task"]["id"]
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        seq = [c for c in snap["changes"] if c["entity_id"] == tid][0]["seq"]
        r = self.client.post("/api/undo/%d" % seq, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        snap2 = self.client.get("/api/snapshot", headers=self.h()).json()
        self.assertFalse(any(t["id"] == tid for t in snap2["tasks"]))
        # 重复撤销
        r = self.client.post("/api/undo/%d" % seq, headers=self.h())
        self.assertEqual(r.status_code, 400)
        # 撤销删除：先删再撤销
        r = self.client.post("/api/tasks", json={"title": "被删任务"}, headers=self.h())
        tid2 = r.json()["task"]["id"]
        self.client.delete("/api/tasks/" + tid2, headers=self.h())
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        del_seq = [c for c in snap["changes"] if c["kind"] == "task_delete" and c["entity_id"] == tid2][0]["seq"]
        r = self.client.post("/api/undo/%d" % del_seq, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        self.assertTrue(any(t["id"] == tid2 and t["title"] == "被删任务" for t in snap["tasks"]))
        # 便签撤销
        r = self.client.post("/api/notes", json={"title": "n1", "body": "b1"}, headers=self.h())
        nid = r.json()["note"]["id"]
        self.client.patch("/api/notes/" + nid, json={"body": "b2"}, headers=self.h())
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        edit_seq = [c for c in snap["changes"] if c["kind"] == "note_edit" and c["entity_id"] == nid][0]["seq"]
        self.client.post("/api/undo/%d" % edit_seq, headers=self.h())
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        note = [n for n in snap["notes"] if n["id"] == nid][0]
        self.assertEqual(note["body"], "b1")

    def test_04_tokens_and_scopes(self):
        r = self.client.post("/api/tokens", json={"name": "只读", "scope": "read"}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        read_tok = r.json()["token"]
        ro_bad = r.json()["token_info"]
        self.assertNotIn("token", ro_bad)
        r = self.client.post("/api/tokens", json={"name": "读写", "scope": "write"}, headers=self.h())
        write_tok = r.json()["token"]
        r = self.client.get("/api/snapshot", headers=self.h(read_tok))
        self.assertEqual(r.status_code, 200)
        r = self.client.post("/api/tasks", json={"title": "x"}, headers=self.h(read_tok))
        self.assertEqual(r.status_code, 403)
        r = self.client.post("/api/v1/tools/list_tasks", json={"arguments": {}}, headers=self.h(read_tok))
        self.assertEqual(r.status_code, 200, r.text)
        r = self.client.post("/api/v1/tools/add_task", json={"arguments": {"title": "x"}}, headers=self.h(read_tok))
        self.assertEqual(r.status_code, 403)
        r = self.client.post("/api/v1/tools/add_task", json={"arguments": {"title": "Agent 加的任务"}}, headers=self.h(write_tok))
        self.assertEqual(r.status_code, 200, r.text)
        self.assertTrue(r.json()["ok"])
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        self.assertTrue(any(t["title"] == "Agent 加的任务" and t["source"] == "agent" for t in snap["tasks"]))
        r = self.client.get("/api/tokens", headers=self.h(read_tok))
        self.assertEqual(r.status_code, 403)
        # 撤销令牌
        tid = [t for t in self.client.get("/api/tokens", headers=self.h()).json()["tokens"] if t["name"] == "只读"][0]["id"]
        r = self.client.delete("/api/tokens/" + tid, headers=self.h())
        self.assertEqual(r.status_code, 200)
        r = self.client.get("/api/snapshot", headers=self.h(read_tok))
        self.assertEqual(r.status_code, 401)

    def test_05_http_tools(self):
        r = self.client.get("/api/v1/tools", headers=self.h())
        names = [t["name"] for t in r.json()["tools"]]
        self.assertIn("add_task", names)
        self.assertIn("list_notes", names)
        r = self.client.post("/api/v1/tools/add_note", json={"arguments": {"title": "Agent 便签", "body": "内容"}}, headers=self.h())
        self.assertTrue(r.json()["ok"])
        r = self.client.post("/api/v1/tools/list_notes", json={"arguments": {}}, headers=self.h())
        self.assertIn("Agent 便签", r.json()["text"])
        r = self.client.post("/api/v1/tools/unknown_tool", json={"arguments": {}}, headers=self.h())
        self.assertEqual(r.status_code, 404)
        r = self.client.post("/api/v1/tools/add_task", json={"arguments": {}}, headers=self.h())
        self.assertEqual(r.status_code, 400)

    def test_06_mcp(self):
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 1, "method": "initialize",
                                           "params": {"protocolVersion": "2025-06-18", "capabilities": {},
                                                      "clientInfo": {"name": "t", "version": "1"}}}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        res = r.json()["result"]
        self.assertIn("protocolVersion", res)
        self.assertIn("tools", res["capabilities"])
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "method": "notifications/initialized"}, headers=self.h())
        self.assertEqual(r.status_code, 202)
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 2, "method": "tools/list"}, headers=self.h())
        tools = r.json()["result"]["tools"]
        self.assertTrue(all("inputSchema" in t for t in tools))
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 3, "method": "tools/call",
                                           "params": {"name": "add_task", "arguments": {"title": "MCP 待办"}}}, headers=self.h())
        body = r.json()["result"]
        self.assertFalse(body["isError"])
        self.assertIn("MCP 待办", body["content"][0]["text"])
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 4, "method": "tools/call",
                                           "params": {"name": "list_tasks", "arguments": {"query": "MCP"}}}, headers=self.h())
        self.assertIn("MCP 待办", r.json()["result"]["content"][0]["text"])
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 5, "method": "tools/call",
                                           "params": {"name": "add_task", "arguments": {}}}, headers=self.h())
        self.assertTrue(r.json()["result"]["isError"])
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 6, "method": "unknown/method"}, headers=self.h())
        self.assertEqual(r.json()["error"]["code"], -32601)
        r = self.client.post("/mcp", content=b"{bad json", headers={**self.h(), "Content-Type": "application/json"})
        self.assertEqual(r.json()["error"]["code"], -32700)
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 7, "method": "tools/list"})
        self.assertEqual(r.status_code, 401)
        # 只读令牌的 MCP 写调用
        ro = self.client.post("/api/tokens", json={"name": "mcp-ro", "scope": "read"}, headers=self.h()).json()["token"]
        r = self.client.post("/mcp", json={"jsonrpc": "2.0", "id": 8, "method": "tools/call",
                                           "params": {"name": "delete_task", "arguments": {"id": "x"}}}, headers=self.h(ro))
        self.assertTrue(r.json()["result"]["isError"])
        self.assertIn("只读", r.json()["result"]["content"][0]["text"])

    def test_07_ai_configs_and_jobs(self):
        base = "http://127.0.0.1:%d" % self.mock_port
        r = self.client.get("/api/ai/providers", headers=self.h())
        self.assertIn("deepseek", r.json()["providers"])
        # 无配置时提交任务 → 400
        r = self.client.post("/api/ai/jobs", json={"text": "明天写周报"}, headers=self.h())
        self.assertEqual(r.status_code, 400)
        r = self.client.put("/api/ai/configs", json={"configs": [
            {"name": "测试模型", "provider": "custom", "base_url": base + "/v1", "model": "mock-chat", "api_key": "sk-test-123456"}
        ], "active_id": None}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        cfg = r.json()["configs"][0]
        self.assertTrue(cfg["has_api_key"])
        self.assertNotIn("sk-test-123456", json.dumps(r.json()))
        self.assertNotIn("api_key_enc", cfg)
        cid = cfg["id"]
        # 测试连接（不带 key，用已保存）
        _MockAIHandler.calls.clear()
        r = self.client.post("/api/ai/test", json={"id": cid}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["reply"], "正常")
        # 提交整理任务
        r = self.client.post("/api/ai/jobs", json={"kind": "organize", "text": "明天下午三点前把周报发给老王；后天前把发票交给财务；报销到账后一周内记一笔。"}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        jid = r.json()["job"]["id"]
        job = None
        for _ in range(60):
            job = self.client.get("/api/ai/jobs/" + jid, headers=self.h()).json()["job"]
            if job["status"] in ("ready", "failed"):
                break
            time.sleep(0.1)
        self.assertEqual(job["status"], "ready", job)
        self.assertEqual(len(job["suggestions"]), 3)
        self.assertEqual(job["suggestions"][2]["after"], [1])
        # 应用：只选 1 和 2，依赖 1；2 的依赖（索引1）不在选中里应被忽略
        r = self.client.post("/api/ai/jobs/%s/apply" % jid, json={"selections": [
            {"index": 0, "title": "把周报发给老王", "after": []},
            {"index": 2, "title": "记一笔报销", "after": [1]},
        ]}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        self.assertEqual(r.json()["created"], 2)
        # 重复应用拒绝
        r = self.client.post("/api/ai/jobs/%s/apply" % jid, json={"selections": [{"index": 0}]}, headers=self.h())
        self.assertEqual(r.status_code, 400)
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        ai_tasks = [t for t in snap["tasks"] if t["source"] == "ai"]
        self.assertEqual(len(ai_tasks), 2)
        self.assertTrue(all(len(t["depends_on"]) == 0 for t in ai_tasks))
        # 撤销应用
        ap_seq = [c for c in snap["changes"] if c["kind"] == "ai_apply"][0]["seq"]
        r = self.client.post("/api/undo/%d" % ap_seq, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        snap = self.client.get("/api/snapshot", headers=self.h()).json()
        self.assertEqual(len([t for t in snap["tasks"] if t["source"] == "ai"]), 0)
        job2 = self.client.get("/api/ai/jobs/" + jid, headers=self.h()).json()["job"]
        self.assertEqual(job2["status"], "ready")
        self.assertIsNone(job2["applied_at"])
        # 用量
        r = self.client.get("/api/ai/usage?days=7", headers=self.h())
        self.assertEqual(r.status_code, 200)
        s = r.json()["summary"]
        self.assertGreaterEqual(s["calls"], 2)
        self.assertGreaterEqual(s["total_tokens"], 150)

    def test_08_ai_failures_and_retry(self):
        base = "http://127.0.0.1:%d" % self.mock_port
        cfg_id = self.client.get("/api/ai/configs", headers=self.h()).json()["configs"][0]["id"]
        _MockAIHandler.mode = "bad_json"
        try:
            r = self.client.post("/api/ai/jobs", json={"text": "整理一下"}, headers=self.h())
            jid = r.json()["job"]["id"]
            job = None
            for _ in range(60):
                job = self.client.get("/api/ai/jobs/" + jid, headers=self.h()).json()["job"]
                if job["status"] in ("ready", "failed"):
                    break
                time.sleep(0.1)
            self.assertEqual(job["status"], "failed")
            self.assertIn("无法解析", job["error"])
            _MockAIHandler.mode = "ok"
            r = self.client.post("/api/ai/jobs/%s/retry" % jid, json={"text": "明天下午把发票交给财务"}, headers=self.h())
            self.assertEqual(r.status_code, 200, r.text)
            for _ in range(60):
                job = self.client.get("/api/ai/jobs/" + jid, headers=self.h()).json()["job"]
                if job["status"] in ("ready", "failed"):
                    break
                time.sleep(0.1)
            self.assertEqual(job["status"], "ready", job)
            # 删除任务
            r = self.client.delete("/api/ai/jobs/" + jid, headers=self.h())
            self.assertEqual(r.status_code, 200)
            self.assertEqual(self.client.get("/api/ai/jobs/" + jid, headers=self.h()).status_code, 404)
        finally:
            _MockAIHandler.mode = "ok"
        # 配置保存：留空密钥沿用、clear 清空
        cfg = self.client.get("/api/ai/configs", headers=self.h()).json()["configs"][0]
        r = self.client.put("/api/ai/configs", json={"configs": [
            {"id": cfg_id, "name": "改名", "provider": cfg["provider"], "base_url": cfg["base_url"], "model": cfg["model"]}
        ], "active_id": cfg_id}, headers=self.h())
        self.assertTrue(r.json()["configs"][0]["has_api_key"])
        self.assertEqual(r.json()["configs"][0]["name"], "改名")
        # 保留 base_url 的测试调用验证密钥未被覆盖
        r = self.client.post("/api/ai/test", json={"id": cfg_id}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)

    def test_09_ai_responses_format(self):
        base = "http://127.0.0.1:%d" % self.mock_port
        r = self.client.put("/api/ai/configs", json={"configs": [
            {"name": "Responses 模型", "provider": "custom", "base_url": base + "/v1", "model": "mock-r",
             "api_key": "sk-r-123456", "format": "responses"}
        ], "active_id": None}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        cid = r.json()["configs"][0]["id"]
        self.client.put("/api/ai/configs", json={"configs": r.json()["configs"] and [
            {"id": c["id"], "name": c["name"], "provider": c["provider"], "base_url": c["base_url"], "model": c["model"],
             "thinking": c["thinking"], "format": c["format"], "vision": c["vision"]} for c in r.json()["configs"]
        ], "active_id": cid}, headers=self.h())
        _MockAIHandler.calls.clear()
        r = self.client.post("/api/ai/jobs", json={"text": "写周报"}, headers=self.h())
        self.assertEqual(r.status_code, 200, r.text)
        jid = r.json()["job"]["id"]
        job = None
        for _ in range(60):
            job = self.client.get("/api/ai/jobs/" + jid, headers=self.h()).json()["job"]
            if job["status"] in ("ready", "failed"):
                break
            time.sleep(0.1)
        self.assertEqual(job["status"], "ready", job)
        self.assertEqual(job["suggestions"][0]["title"], "写周报")
        self.assertTrue(any(c["path"].endswith("/responses") for c in _MockAIHandler.calls))


if __name__ == "__main__":
    unittest.main()
