"""AI 整理：模型配置、模型调用（OpenAI 兼容）、整理任务队列与建议应用、调用用量。"""
from __future__ import annotations

import json
import re
import secrets
import sqlite3
import threading
import time
from datetime import datetime
from typing import Any, Optional

import requests

from . import config, db, models, security
from .models import ApiError, new_id, now

PROVIDERS = config.AI_PROVIDERS

SYSTEM_PROMPT = (
    "你是一名严谨的个人事务助理。请把用户随手写下的一段话整理成清晰、可执行的待办事项。\n"
    "要求：\n"
    "1. 只依据用户提供的内容，不要编造不存在的事件、人名或日期。\n"
    "2. 每一条待办包含 title（简短动宾短语，不超过 40 字）、description（可选补充说明）、"
    "due（截止时间，格式 YYYY-MM-DD 或 YYYY-MM-DDTHH:MM，用户没有提到时间时为空白字符串）、"
    "after（前置依赖数组，填其他待办在本次结果中的 0 起始序号；没有依赖时为 []）。\n"
    "3. 只输出一个 JSON 数组，不要输出任何解释、Markdown 代码围栏或多余文字。\n"
    "4. 如果原文本身是多条待办，逐条列出；如果原文只有一件事，也整理成一条。\n"
    "示例输出：[{\"title\":\"把周报发给老王\",\"description\":\"\",\"due\":\"2026-12-23T15:00\",\"after\":[]}]"
)


# ---------------------------------------------------------------------------
# 配置 CRUD
# ---------------------------------------------------------------------------
def _cfg_public(row: dict) -> dict:
    has_key = bool(row.get("api_key_enc"))
    return {
        "id": row["id"],
        "name": row["name"],
        "provider": row["provider"],
        "base_url": row["base_url"],
        "model": row["model"],
        "thinking": row.get("thinking") or "off",
        "format": row.get("format") or "chat",
        "vision": bool(row.get("vision")),
        "has_api_key": has_key,
        "api_key_masked": security.mask_secret(security.decrypt_secret(row.get("api_key_enc") or "")) if has_key else "",
        "is_active": bool(row.get("is_active")),
        "created_at": row["created_at"],
        "updated_at": row["updated_at"],
    }


def _cfg_rows(conn: sqlite3.Connection, user_id: str) -> list[dict]:
    rows = conn.execute("SELECT * FROM ai_configs WHERE user_id=? ORDER BY created_at ASC", (user_id,)).fetchall()
    return [dict(r) for r in rows]


def list_configs(conn: sqlite3.Connection, user_id: str) -> dict:
    rows = _cfg_rows(conn, user_id)
    active = next((r["id"] for r in rows if r["is_active"]), None)
    return {"configs": [_cfg_public(r) for r in rows], "active_id": active, "providers": PROVIDERS}


def _clean_text(value: Any, limit: int = 500) -> str:
    return str(value or "").strip()[:limit]


def _validate_config_input(item: dict) -> dict:
    provider = _clean_text(item.get("provider") or "custom", 32).lower()
    if provider not in PROVIDERS:
        provider = "custom"
    defs = PROVIDERS.get(provider, {})
    out = {
        "name": _clean_text(item.get("name"), 60) or defs.get("name") or "自定义",
        "provider": provider,
        "base_url": _clean_text(item.get("base_url"), 500) or defs.get("base_url", ""),
        "model": _clean_text(item.get("model"), 120) or defs.get("model", ""),
        "thinking": item.get("thinking") if item.get("thinking") in ("off", "low", "high") else "off",
        "format": item.get("format") if item.get("format") in ("chat", "responses") else "chat",
        "vision": bool(item.get("vision")),
    }
    if not out["base_url"]:
        raise ApiError("配置「" + out["name"] + "」缺少接口地址（Base URL）")
    if not out["model"]:
        raise ApiError("配置「" + out["name"] + "」缺少模型名称")
    return out


def save_configs(conn: sqlite3.Connection, user_id: str, payload: dict) -> dict:
    items = payload.get("configs")
    if not isinstance(items, list):
        raise ApiError("configs 需为数组")
    if len(items) > 20:
        raise ApiError("最多保存 20 套模型配置")
    existing = {r["id"]: r for r in _cfg_rows(conn, user_id)}
    keep_ids: set[str] = set()
    ts = now()
    with conn:
        for raw in items:
            if not isinstance(raw, dict):
                continue
            data = _validate_config_input(raw)
            cid = raw.get("id") if isinstance(raw.get("id"), str) else None
            cur = existing.get(cid) if cid else None
            key_plain = str(raw.get("api_key") or "").strip()
            clear_key = bool(raw.get("clear_api_key"))
            if cur:
                key_enc = "" if clear_key else (security.encrypt_secret(key_plain) if key_plain else cur["api_key_enc"])
                conn.execute(
                    "UPDATE ai_configs SET name=?, provider=?, base_url=?, model=?, thinking=?, format=?, vision=?, "
                    "api_key_enc=?, is_active=0, updated_at=? WHERE id=? AND user_id=?",
                    (data["name"], data["provider"], data["base_url"], data["model"], data["thinking"],
                     data["format"], int(data["vision"]), key_enc, ts, cid, user_id),
                )
                keep_ids.add(cid)
            else:
                nid = cid if cid and cid not in existing else new_id("c")
                key_enc = "" if clear_key else security.encrypt_secret(key_plain)
                conn.execute(
                    "INSERT INTO ai_configs(id, user_id, name, provider, base_url, model, thinking, format, vision, "
                    "api_key_enc, is_active, created_at, updated_at) VALUES(?,?,?,?,?,?,?,?,?,?,0,?,?)",
                    (nid, user_id, data["name"], data["provider"], data["base_url"], data["model"],
                     data["thinking"], data["format"], int(data["vision"]), key_enc, ts, ts),
                )
                keep_ids.add(nid)
        for cid in list(existing.keys()):
            if cid not in keep_ids:
                conn.execute("DELETE FROM ai_configs WHERE id=? AND user_id=?", (cid, user_id))
        active_id = payload.get("active_id")
        if active_id is not None and str(active_id) not in keep_ids:
            active_id = None
        if active_id is None:
            # 沿用当前激活项，若被删则回退到第一项
            old_active = next((r["id"] for r in existing.values() if r["is_active"] and r["id"] in keep_ids), None)
            if old_active:
                active_id = old_active
            elif keep_ids:
                active_id = next(iter(k for k in keep_ids))
        conn.execute("UPDATE ai_configs SET is_active=0 WHERE user_id=?", (user_id,))
        if active_id:
            conn.execute("UPDATE ai_configs SET is_active=1 WHERE id=? AND user_id=?", (active_id, user_id))
    return list_configs(conn, user_id)


def get_active_config(conn: sqlite3.Connection, user_id: str) -> Optional[dict]:
    row = conn.execute("SELECT * FROM ai_configs WHERE user_id=? AND is_active=1", (user_id,)).fetchone()
    if not row:
        row = conn.execute("SELECT * FROM ai_configs WHERE user_id=? ORDER BY created_at ASC LIMIT 1", (user_id,)).fetchone()
    return dict(row) if row else None


# ---------------------------------------------------------------------------
# 模型调用
# ---------------------------------------------------------------------------
class LlmError(Exception):
    def __init__(self, message: str, status: int = 400):
        super().__init__(message)
        self.message = message
        self.status = status


def _endpoint(base_url: str, fmt: str) -> str:
    url = (base_url or "").strip().rstrip("/")
    if not url:
        raise LlmError("尚未配置模型接口地址（Base URL）")
    if fmt == "responses":
        if url.endswith("/responses"):
            return url
        return url + "/responses"
    if url.endswith("/chat/completions"):
        return url
    return url + "/chat/completions"


def _extract_error(resp: requests.Response) -> str:
    detail = ""
    try:
        data = resp.json()
        err = data.get("error")
        if isinstance(err, dict):
            detail = str(err.get("message") or err.get("code") or "")
        elif err:
            detail = str(err)
        if not detail:
            detail = str(data.get("message") or data.get("detail") or "")
    except Exception:
        detail = (resp.text or "")[:200]
    return detail or "无详细信息"


def _usage_from(data: dict) -> dict:
    u = data.get("usage") or {}
    prompt = int(u.get("prompt_tokens") or u.get("input_tokens") or 0)
    completion = int(u.get("completion_tokens") or u.get("output_tokens") or 0)
    total = int(u.get("total_tokens") or (prompt + completion))
    return {"prompt_tokens": prompt, "completion_tokens": completion, "total_tokens": total}


def call_model(base_url: str, api_key: str, model: str, messages: list[dict], *,
               fmt: str = "chat", thinking: str = "off", max_tokens: int = 1200,
               temperature: float = 0.2, timeout: int = 60,
               session: Optional[requests.Session] = None) -> tuple[str, dict, int]:
    """调用 OpenAI 兼容接口，返回 (文本, usage, 耗时毫秒)。"""
    if not api_key:
        raise LlmError("尚未配置模型 API Key，请在设置 → AI 整理中填写")
    if not model:
        raise LlmError("尚未配置模型名称")
    url = _endpoint(base_url, fmt)
    headers = {"Authorization": "Bearer " + api_key, "Content-Type": "application/json"}
    if fmt == "responses":
        body: dict[str, Any] = {
            "model": model,
            "input": [{"role": m["role"], "content": m["content"]} for m in messages],
            "max_output_tokens": int(max_tokens),
        }
        if thinking and thinking != "off":
            body["reasoning"] = {"effort": thinking}
    else:
        body = {
            "model": model,
            "messages": messages,
            "temperature": float(temperature),
            "max_tokens": int(max_tokens),
            "stream": False,
        }
        if thinking and thinking != "off":
            body["reasoning_effort"] = thinking
    http = session or requests
    start = time.time()
    try:
        resp = http.post(url, headers=headers, json=body, timeout=timeout)
    except requests.Timeout:
        raise LlmError("模型接口超时（{} 秒），请检查网络或稍后重试".format(timeout), 504)
    except requests.RequestException as e:
        raise LlmError("无法连接模型接口：" + str(e), 502)
    latency_ms = int((time.time() - start) * 1000)
    if resp.status_code >= 400:
        raise LlmError("模型接口返回错误（HTTP {}）：{}".format(resp.status_code, _extract_error(resp)), 502)
    try:
        data = resp.json()
    except Exception:
        raise LlmError("模型接口返回的不是 JSON", 502)
    if not isinstance(data, dict):
        raise LlmError("模型接口响应格式不符合规范", 502)
    if fmt == "responses":
        text = ""
        if isinstance(data.get("output_text"), str):
            text = data["output_text"]
        if not text:
            parts: list[str] = []
            for item in data.get("output") or []:
                if not isinstance(item, dict):
                    continue
                for c in item.get("content") or []:
                    if isinstance(c, dict) and isinstance(c.get("text"), str):
                        parts.append(c["text"])
            text = "".join(parts)
    else:
        try:
            content = data["choices"][0]["message"]["content"]
        except Exception:
            raise LlmError("模型接口响应格式不符合 OpenAI 兼容规范（缺少 choices[0].message.content）", 502)
        if isinstance(content, list):
            text = "".join(str(p.get("text", "")) for p in content if isinstance(p, dict))
        else:
            text = content or ""
    if not isinstance(text, str) or not text.strip():
        raise LlmError("模型返回了空内容", 502)
    return text.strip(), _usage_from(data), latency_ms


def _record_usage(conn: sqlite3.Connection, user_id: str, *, job_id: Optional[str], kind: str,
                  provider: str, model: str, usage: dict, latency_ms: int, status: str = "ok",
                  error: Optional[str] = None) -> None:
    try:
        with conn:
            conn.execute(
                "INSERT INTO ai_usage(user_id, job_id, kind, provider, model, prompt_tokens, completion_tokens, "
                "total_tokens, latency_ms, status, error, created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?,?)",
                (user_id, job_id, kind, provider, model, int(usage.get("prompt_tokens") or 0),
                 int(usage.get("completion_tokens") or 0), int(usage.get("total_tokens") or 0),
                 int(latency_ms), status, error, now()),
            )
    except Exception:
        pass


def test_config(conn: sqlite3.Connection, user_id: str, payload: dict) -> dict:
    base: dict = {}
    if payload.get("id"):
        row = conn.execute("SELECT * FROM ai_configs WHERE id=? AND user_id=?", (str(payload["id"]), user_id)).fetchone()
        if not row:
            raise ApiError("模型配置不存在", 404)
        base = dict(row)
    provider = str(payload.get("provider") or base.get("provider") or "custom").lower()
    if provider not in PROVIDERS:
        provider = "custom"
    defs = PROVIDERS.get(provider, {})
    base_url = str(payload.get("base_url") or base.get("base_url") or defs.get("base_url", "")).strip()
    model = str(payload.get("model") or base.get("model") or defs.get("model", "")).strip()
    fmt = payload.get("format") or base.get("format") or "chat"
    thinking = payload.get("thinking") or base.get("thinking") or "off"
    api_key = str(payload.get("api_key") or "").strip()
    if not api_key and base.get("api_key_enc"):
        api_key = security.decrypt_secret(base["api_key_enc"])
    if not api_key:
        raise ApiError("请填写 API Key")
    if not base_url:
        raise ApiError("请填写接口地址（Base URL）")
    if not model:
        raise ApiError("请填写模型名称")
    messages = [{"role": "user", "content": "请回复两个字：正常"}]
    start = time.time()
    try:
        text, usage, latency_ms = call_model(base_url, api_key, model, messages, fmt=fmt, thinking=thinking,
                                             max_tokens=64, timeout=30)
    except LlmError as e:
        latency_ms = int((time.time() - start) * 1000)
        _record_usage(conn, user_id, job_id=None, kind="test", provider=provider, model=model, usage={},
                      latency_ms=latency_ms, status="failed", error=e.message)
        raise ApiError(e.message, e.status)
    _record_usage(conn, user_id, job_id=None, kind="test", provider=provider, model=model, usage=usage,
                  latency_ms=latency_ms, status="ok")
    return {"ok": True, "reply": text[:120], "usage": usage, "latency_ms": latency_ms}


# ---------------------------------------------------------------------------
# 建议解析
# ---------------------------------------------------------------------------
def parse_suggestions(raw_text: str) -> list[dict]:
    text = (raw_text or "").strip()
    # 去掉 Markdown 代码围栏
    text = re.sub(r"^```[a-zA-Z0-9_-]*\s*", "", text)
    text = re.sub(r"\s*```\s*$", "", text).strip()
    data = None
    try:
        data = json.loads(text)
    except Exception:
        start = text.find("[")
        end = text.rfind("]")
        if start >= 0 and end > start:
            try:
                data = json.loads(text[start:end + 1])
            except Exception:
                data = None
        if data is None:
            # 尝试单个对象
            s2 = text.find("{")
            e2 = text.rfind("}")
            if s2 >= 0 and e2 > s2:
                try:
                    obj = json.loads(text[s2:e2 + 1])
                    data = obj if isinstance(obj, list) else [obj]
                except Exception:
                    data = None
    if isinstance(data, dict):
        if isinstance(data.get("suggestions"), list):
            data = data["suggestions"]
        elif isinstance(data.get("tasks"), list):
            data = data["tasks"]
        elif data.get("title"):
            data = [data]
        else:
            data = None
    if not isinstance(data, list) or not data:
        raise LlmError("模型返回内容无法解析为待办建议，请重试或换个说法")
    out: list[dict] = []
    for item in data[:50]:
        if isinstance(item, str):
            item = {"title": item}
        if not isinstance(item, dict):
            continue
        title = str(item.get("title") or item.get("name") or "").strip()
        if not title:
            continue
        desc = str(item.get("description") or item.get("desc") or item.get("detail") or "").strip()
        due = str(item.get("due") or item.get("due_date") or item.get("deadline") or "").strip()
        after_raw = item.get("after")
        if after_raw is None:
            after_raw = item.get("depends_on")
        if after_raw is None:
            after_raw = item.get("depends")
        after: list[int] = []
        if isinstance(after_raw, list):
            for a in after_raw:
                if isinstance(a, bool):
                    continue
                try:
                    n = int(a)
                except (TypeError, ValueError):
                    continue
                if n >= 0 and n not in after and n != len(out):
                    after.append(n)
        out.append({
            "index": len(out),
            "title": title[:200],
            "description": desc[:2000],
            "due": due[:40],
            "after": after,
        })
    if not out:
        raise LlmError("模型返回的建议里没有有效的待办标题，请重试")
    # 清理越界依赖
    n = len(out)
    for item in out:
        item["after"] = [a for a in item["after"] if 0 <= a < n and a != item["index"]]
    return out


def _build_user_prompt(text: str) -> str:
    now_dt = datetime.now()
    weekdays = ["周一", "周二", "周三", "周四", "周五", "周六", "周日"]
    return (
        "当前时间：{date}（{week}）{time}。\n"
        "请把下面这段话整理成待办 JSON 数组：\n"
        "-----\n{text}\n-----"
    ).format(date=now_dt.strftime("%Y-%m-%d"), week=weekdays[now_dt.weekday()],
             time=now_dt.strftime("%H:%M"), text=text)


# ---------------------------------------------------------------------------
# 任务（jobs）
# ---------------------------------------------------------------------------
def _job_public(row: dict) -> dict:
    d = {
        "id": row["id"],
        "kind": row["kind"],
        "text": row["text"],
        "folder_id": row["folder_id"],
        "folder_name": row.get("folder_name") or "",
        "status": row["status"],
        "error": row.get("error"),
        "model": row.get("model"),
        "created_at": row["created_at"],
        "started_at": row.get("started_at"),
        "finished_at": row.get("finished_at"),
        "applied_at": row.get("applied_at"),
        "applied_count": row.get("applied_count"),
    }
    if row.get("result_json"):
        try:
            d["suggestions"] = json.loads(row["result_json"])
        except Exception:
            d["suggestions"] = []
    else:
        d["suggestions"] = []
    return d


def _get_job_row(conn: sqlite3.Connection, user_id: str, job_id: str) -> Optional[dict]:
    row = conn.execute(
        "SELECT j.*, f.name AS folder_name FROM ai_jobs j LEFT JOIN folders f ON f.id = j.folder_id "
        "WHERE j.id=? AND j.user_id=?", (job_id, user_id)).fetchone()
    return dict(row) if row else None


def list_jobs(conn: sqlite3.Connection, user_id: str, limit: int = 30) -> list[dict]:
    rows = conn.execute(
        "SELECT j.*, f.name AS folder_name FROM ai_jobs j LEFT JOIN folders f ON f.id = j.folder_id "
        "WHERE j.user_id=? ORDER BY j.created_at DESC LIMIT ?", (user_id, max(1, min(limit, 100)))).fetchall()
    return [_job_public(dict(r)) for r in rows]


def get_job(conn: sqlite3.Connection, user_id: str, job_id: str) -> dict:
    row = _get_job_row(conn, user_id, job_id)
    if not row:
        raise ApiError("AI 任务不存在", 404)
    return _job_public(row)


def create_job(conn: sqlite3.Connection, user_id: str, payload: dict) -> dict:
    text = str(payload.get("text") or "").strip()
    if not text:
        raise ApiError("请提供要整理的内容")
    if len(text) > 20000:
        raise ApiError("输入内容过长（最多 20000 字）")
    kind = str(payload.get("kind") or "organize")
    if kind != "organize":
        raise ApiError("暂只支持 organize（整理待办）")
    config_id = payload.get("config_id")
    if config_id:
        row = conn.execute("SELECT * FROM ai_configs WHERE id=? AND user_id=?", (str(config_id), user_id)).fetchone()
        if not row:
            raise ApiError("指定的模型配置不存在", 404)
        cfg = dict(row)
    else:
        cfg = get_active_config(conn, user_id)
    if not cfg:
        raise ApiError("尚未配置 AI 模型：请到「设置 → AI 整理」添加配置并填写 API Key")
    if not cfg.get("api_key_enc"):
        raise ApiError("模型配置「" + cfg.get("name", "") + "」还没有填写 API Key，请到「设置 → AI 整理」补全")
    folder_id = payload.get("folder_id") or None
    folder_name = None
    if folder_id:
        frow = conn.execute("SELECT * FROM folders WHERE id=? AND user_id=?", (str(folder_id), user_id)).fetchone()
        if not frow:
            raise ApiError("文件夹不存在", 404)
        folder_id = frow["id"]
        folder_name = frow["name"]
    jid = new_id("j")
    run_token = secrets.token_hex(8)
    ts = now()
    with conn:
        conn.execute(
            "INSERT INTO ai_jobs(id, user_id, kind, text, folder_id, folder_name, status, model, config_id, run_token, "
            "created_at) VALUES(?,?,?,?,?,?,?,?,?,?,?)",
            (jid, user_id, kind, text, folder_id, folder_name, "waiting", cfg.get("model"), cfg["id"], run_token, ts),
        )
    row = _get_job_row(conn, user_id, jid)
    _spawn_worker(user_id, jid, run_token)
    return _job_public(row) if row else {}


def retry_job(conn: sqlite3.Connection, user_id: str, job_id: str, payload: dict) -> dict:
    row = _get_job_row(conn, user_id, job_id)
    if not row:
        raise ApiError("AI 任务不存在", 404)
    if row["status"] in ("waiting", "running"):
        raise ApiError("该任务正在处理中，请稍候")
    if row.get("applied_at"):
        raise ApiError("该任务已经应用，无法重试")
    new_text = str((payload or {}).get("text") or "").strip()
    text = new_text[:20000] if new_text else row["text"]
    cfg = get_active_config(conn, user_id)
    if not cfg or not cfg.get("api_key_enc"):
        raise ApiError("尚未配置可用的 AI 模型，请先到「设置 → AI 整理」填写 API Key")
    run_token = secrets.token_hex(8)
    with conn:
        conn.execute(
            "UPDATE ai_jobs SET text=?, status='waiting', error=NULL, result_json=NULL, model=?, config_id=?, "
            "run_token=?, started_at=NULL, finished_at=NULL WHERE id=? AND user_id=?",
            (text, cfg.get("model"), cfg["id"], run_token, job_id, user_id),
        )
    _spawn_worker(user_id, job_id, run_token)
    return get_job(conn, user_id, job_id)


def delete_job(conn: sqlite3.Connection, user_id: str, job_id: str) -> None:
    row = _get_job_row(conn, user_id, job_id)
    if not row:
        raise ApiError("AI 任务不存在", 404)
    with conn:
        conn.execute("DELETE FROM ai_jobs WHERE id=? AND user_id=?", (job_id, user_id))


def _spawn_worker(user_id: str, job_id: str, run_token: str) -> None:
    t = threading.Thread(target=_work, args=(user_id, job_id, run_token), name="ai-job-" + job_id, daemon=True)
    t.start()


def _work(user_id: str, job_id: str, run_token: str) -> None:
    conn = db.connect()
    started = False
    cfg: Optional[dict] = None
    try:
        row = conn.execute("SELECT * FROM ai_jobs WHERE id=? AND user_id=?", (job_id, user_id)).fetchone()
        if not row or row["run_token"] != run_token:
            return
        row = dict(row)
        cfg_row = conn.execute("SELECT * FROM ai_configs WHERE id=? AND user_id=?", (row.get("config_id"), user_id)).fetchone()
        if not cfg_row:
            cfg_row = conn.execute("SELECT * FROM ai_configs WHERE user_id=? AND is_active=1", (user_id,)).fetchone()
        cfg = dict(cfg_row) if cfg_row else None
        ts = now()
        conn.execute("UPDATE ai_jobs SET status='running', started_at=? WHERE id=? AND run_token=?", (ts, job_id, run_token))
        conn.commit()
        started = True
        if not cfg:
            raise LlmError("尚未配置 AI 模型，请到「设置 → AI 整理」添加配置")
        api_key = security.decrypt_secret(cfg.get("api_key_enc") or "")
        messages = [
            {"role": "system", "content": SYSTEM_PROMPT},
            {"role": "user", "content": _build_user_prompt(row["text"])},
        ]
        text, usage, latency_ms = call_model(
            cfg["base_url"], api_key, cfg["model"], messages, fmt=cfg.get("format") or "chat",
            thinking=cfg.get("thinking") or "off", max_tokens=1500, temperature=0.2, timeout=60,
        )
        suggestions = parse_suggestions(text)
        # 任务可能已被删除或被重试替换
        cur = conn.execute("SELECT run_token FROM ai_jobs WHERE id=?", (job_id,)).fetchone()
        if not cur or cur["run_token"] != run_token:
            _record_usage(conn, user_id, job_id=job_id, kind="organize", provider=cfg.get("provider", ""),
                          model=cfg.get("model", ""), usage=usage, latency_ms=latency_ms, status="ok")
            return
        conn.execute(
            "UPDATE ai_jobs SET status='ready', result_json=?, finished_at=?, error=NULL WHERE id=? AND run_token=?",
            (json.dumps(suggestions, ensure_ascii=False), now(), job_id, run_token),
        )
        conn.commit()
        _record_usage(conn, user_id, job_id=job_id, kind="organize", provider=cfg.get("provider", ""),
                      model=cfg.get("model", ""), usage=usage, latency_ms=latency_ms, status="ok")
    except LlmError as e:
        _fail_job(conn, job_id, run_token, e.message, started)
        if cfg:
            _record_usage(conn, user_id, job_id=job_id, kind="organize", provider=cfg.get("provider", ""),
                          model=cfg.get("model", ""), usage={}, latency_ms=0, status="failed", error=e.message)
    except Exception as e:  # noqa: BLE001
        _fail_job(conn, job_id, run_token, "AI 整理失败：" + str(e), started)
    finally:
        try:
            conn.close()
        except Exception:
            pass


def _fail_job(conn: sqlite3.Connection, job_id: str, run_token: str, message: str, started: bool) -> None:
    try:
        conn.execute(
            "UPDATE ai_jobs SET status='failed', error=?, finished_at=? WHERE id=? AND run_token=?",
            (message, now(), job_id, run_token),
        )
        conn.commit()
    except Exception:
        pass


def _topo_sort(items: list[dict]) -> list[dict]:
    """按 after 依赖对选中的建议做拓扑排序；有环时抛出 ApiError。"""
    by_index = {it["index"]: it for it in items}
    result: list[dict] = []
    state: dict[int, int] = {}  # 0 未访问 1 访问中 2 完成

    def visit(idx: int, stack: list[int]) -> None:
        st = state.get(idx, 0)
        if st == 2:
            return
        if st == 1:
            raise ApiError("建议中的依赖关系存在循环，无法应用")
        state[idx] = 1
        item = by_index[idx]
        for dep in item.get("after") or []:
            if dep in by_index:
                visit(dep, stack + [idx])
        state[idx] = 2
        result.append(item)

    for it in items:
        visit(it["index"], [])
    return result


def apply_job(conn: sqlite3.Connection, user_id: str, job_id: str, payload: dict) -> dict:
    row = _get_job_row(conn, user_id, job_id)
    if not row:
        raise ApiError("AI 任务不存在", 404)
    if row.get("applied_at"):
        raise ApiError("该任务已经应用过，不能重复应用")
    if row["status"] != "ready":
        raise ApiError("该任务尚未整理完成，无法应用")
    suggestions = []
    try:
        suggestions = json.loads(row.get("result_json") or "[]")
    except Exception:
        suggestions = []
    if not isinstance(suggestions, list) or not suggestions:
        raise ApiError("该任务没有可用的建议")
    by_index = {int(s.get("index", i)): s for i, s in enumerate(suggestions)}
    raw_sel = payload.get("selections")
    if not isinstance(raw_sel, list) or not raw_sel:
        raise ApiError("请至少选择一条要添加的待办")
    selected: list[dict] = []
    seen: set[int] = set()
    for raw in raw_sel:
        if not isinstance(raw, dict):
            continue
        try:
            idx = int(raw.get("index"))
        except (TypeError, ValueError):
            raise ApiError("selections 缺少有效的 index")
        if idx not in by_index:
            raise ApiError("建议序号不存在：" + str(idx))
        if idx in seen:
            continue
        seen.add(idx)
        sugg = by_index[idx]
        title = str(raw.get("title") if raw.get("title") is not None else sugg.get("title") or "").strip()
        if not title:
            continue
        if len(title) > 300:
            raise ApiError("待办标题过长（最多 300 字）")
        desc = raw.get("description") if raw.get("description") is not None else sugg.get("description", "")
        due = raw.get("due") if raw.get("due") is not None else sugg.get("due", "")
        after_raw = raw.get("after") if raw.get("after") is not None else sugg.get("after", [])
        after: list[int] = []
        if isinstance(after_raw, list):
            for a in after_raw:
                try:
                    n = int(a)
                except (TypeError, ValueError):
                    continue
                if n in seen and n != idx and n not in after:
                    after.append(n)
        selected.append({"index": idx, "title": title[:300], "description": str(desc or "")[:4000],
                         "due": str(due or "")[:60], "after": after})
    if not selected:
        raise ApiError("选中的建议里没有有效的待办标题")
    # 只保留指向已勾选条目的依赖
    selected_idx = {it["index"] for it in selected}
    for it in selected:
        it["after"] = [a for a in it["after"] if a in selected_idx and a != it["index"]]
    ordered = _topo_sort(selected)
    folder_id = row.get("folder_id")
    ts = now()
    created_ids: list[str] = []
    id_map: dict[int, str] = {}
    try:
        with conn:
            for it in ordered:
                tid = new_id("t")
                id_map[it["index"]] = tid
                conn.execute(
                    "INSERT INTO tasks(id, user_id, title, description, due, folder_id, done_at, created_at, updated_at, source) "
                    "VALUES(?,?,?,?,?,?,NULL,?,?,?)",
                    (tid, user_id, it["title"], it["description"], it["due"], folder_id, ts, ts, "ai"),
                )
                for a in it["after"]:
                    dep_id = id_map.get(a)
                    if dep_id:
                        conn.execute("INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES(?,?)", (tid, dep_id))
                created_ids.append(tid)
            seq = models.record_mutation(
                conn, user_id, "ai_apply", "task", job_id, None,
                {"job_id": job_id, "task_ids": created_ids},
                "应用 AI 整理建议，新增 {} 条待办".format(len(created_ids)), "ai",
            )
            conn.execute("UPDATE ai_jobs SET applied_at=?, applied_count=? WHERE id=? AND user_id=?",
                         (ts, len(created_ids), job_id, user_id))
    except sqlite3.Error as e:
        raise ApiError("应用建议失败：" + str(e), 500)
    return {"ok": True, "created": len(created_ids), "task_ids": created_ids, "seq": seq}


# ---------------------------------------------------------------------------
# 用量
# ---------------------------------------------------------------------------
def usage_report(conn: sqlite3.Connection, user_id: str, days: int = 30, kind: Optional[str] = None) -> dict:
    days = max(1, min(int(days or 30), 365))
    since = now() - days * 86400
    sql = "SELECT * FROM ai_usage WHERE user_id=? AND created_at>=?"
    params: list[Any] = [user_id, since]
    if kind:
        sql += " AND kind=?"
        params.append(kind)
    sql += " ORDER BY created_at DESC LIMIT 200"
    rows = [dict(r) for r in conn.execute(sql, params).fetchall()]
    calls = len(rows)
    ok_rows = [r for r in rows if r.get("status") == "ok"]
    failed = sum(1 for r in rows if r.get("status") != "ok")
    prompt = sum(int(r.get("prompt_tokens") or 0) for r in rows)
    completion = sum(int(r.get("completion_tokens") or 0) for r in rows)
    total = sum(int(r.get("total_tokens") or 0) for r in rows)
    lat = [int(r.get("latency_ms") or 0) for r in ok_rows]
    summary = {
        "calls": calls,
        "success": len(ok_rows),
        "failed": failed,
        "prompt_tokens": prompt,
        "completion_tokens": completion,
        "total_tokens": total,
        "avg_latency_ms": int(sum(lat) / len(lat)) if lat else 0,
    }
    items = []
    for r in rows:
        items.append({
            "id": r["id"], "job_id": r.get("job_id"), "kind": r.get("kind"), "provider": r.get("provider"),
            "model": r.get("model"), "prompt_tokens": r.get("prompt_tokens"),
            "completion_tokens": r.get("completion_tokens"), "total_tokens": r.get("total_tokens"),
            "latency_ms": r.get("latency_ms"), "status": r.get("status"), "error": r.get("error"),
            "created_at": r.get("created_at"),
        })
    return {"days": days, "kind": kind or "", "summary": summary, "items": items}
