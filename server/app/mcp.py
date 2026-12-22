"""MCP（Model Context Protocol）Streamable HTTP 端点：JSON-RPC 2.0。

实现的方法：initialize、notifications/initialized、ping、tools/list、tools/call。
与 `/api/v1/tools` 共用同一套工具定义与执行逻辑（见 tools.py）。
"""
from __future__ import annotations

import json
import sqlite3
from typing import Any, Optional

from . import __version__, tools
from .models import ApiError

PROTOCOL_VERSION = "2025-06-18"
SERVER_NAME = "photon-toolbox"


def _error(id_: Any, code: int, message: str, data: Any = None) -> dict:
    err: dict[str, Any] = {"code": code, "message": message}
    if data is not None:
        err["data"] = data
    return {"jsonrpc": "2.0", "id": id_, "error": err}


def _result(id_: Any, result: Any) -> dict:
    return {"jsonrpc": "2.0", "id": id_, "result": result}


def _initialize_result(params: dict) -> dict:
    client_version = ""
    if isinstance(params, dict):
        client_version = str(params.get("protocolVersion") or "")
    # 兼容客户端请求的版本；主版本 2025 系列统一返回最新支持的版本
    version = PROTOCOL_VERSION if not client_version else client_version
    return {
        "protocolVersion": version,
        "capabilities": {"tools": {"listChanged": False}},
        "serverInfo": {"name": SERVER_NAME, "version": __version__},
    }


def handle_message(conn: sqlite3.Connection, auth: dict, message: Any) -> Optional[dict]:
    """处理一条 JSON-RPC 消息。通知（无 id）返回 None。"""
    if not isinstance(message, dict):
        return _error(None, -32600, "Invalid Request")
    if message.get("jsonrpc") != "2.0" or "method" not in message:
        return _error(message.get("id"), -32600, "Invalid Request")
    method = message.get("method")
    id_ = message.get("id")
    params = message.get("params") or {}
    is_notification = "id" not in message or id_ is None

    if method == "initialize":
        return _result(id_, _initialize_result(params))
    if method == "notifications/initialized" or (isinstance(method, str) and method.startswith("notifications/")):
        return None
    if method == "ping":
        return _result(id_, {})
    if method == "tools/list":
        defs = [{"name": t["name"], "description": t["description"], "inputSchema": t["inputSchema"]}
                for t in tools.tool_definitions()]
        return _result(id_, {"tools": defs})
    if method == "tools/call":
        if not isinstance(params, dict):
            return _error(id_, -32602, "Invalid params")
        name = str(params.get("name") or "")
        args = params.get("arguments") or {}
        if not isinstance(args, dict):
            return _error(id_, -32602, "arguments 需为对象")
        try:
            # MCP 层同样受令牌 scope 限制；此处在 main 的权限检查后已经校验过写权限，这里再兜底
            res = tools.execute_tool(conn, auth, name, args)
            return _result(id_, {
                "content": [{"type": "text", "text": str(res.get("text") or "")}],
                "isError": False,
            })
        except ApiError as e:
            return _result(id_, {
                "content": [{"type": "text", "text": e.message}],
                "isError": True,
            })
        except Exception as e:  # noqa: BLE001
            return _result(id_, {
                "content": [{"type": "text", "text": "工具执行失败：" + str(e)}],
                "isError": True,
            })
    if is_notification:
        return None
    return _error(id_, -32601, "Method not found: " + str(method))


def handle_payload(conn: sqlite3.Connection, auth: dict, payload: Any) -> Any:
    """处理单个消息或批量数组。返回响应对象；批量时返回响应数组（可能为空）。"""
    if isinstance(payload, list):
        if not payload:
            return _error(None, -32600, "Invalid Request")
        responses = []
        for msg in payload:
            r = handle_message(conn, auth, msg)
            if r is not None:
                responses.append(r)
        return responses
    return handle_message(conn, auth, payload)
