"""Agent 工具：HTTP `/api/v1/tools` 与 MCP `/mcp` 共用同一套定义与执行逻辑。"""
from __future__ import annotations

import sqlite3
from typing import Any, Callable, Optional

from . import models
from .models import ApiError

# 读操作集合（只读令牌仅允许这些工具）
READ_TOOLS = {"list_tasks", "list_folders", "list_notes", "get_task", "get_note"}

TOOL_DEFS: list[dict] = [
    {
        "name": "list_tasks",
        "description": "列出待办事项。可按完成状态（open/all/done）、分组（名称或 id）和关键词过滤。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "filter": {"type": "string", "enum": ["open", "all", "done"], "description": "完成状态过滤，默认 open"},
                "folder": {"type": "string", "description": "分组名称或 id（可选）"},
                "query": {"type": "string", "description": "标题或描述关键词（可选）"},
            },
        },
    },
    {
        "name": "get_task",
        "description": "按 id 查看一条待办的完整信息（含截止时间、分组、依赖）。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "待办 id"}},
            "required": ["id"],
        },
    },
    {
        "name": "add_task",
        "description": "新增一条待办。可附带描述、截止时间、分组和前置依赖（after 为前置待办 id 数组）。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "待办标题"},
                "description": {"type": "string", "description": "补充说明（可选）"},
                "due": {"type": "string", "description": "截止时间，如 2026-12-25 或 2026-12-25T15:00（可选）"},
                "folder": {"type": "string", "description": "分组名称或 id（可选）"},
                "after": {"type": "array", "items": {"type": "string"}, "description": "前置待办 id 数组（可选）"},
            },
            "required": ["title"],
        },
    },
    {
        "name": "edit_task",
        "description": "编辑一条待办：可修改标题、描述、截止时间、分组、前置依赖，或将 done 设为 true/false 完成/恢复。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "待办 id"},
                "title": {"type": "string"},
                "description": {"type": "string"},
                "due": {"type": "string"},
                "folder": {"type": "string"},
                "after": {"type": "array", "items": {"type": "string"}},
                "done": {"type": "boolean"},
            },
            "required": ["id"],
        },
    },
    {
        "name": "done_task",
        "description": "把一条待办标记为已完成。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "待办 id"}},
            "required": ["id"],
        },
    },
    {
        "name": "reopen_task",
        "description": "把一条已完成的待办恢复为未完成。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "待办 id"}},
            "required": ["id"],
        },
    },
    {
        "name": "delete_task",
        "description": "删除一条待办（可通过 undo 撤销）。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "待办 id"}},
            "required": ["id"],
        },
    },
    {
        "name": "list_folders",
        "description": "列出所有待办分组（文件夹）。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "add_folder",
        "description": "新建一个待办分组（文件夹）。",
        "inputSchema": {
            "type": "object",
            "properties": {"name": {"type": "string", "description": "分组名称"}},
            "required": ["name"],
        },
    },
    {
        "name": "list_notes",
        "description": "列出所有便签。",
        "inputSchema": {"type": "object", "properties": {}},
    },
    {
        "name": "get_note",
        "description": "按 id 查看一条便签的标题与正文。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "便签 id"}},
            "required": ["id"],
        },
    },
    {
        "name": "add_note",
        "description": "新增一条便签。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "title": {"type": "string", "description": "便签标题（可选）"},
                "body": {"type": "string", "description": "便签正文"},
            },
            "required": ["body"],
        },
    },
    {
        "name": "edit_note",
        "description": "编辑一条便签的标题或正文。",
        "inputSchema": {
            "type": "object",
            "properties": {
                "id": {"type": "string", "description": "便签 id"},
                "title": {"type": "string"},
                "body": {"type": "string"},
            },
            "required": ["id"],
        },
    },
    {
        "name": "delete_note",
        "description": "删除一条便签（可通过 undo 撤销）。",
        "inputSchema": {
            "type": "object",
            "properties": {"id": {"type": "string", "description": "便签 id"}},
            "required": ["id"],
        },
    },
    {
        "name": "undo",
        "description": "撤销一次变更。传入变更序号 seq 可撤销指定记录；不传则撤销最近一次未撤销的变更。",
        "inputSchema": {
            "type": "object",
            "properties": {"seq": {"type": "integer", "description": "变更序号（可选）"}},
        },
    },
]

_TOOL_MAP = {t["name"]: t for t in TOOL_DEFS}


def tool_definitions() -> list[dict]:
    return TOOL_DEFS


def _require(args: dict, key: str) -> str:
    val = args.get(key)
    if val is None or str(val).strip() == "":
        raise ApiError("缺少参数：" + key)
    return str(val).strip()


def _task_line(t: dict) -> str:
    status = "✓" if t.get("done_at") else "○"
    parts = [status, t["id"], t["title"]]
    if t.get("due"):
        parts.append("截止:" + str(t["due"]))
    if t.get("folder_name"):
        parts.append("分组:" + t["folder_name"])
    if t.get("description"):
        parts.append("说明:" + str(t["description"]).replace("\n", " ")[:60])
    return " | ".join(parts)


def _fmt_tasks(tasks: list[dict]) -> str:
    if not tasks:
        return "没有符合条件的待办。"
    return "\n".join(_task_line(t) for t in tasks)


def _fmt_note(n: dict) -> str:
    return "[{id}] {title}\n{body}".format(id=n["id"], title=(n.get("title") or "无标题"), body=n.get("body") or "")


def _not_found(kind: str, ident: str) -> ApiError:
    return ApiError(kind + "不存在：" + ident, 404)


def execute_tool(conn: sqlite3.Connection, auth: dict, name: str, args: Optional[dict] = None,
                 actor: str = "agent") -> dict:
    """执行一个工具，返回 {ok, text, data}。失败时抛出 ApiError（MCP 层会转成 isError 内容）。"""
    args = args if isinstance(args, dict) else {}
    uid = auth["user_id"]
    if name not in _TOOL_MAP:
        raise ApiError("未知工具：" + str(name), 404)

    if name == "list_tasks":
        flt = str(args.get("filter") or "open").lower()
        if flt not in ("open", "all", "done"):
            raise ApiError("filter 只能是 open / all / done")
        query = str(args.get("query") or "").strip().lower()
        folder = str(args.get("folder") or "").strip()
        folder_id = None
        if folder:
            frow = conn.execute("SELECT id FROM folders WHERE user_id=? AND (id=? OR name=?)", (uid, folder, folder)).fetchone()
            if not frow:
                return {"ok": True, "text": "没有找到分组「" + folder + "」。", "data": {"tasks": [], "count": 0}}
            folder_id = frow["id"]
        tasks = models.list_tasks(conn, uid)
        out = []
        for t in tasks:
            if flt == "open" and t.get("done_at"):
                continue
            if flt == "done" and not t.get("done_at"):
                continue
            if folder_id and t.get("folder_id") != folder_id:
                continue
            if query and query not in (t.get("title") or "").lower() and query not in (t.get("description") or "").lower():
                continue
            out.append(t)
        return {"ok": True, "text": _fmt_tasks(out), "data": {"tasks": out, "count": len(out)}}

    if name == "get_task":
        tid = _require(args, "id")
        t = next((x for x in models.list_tasks(conn, uid) if x["id"] == tid), None)
        if not t:
            raise _not_found("待办", tid)
        return {"ok": True, "text": _task_line(t), "data": {"task": t}}

    if name == "add_task":
        t = models.add_task(
            conn, uid, _require(args, "title"),
            description=str(args.get("description") or ""),
            due=str(args.get("due") or ""),
            folder=args.get("folder"),
            after=args.get("after"),
            source="agent", actor=actor,
        )
        return {"ok": True, "text": "已新增待办：\n" + _task_line(t), "data": {"task": t}}

    if name == "edit_task":
        tid = _require(args, "id")
        patch: dict = {}
        for k in ("title", "description", "due", "after", "folder"):
            if k in args and args[k] is not None:
                patch[k] = args[k]
        t = None
        if patch:
            t = models.update_task(conn, uid, tid, patch, actor=actor)
        if "done" in args and args["done"] is not None:
            t = models.set_task_done(conn, uid, tid, bool(args["done"]), actor=actor)
        if t is None:
            t = next((x for x in models.list_tasks(conn, uid) if x["id"] == tid), None)
            if not t:
                raise _not_found("待办", tid)
            return {"ok": True, "text": "未提供需要修改的字段。当前：" + _task_line(t), "data": {"task": t}}
        return {"ok": True, "text": "已更新待办：\n" + _task_line(t), "data": {"task": t}}

    if name in ("done_task", "reopen_task"):
        tid = _require(args, "id")
        t = models.set_task_done(conn, uid, tid, name == "done_task", actor=actor)
        return {"ok": True, "text": ("已完成：" if name == "done_task" else "已恢复：") + _task_line(t), "data": {"task": t}}

    if name == "delete_task":
        tid = _require(args, "id")
        models.delete_task(conn, uid, tid, actor=actor)
        return {"ok": True, "text": "已删除待办 " + tid + "（可撤销）", "data": {"deleted": tid}}

    if name == "list_folders":
        folders = models.list_folders(conn, uid)
        text = "暂无分组。" if not folders else "\n".join("[{}] {}（{} 条待办）".format(
            f["id"], f["name"], sum(1 for t in models.list_tasks(conn, uid) if t.get("folder_id") == f["id"])) for f in folders)
        return {"ok": True, "text": text, "data": {"folders": folders}}

    if name == "add_folder":
        f = models.add_folder(conn, uid, _require(args, "name"), actor=actor)
        return {"ok": True, "text": "已新建分组：[{}] {}".format(f["id"], f["name"]), "data": {"folder": f}}

    if name == "list_notes":
        notes = models.list_notes(conn, uid)
        text = "暂无便签。" if not notes else "\n\n".join(_fmt_note(n) for n in notes)
        return {"ok": True, "text": text, "data": {"notes": notes, "count": len(notes)}}

    if name == "get_note":
        nid = _require(args, "id")
        n = next((x for x in models.list_notes(conn, uid) if x["id"] == nid), None)
        if not n:
            raise _not_found("便签", nid)
        return {"ok": True, "text": _fmt_note(n), "data": {"note": n}}

    if name == "add_note":
        n = models.add_note(conn, uid, title=str(args.get("title") or ""), body=str(args.get("body") or ""), actor=actor)
        return {"ok": True, "text": "已新增便签：\n" + _fmt_note(n), "data": {"note": n}}

    if name == "edit_note":
        nid = _require(args, "id")
        patch = {}
        if "title" in args and args["title"] is not None:
            patch["title"] = args["title"]
        if "body" in args and args["body"] is not None:
            patch["body"] = args["body"]
        if not patch:
            raise ApiError("请提供要修改的 title 或 body")
        n = models.update_note(conn, uid, nid, patch, actor=actor)
        return {"ok": True, "text": "已更新便签：\n" + _fmt_note(n), "data": {"note": n}}

    if name == "delete_note":
        nid = _require(args, "id")
        models.delete_note(conn, uid, nid, actor=actor)
        return {"ok": True, "text": "已删除便签 " + nid + "（可撤销）", "data": {"deleted": nid}}

    if name == "undo":
        seq = args.get("seq")
        if seq is None:
            row = conn.execute(
                "SELECT seq FROM mutations WHERE user_id=? AND undone_at IS NULL ORDER BY seq DESC LIMIT 1", (uid,)).fetchone()
            if not row:
                return {"ok": True, "text": "没有可撤销的变更。", "data": {"undone_seq": None}}
            seq = row["seq"]
        try:
            seq = int(seq)
        except (TypeError, ValueError):
            raise ApiError("seq 需为整数")
        res = models.undo_mutation(conn, uid, seq)
        return {"ok": True, "text": "已撤销变更 #" + str(seq), "data": res}

    raise ApiError("未知工具：" + str(name), 404)
