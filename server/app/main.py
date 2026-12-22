"""光圈儿工具箱 · 数据中心服务器（FastAPI）。

启动：python -X utf8 -m uvicorn app.main:app --host 127.0.0.1 --port 8790
数据：server/data/photon.db（SQLite，WAL）+ secret.key（AI Key 加密密钥）
"""
from __future__ import annotations

import json
import sqlite3
from contextlib import asynccontextmanager
from datetime import datetime
from typing import Any, Optional

from fastapi import Depends, FastAPI, Header, Request
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse, Response
from pydantic import BaseModel

from . import __version__, ai, config, db, mcp, models, security, tools
from .models import ApiError


@asynccontextmanager
async def _lifespan(_app: FastAPI):
    db.init_db()
    yield


app = FastAPI(title="光圈儿工具箱 · 数据中心", version=__version__, lifespan=_lifespan)

app.add_middleware(
    CORSMiddleware,
    allow_origins=config.CORS_ORIGINS,
    allow_origin_regex=config.CORS_ORIGIN_REGEX,
    allow_credentials=False,
    allow_methods=["*"],
    allow_headers=["*"],
)


@app.exception_handler(ApiError)
async def _api_error_handler(_request: Request, exc: ApiError):
    return JSONResponse(status_code=exc.status_code, content={"error": {"message": exc.message, "code": exc.status_code}})


@app.exception_handler(Exception)
async def _unhandled_handler(_request: Request, exc: Exception):  # pragma: no cover
    return JSONResponse(status_code=500, content={"error": {"message": "服务器内部错误：" + str(exc), "code": 500}})


def get_conn():
    conn = db.connect()
    try:
        yield conn
    finally:
        try:
            conn.close()
        except Exception:
            pass


# ---------------------------------------------------------------------------
# 认证依赖
# ---------------------------------------------------------------------------
def _bearer(authorization: Optional[str]) -> str:
    if not authorization:
        return ""
    parts = authorization.strip().split(None, 1)
    if len(parts) == 2 and parts[0].lower() == "bearer":
        return parts[1].strip()
    return ""


def get_auth(conn: sqlite3.Connection = Depends(get_conn),
             authorization: Optional[str] = Header(default=None)) -> dict:
    token = _bearer(authorization)
    row = models.resolve_token(conn, token) if token else None
    if not row:
        raise ApiError("未登录或令牌无效，请重新登录", 401)
    return {"user_id": row["user_id"], "username": row["username"], "scope": row["scope"],
            "token_id": row["id"], "token_name": row["name"]}


def require_session(auth: dict = Depends(get_auth)) -> dict:
    if auth["scope"] != "session":
        raise ApiError("该操作需要使用登录会话（Agent 令牌无权访问）", 403)
    return auth


def require_write(auth: dict = Depends(get_auth)) -> dict:
    if auth["scope"] not in ("session", "write"):
        raise ApiError("只读令牌不能执行写操作", 403)
    return auth


def _actor(auth: dict) -> str:
    return "manual" if auth["scope"] == "session" else "agent"


# ---------------------------------------------------------------------------
# 基础
# ---------------------------------------------------------------------------
@app.get("/api/health")
def api_health() -> dict:
    return {"status": "ok", "app": "photon-server", "version": __version__,
            "time": datetime.now().isoformat(timespec="seconds")}


# ---------------------------------------------------------------------------
# 认证
# ---------------------------------------------------------------------------
class RegisterBody(BaseModel):
    username: str = ""
    password: str = ""


class LoginBody(BaseModel):
    username: str = ""
    password: str = ""


@app.post("/api/auth/register")
def api_register(body: RegisterBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    try:
        user = models.create_user(conn, body.username, body.password)
    except sqlite3.IntegrityError:
        raise ApiError("该用户名已被注册", 409)
    return {"user": {"id": user["id"], "username": user["username"]}}


@app.post("/api/auth/login")
def api_login(body: LoginBody, conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    user = models.verify_credentials(conn, body.username, body.password)
    tok = models.create_token(conn, user["id"], "登录会话", "session")
    return {"token": tok["token"], "user": {"id": user["id"], "username": user["username"]}}


@app.post("/api/auth/logout")
def api_logout(auth: dict = Depends(get_auth), conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if auth["scope"] == "session":
        conn.execute("UPDATE tokens SET revoked_at=? WHERE id=?", (models.now(), auth["token_id"]))
        conn.commit()
    return {"ok": True}


# ---------------------------------------------------------------------------
# 快照与变更
# ---------------------------------------------------------------------------
@app.get("/api/snapshot")
def api_snapshot(auth: dict = Depends(get_auth), conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return models.snapshot(conn, auth)


@app.get("/api/changes")
def api_changes(limit: int = 30, auth: dict = Depends(get_auth),
                conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"changes": models.list_changes(conn, auth["user_id"], limit)}


@app.post("/api/undo/{seq}")
def api_undo(seq: int, auth: dict = Depends(require_write),
             conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return models.undo_mutation(conn, auth["user_id"], seq)


# ---------------------------------------------------------------------------
# 待办 / 文件夹 / 便签
# ---------------------------------------------------------------------------
class TaskCreateBody(BaseModel):
    title: str = ""
    description: str = ""
    due: str = ""
    folder: Optional[Any] = None
    after: Optional[list] = None
    source: str = "manual"


class TaskPatchBody(BaseModel):
    title: Optional[str] = None
    description: Optional[str] = None
    due: Optional[str] = None
    folder: Optional[Any] = None
    after: Optional[list] = None


@app.post("/api/tasks")
def api_task_add(body: TaskCreateBody, auth: dict = Depends(require_write),
                 conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    task = models.add_task(conn, auth["user_id"], body.title, body.description, body.due,
                           body.folder, body.after, body.source, _actor(auth))
    return {"task": task}


@app.patch("/api/tasks/{task_id}")
def api_task_update(task_id: str, body: TaskPatchBody, auth: dict = Depends(require_write),
                    conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    patch: dict = {}
    for k in ("title", "description", "due", "folder", "after"):
        v = getattr(body, k)
        if v is not None:
            patch[k] = v
    if not patch:
        raise ApiError("没有需要修改的字段")
    return {"task": models.update_task(conn, auth["user_id"], task_id, patch, _actor(auth))}


@app.post("/api/tasks/{task_id}/done")
def api_task_done(task_id: str, auth: dict = Depends(require_write),
                  conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"task": models.set_task_done(conn, auth["user_id"], task_id, True, _actor(auth))}


@app.post("/api/tasks/{task_id}/reopen")
def api_task_reopen(task_id: str, auth: dict = Depends(require_write),
                    conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"task": models.set_task_done(conn, auth["user_id"], task_id, False, _actor(auth))}


@app.delete("/api/tasks/{task_id}")
def api_task_delete(task_id: str, auth: dict = Depends(require_write),
                    conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    models.delete_task(conn, auth["user_id"], task_id, _actor(auth))
    return {"ok": True}


class FolderBody(BaseModel):
    name: str = ""


@app.post("/api/folders")
def api_folder_add(body: FolderBody, auth: dict = Depends(require_write),
                   conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"folder": models.add_folder(conn, auth["user_id"], body.name, _actor(auth))}


@app.delete("/api/folders/{folder_id}")
def api_folder_delete(folder_id: str, auth: dict = Depends(require_write),
                      conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    models.delete_folder(conn, auth["user_id"], folder_id, _actor(auth))
    return {"ok": True}


class NoteBody(BaseModel):
    title: Optional[str] = None
    body: Optional[str] = None


@app.post("/api/notes")
def api_note_add(body: NoteBody, auth: dict = Depends(require_write),
                 conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    n = models.add_note(conn, auth["user_id"], body.title or "", body.body or "", _actor(auth))
    return {"note": n}


@app.patch("/api/notes/{note_id}")
def api_note_update(note_id: str, body: NoteBody, auth: dict = Depends(require_write),
                    conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    patch = {}
    if body.title is not None:
        patch["title"] = body.title
    if body.body is not None:
        patch["body"] = body.body
    if not patch:
        raise ApiError("没有需要修改的字段")
    return {"note": models.update_note(conn, auth["user_id"], note_id, patch, _actor(auth))}


@app.delete("/api/notes/{note_id}")
def api_note_delete(note_id: str, auth: dict = Depends(require_write),
                    conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    models.delete_note(conn, auth["user_id"], note_id, _actor(auth))
    return {"ok": True}


# ---------------------------------------------------------------------------
# 令牌管理（仅登录会话）
# ---------------------------------------------------------------------------
class TokenBody(BaseModel):
    name: str = ""
    scope: str = "write"


@app.get("/api/tokens")
def api_tokens_list(auth: dict = Depends(require_session), conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"tokens": models.list_tokens(conn, auth["user_id"])}


@app.post("/api/tokens")
def api_tokens_create(body: TokenBody, auth: dict = Depends(require_session),
                      conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    if body.scope not in ("read", "write"):
        raise ApiError("scope 只能是 read 或 write")
    tok = models.create_token(conn, auth["user_id"], body.name, body.scope)
    token = tok.pop("token")
    return {"token": token, "token_info": tok}


@app.delete("/api/tokens/{token_id}")
def api_tokens_revoke(token_id: str, auth: dict = Depends(require_session),
                      conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    models.revoke_token(conn, auth["user_id"], token_id, auth["token_id"])
    return {"ok": True}


# ---------------------------------------------------------------------------
# Agent 工具：HTTP `/api/v1/tools`
# ---------------------------------------------------------------------------
def _check_tool_scope(auth: dict, name: str) -> None:
    if name not in tools._TOOL_MAP:
        raise ApiError("未知工具：" + str(name), 404)
    if auth["scope"] == "read" and name not in tools.READ_TOOLS:
        raise ApiError("只读令牌不能调用写工具：" + name, 403)


@app.get("/api/v1/tools")
def api_tools_list(auth: dict = Depends(get_auth)) -> dict:
    defs = tools.tool_definitions()
    if auth["scope"] == "read":
        defs = [t for t in defs if t["name"] in tools.READ_TOOLS]
    return {"tools": defs}


class ToolCallBody(BaseModel):
    arguments: dict = {}


@app.post("/api/v1/tools/{name}")
def api_tools_call(name: str, body: ToolCallBody, auth: dict = Depends(get_auth),
                   conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    _check_tool_scope(auth, name)
    return tools.execute_tool(conn, auth, name, body.arguments, actor="agent")


# ---------------------------------------------------------------------------
# MCP：POST /mcp（JSON-RPC 2.0，Streamable HTTP）
# ---------------------------------------------------------------------------
@app.post("/mcp")
async def mcp_endpoint(request: Request, authorization: Optional[str] = Header(default=None)):
    conn = db.connect()
    try:
        token = _bearer(authorization)
        row = models.resolve_token(conn, token) if token else None
        if not row:
            return JSONResponse(status_code=401, content={"error": {"message": "未授权：请在 Authorization 头提供 Bearer 令牌", "code": 401}})
        auth = {"user_id": row["user_id"], "username": row["username"], "scope": row["scope"],
                "token_id": row["id"], "token_name": row["name"]}
        try:
            raw = await request.body()
            payload = json.loads(raw or b"null")
        except Exception:
            return JSONResponse(status_code=200, content={"jsonrpc": "2.0", "id": None, "error": {"code": -32700, "message": "Parse error"}})

        def _call_error(msg: dict) -> Optional[dict]:
            if not isinstance(msg, dict) or msg.get("method") != "tools/call":
                return None
            params = msg.get("params") or {}
            name = str(params.get("name") or "") if isinstance(params, dict) else ""
            if name not in tools._TOOL_MAP:
                return {"jsonrpc": "2.0", "id": msg.get("id"),
                        "result": {"content": [{"type": "text", "text": "未知工具：" + name}], "isError": True}}
            if auth["scope"] == "read" and name not in tools.READ_TOOLS:
                return {"jsonrpc": "2.0", "id": msg.get("id"),
                        "result": {"content": [{"type": "text", "text": "只读令牌不能调用写工具：" + name}], "isError": True}}
            return None

        if isinstance(payload, list):
            if not payload:
                return JSONResponse(status_code=200, content={"jsonrpc": "2.0", "id": None, "error": {"code": -32600, "message": "Invalid Request"}})
            responses = []
            for msg in payload:
                err = _call_error(msg)
                if err is not None:
                    if msg.get("id") is not None:
                        responses.append(err)
                    continue
                r = mcp.handle_message(conn, auth, msg)
                if r is not None:
                    responses.append(r)
            if not responses:
                return Response(status_code=202)
            return JSONResponse(status_code=200, content=responses)

        if isinstance(payload, dict):
            err = _call_error(payload)
            if err is not None:
                if payload.get("id") is None:
                    return Response(status_code=202)
                return JSONResponse(status_code=200, content=err)
        result = mcp.handle_message(conn, auth, payload)
        if result is None:
            return Response(status_code=202)
        return JSONResponse(status_code=200, content=result)
    finally:
        try:
            conn.close()
        except Exception:
            pass


@app.get("/mcp")
def mcp_get() -> Response:
    # 本服务不提供服务端主动推送的 SSE 流，按 MCP 规范返回 405 让客户端回退到 POST 请求-响应模式
    return Response(status_code=405, headers={"Allow": "POST"})


# ---------------------------------------------------------------------------
# AI 整理
# ---------------------------------------------------------------------------
class AiConfigsBody(BaseModel):
    configs: list = []
    active_id: Optional[str] = None


class AiTestBody(BaseModel):
    id: Optional[str] = None
    provider: Optional[str] = None
    base_url: Optional[str] = None
    api_key: Optional[str] = None
    model: Optional[str] = None
    thinking: Optional[str] = None
    format: Optional[str] = None


class AiJobBody(BaseModel):
    kind: str = "organize"
    text: str = ""
    folder_id: Optional[str] = None
    config_id: Optional[str] = None


class AiRetryBody(BaseModel):
    text: Optional[str] = None


class AiApplyBody(BaseModel):
    selections: list = []


@app.get("/api/ai/providers")
def api_ai_providers() -> dict:
    return {"providers": config.AI_PROVIDERS}


@app.get("/api/ai/configs")
def api_ai_configs(auth: dict = Depends(require_session), conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return ai.list_configs(conn, auth["user_id"])


@app.put("/api/ai/configs")
def api_ai_configs_put(body: AiConfigsBody, auth: dict = Depends(require_session),
                       conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return ai.save_configs(conn, auth["user_id"], {"configs": body.configs, "active_id": body.active_id})


@app.post("/api/ai/test")
def api_ai_test(body: AiTestBody, auth: dict = Depends(require_session),
                conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    try:
        return ai.test_config(conn, auth["user_id"], body.model_dump(exclude_none=True))
    except ai.LlmError as e:
        raise ApiError(e.message, e.status)


@app.get("/api/ai/jobs")
def api_ai_jobs(auth: dict = Depends(get_auth), conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"jobs": ai.list_jobs(conn, auth["user_id"])}


@app.post("/api/ai/jobs")
def api_ai_jobs_create(body: AiJobBody, auth: dict = Depends(require_write),
                       conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"job": ai.create_job(conn, auth["user_id"], body.model_dump())}


@app.get("/api/ai/jobs/{job_id}")
def api_ai_jobs_get(job_id: str, auth: dict = Depends(get_auth),
                    conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"job": ai.get_job(conn, auth["user_id"], job_id)}


@app.post("/api/ai/jobs/{job_id}/retry")
def api_ai_jobs_retry(job_id: str, body: AiRetryBody, auth: dict = Depends(require_write),
                      conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return {"job": ai.retry_job(conn, auth["user_id"], job_id, body.model_dump(exclude_none=True))}


@app.delete("/api/ai/jobs/{job_id}")
def api_ai_jobs_delete(job_id: str, auth: dict = Depends(require_write),
                       conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    ai.delete_job(conn, auth["user_id"], job_id)
    return {"ok": True}


@app.post("/api/ai/jobs/{job_id}/apply")
def api_ai_jobs_apply(job_id: str, body: AiApplyBody, auth: dict = Depends(require_write),
                      conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return ai.apply_job(conn, auth["user_id"], job_id, {"selections": body.selections})


@app.get("/api/ai/usage")
def api_ai_usage(days: int = 30, kind: Optional[str] = None, auth: dict = Depends(get_auth),
                 conn: sqlite3.Connection = Depends(get_conn)) -> dict:
    return ai.usage_report(conn, auth["user_id"], days, kind)
