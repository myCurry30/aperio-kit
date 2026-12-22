"""数据访问层：用户、令牌、文件夹、任务、便签、变更记录与撤销。"""
from __future__ import annotations

import json
import secrets
import sqlite3
import time
from typing import Any, Optional

from . import security


def now() -> int:
    return int(time.time())


def new_id(prefix: str) -> str:
    return prefix + "_" + secrets.token_hex(6)


class ApiError(Exception):
    def __init__(self, message: str, status_code: int = 400):
        super().__init__(message)
        self.message = message
        self.status_code = status_code


# ---------------------------------------------------------------------------
# 用户与令牌
# ---------------------------------------------------------------------------
def create_user(conn: sqlite3.Connection, username: str, password: str) -> dict:
    username = (username or "").strip()
    if len(username) < 2 or len(username) > 32:
        raise ApiError("用户名长度需为 2–32 个字符")
    if not all(ch.isalnum() or ch in "_.-@\u4e00-\u9fff" for ch in username):
        raise ApiError("用户名只能包含字母、数字、中文、下划线、点、短横线或 @")
    if len(password or "") < 6:
        raise ApiError("密码长度至少 6 位")
    exists = conn.execute("SELECT 1 FROM users WHERE username=?", (username,)).fetchone()
    if exists:
        raise ApiError("该用户名已被注册", 409)
    uid = new_id("u")
    conn.execute(
        "INSERT INTO users(id, username, password_hash, created_at) VALUES(?,?,?,?)",
        (uid, username, security.hash_password(password), now()),
    )
    conn.commit()
    return {"id": uid, "username": username, "created_at": now()}


def get_user_by_username(conn: sqlite3.Connection, username: str) -> Optional[dict]:
    row = conn.execute("SELECT * FROM users WHERE username=?", ((username or "").strip(),)).fetchone()
    return dict(row) if row else None


def verify_credentials(conn: sqlite3.Connection, username: str, password: str) -> dict:
    user = get_user_by_username(conn, username)
    if not user or not security.verify_password(password or "", user["password_hash"]):
        raise ApiError("用户名或密码错误", 401)
    return user


def create_token(conn: sqlite3.Connection, user_id: str, name: str, scope: str = "session") -> dict:
    name = (name or "").strip() or "令牌"
    if scope not in ("session", "read", "write"):
        raise ApiError("令牌权限只能是 read 或 write")
    token, token_hash, prefix = security.new_token()
    tid = new_id("k")
    ts = now()
    conn.execute(
        "INSERT INTO tokens(id, user_id, name, scope, token_hash, prefix, created_at) VALUES(?,?,?,?,?,?,?)",
        (tid, user_id, name, scope, token_hash, prefix, ts),
    )
    conn.commit()
    return {"id": tid, "name": name, "scope": scope, "prefix": prefix, "created_at": ts, "token": token}


def list_tokens(conn: sqlite3.Connection, user_id: str) -> list[dict]:
    rows = conn.execute(
        "SELECT id, name, scope, prefix, created_at, last_used_at, revoked_at FROM tokens "
        "WHERE user_id=? AND revoked_at IS NULL ORDER BY created_at DESC",
        (user_id,),
    ).fetchall()
    return [dict(r) for r in rows]


def revoke_token(conn: sqlite3.Connection, user_id: str, token_id: str, current_token_id: Optional[str] = None) -> None:
    if current_token_id and token_id == current_token_id:
        raise ApiError("不能撤销当前登录所用的会话")
    row = conn.execute("SELECT * FROM tokens WHERE id=? AND user_id=?", (token_id, user_id)).fetchone()
    if not row or row["revoked_at"]:
        raise ApiError("令牌不存在或已撤销", 404)
    conn.execute("UPDATE tokens SET revoked_at=? WHERE id=?", (now(), token_id))
    conn.commit()


def resolve_token(conn: sqlite3.Connection, token: str) -> Optional[dict]:
    if not token:
        return None
    th = security.hash_token(token)
    row = conn.execute(
        "SELECT t.*, u.username FROM tokens t JOIN users u ON u.id = t.user_id "
        "WHERE t.token_hash=? AND t.revoked_at IS NULL",
        (th,),
    ).fetchone()
    if not row:
        return None
    conn.execute("UPDATE tokens SET last_used_at=? WHERE id=?", (now(), row["id"]))
    conn.commit()
    return dict(row)


# ---------------------------------------------------------------------------
# 变更记录（mutable + undo）
# ---------------------------------------------------------------------------
def next_seq(conn: sqlite3.Connection, user_id: str) -> int:
    row = conn.execute("SELECT COALESCE(MAX(seq), 0) AS m FROM mutations WHERE user_id=?", (user_id,)).fetchone()
    return int(row["m"]) + 1


def record_mutation(conn: sqlite3.Connection, user_id: str, kind: str, entity: str,
                    entity_id: Optional[str], before: Any, after: Any, summary: str,
                    actor: str = "manual") -> int:
    seq = next_seq(conn, user_id)
    conn.execute(
        "INSERT INTO mutations(user_id, seq, kind, entity, entity_id, before_json, after_json, summary, actor, created_at) "
        "VALUES(?,?,?,?,?,?,?,?,?,?)",
        (user_id, seq, kind, entity, entity_id,
         json.dumps(before, ensure_ascii=False) if before is not None else None,
         json.dumps(after, ensure_ascii=False) if after is not None else None,
         summary, actor, now()),
    )
    return seq


def list_changes(conn: sqlite3.Connection, user_id: str, limit: int = 30) -> list[dict]:
    rows = conn.execute(
        "SELECT id, seq, kind, entity, entity_id, summary, actor, created_at, undone_at FROM mutations "
        "WHERE user_id=? ORDER BY seq DESC LIMIT ?",
        (user_id, max(1, min(int(limit), 200))),
    ).fetchall()
    return [dict(r) for r in rows]


def _loads(raw: Optional[str]) -> Any:
    if not raw:
        return None
    try:
        return json.loads(raw)
    except Exception:
        return None


def _task_snapshot(conn: sqlite3.Connection, task_id: str) -> Optional[dict]:
    row = conn.execute(
        "SELECT t.*, f.name AS folder_name FROM tasks t LEFT JOIN folders f ON f.id = t.folder_id WHERE t.id=?",
        (task_id,),
    ).fetchone()
    if not row:
        return None
    d = dict(row)
    deps = conn.execute("SELECT depends_on_id FROM task_deps WHERE task_id=?", (task_id,)).fetchall()
    d["depends_on"] = [r["depends_on_id"] for r in deps]
    return d


def undo_mutation(conn: sqlite3.Connection, user_id: str, seq: int) -> dict:
    row = conn.execute("SELECT * FROM mutations WHERE user_id=? AND seq=?", (user_id, seq)).fetchone()
    if not row:
        raise ApiError("变更记录不存在", 404)
    if row["undone_at"]:
        raise ApiError("该变更已撤销")
    kind = row["kind"]
    before = _loads(row["before_json"])
    after = _loads(row["after_json"])
    ts = now()

    with conn:
        if kind == "task_add":
            tid = row["entity_id"]
            conn.execute("DELETE FROM task_deps WHERE task_id=? OR depends_on_id=?", (tid, tid))
            conn.execute("DELETE FROM tasks WHERE id=? AND user_id=?", (tid, user_id))
        elif kind == "task_edit":
            tid = row["entity_id"]
            if not conn.execute("SELECT 1 FROM tasks WHERE id=? AND user_id=?", (tid, user_id)).fetchone():
                raise ApiError("对应待办已不存在，无法撤销")
            conn.execute(
                "UPDATE tasks SET title=?, description=?, due=?, folder_id=?, updated_at=? WHERE id=? AND user_id=?",
                (before["title"], before.get("description", ""), before.get("due", ""),
                 before.get("folder_id"), ts, tid, user_id),
            )
            if "depends_on" in before:
                conn.execute("DELETE FROM task_deps WHERE task_id=?", (tid,))
                for dep in before.get("depends_on") or []:
                    if dep != tid and conn.execute("SELECT 1 FROM tasks WHERE id=? AND user_id=?", (dep, user_id)).fetchone():
                        conn.execute("INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES(?,?)", (tid, dep))
        elif kind in ("task_done", "task_reopen"):
            tid = row["entity_id"]
            if not conn.execute("SELECT 1 FROM tasks WHERE id=? AND user_id=?", (tid, user_id)).fetchone():
                raise ApiError("对应待办已不存在，无法撤销")
            conn.execute("UPDATE tasks SET done_at=?, updated_at=? WHERE id=? AND user_id=?",
                         (before.get("done_at"), ts, tid, user_id))
        elif kind == "task_delete":
            data = before or {}
            tid = data.get("id") or row["entity_id"]
            if conn.execute("SELECT 1 FROM tasks WHERE id=?", (tid,)).fetchone():
                raise ApiError("同 ID 的待办已存在，无法撤销删除")
            conn.execute(
                "INSERT INTO tasks(id, user_id, title, description, due, folder_id, done_at, created_at, updated_at, source) "
                "VALUES(?,?,?,?,?,?,?,?,?,?)",
                (tid, user_id, data.get("title", "未命名"), data.get("description", ""), data.get("due", ""),
                 data.get("folder_id"), data.get("done_at"), data.get("created_at", ts), ts, data.get("source", "manual")),
            )
            for dep in data.get("depends_on") or []:
                if dep != tid and conn.execute("SELECT 1 FROM tasks WHERE id=? AND user_id=?", (dep, user_id)).fetchone():
                    conn.execute("INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES(?,?)", (tid, dep))
            for other in data.get("dependents") or []:
                if other != tid and conn.execute("SELECT 1 FROM tasks WHERE id=? AND user_id=?", (other, user_id)).fetchone():
                    conn.execute("INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES(?,?)", (other, tid))
        elif kind == "note_add":
            conn.execute("DELETE FROM notes WHERE id=? AND user_id=?", (row["entity_id"], user_id))
        elif kind == "note_edit":
            nid = row["entity_id"]
            if not conn.execute("SELECT 1 FROM notes WHERE id=? AND user_id=?", (nid, user_id)).fetchone():
                raise ApiError("对应便签已不存在，无法撤销")
            conn.execute("UPDATE notes SET title=?, body=?, updated_at=? WHERE id=? AND user_id=?",
                         (before.get("title", ""), before.get("body", ""), ts, nid, user_id))
        elif kind == "note_delete":
            data = before or {}
            nid = data.get("id") or row["entity_id"]
            if conn.execute("SELECT 1 FROM notes WHERE id=?", (nid,)).fetchone():
                raise ApiError("同 ID 的便签已存在，无法撤销删除")
            conn.execute(
                "INSERT INTO notes(id, user_id, title, body, created_at, updated_at) VALUES(?,?,?,?,?,?)",
                (nid, user_id, data.get("title", ""), data.get("body", ""), data.get("created_at", ts), ts),
            )
        elif kind == "folder_add":
            fid = row["entity_id"]
            conn.execute("UPDATE tasks SET folder_id=NULL, updated_at=? WHERE user_id=? AND folder_id=?", (ts, user_id, fid))
            conn.execute("DELETE FROM folders WHERE id=? AND user_id=?", (fid, user_id))
        elif kind == "folder_delete":
            data = before or {}
            fid = data.get("id") or row["entity_id"]
            if not conn.execute("SELECT 1 FROM folders WHERE id=?", (fid,)).fetchone():
                conn.execute("INSERT INTO folders(id, user_id, name, created_at, updated_at) VALUES(?,?,?,?,?)",
                             (fid, user_id, data.get("name", "未命名分组"), data.get("created_at", ts), ts))
            for tid in data.get("task_ids") or []:
                conn.execute("UPDATE tasks SET folder_id=?, updated_at=? WHERE id=? AND user_id=?", (fid, ts, tid, user_id))
        elif kind == "ai_apply":
            for tid in (after or {}).get("task_ids") or []:
                conn.execute("DELETE FROM task_deps WHERE task_id=? OR depends_on_id=?", (tid, tid))
                conn.execute("DELETE FROM tasks WHERE id=? AND user_id=?", (tid, user_id))
            job_id = (after or {}).get("job_id") or row["entity_id"]
            if job_id:
                conn.execute("UPDATE ai_jobs SET applied_at=NULL, applied_count=NULL, status='ready' WHERE id=? AND user_id=?",
                             (job_id, user_id))
        else:
            raise ApiError("该类型的变更暂不支持撤销")
        conn.execute("UPDATE mutations SET undone_at=? WHERE id=?", (ts, row["id"]))
    return {"ok": True, "undone_seq": seq}


# ---------------------------------------------------------------------------
# 文件夹
# ---------------------------------------------------------------------------
def list_folders(conn: sqlite3.Connection, user_id: str) -> list[dict]:
    rows = conn.execute("SELECT * FROM folders WHERE user_id=? ORDER BY created_at ASC", (user_id,)).fetchall()
    return [dict(r) for r in rows]


def add_folder(conn: sqlite3.Connection, user_id: str, name: str, actor: str = "manual") -> dict:
    name = (name or "").strip()
    if not name:
        raise ApiError("文件夹名称不能为空")
    if len(name) > 60:
        raise ApiError("文件夹名称过长")
    if conn.execute("SELECT 1 FROM folders WHERE user_id=? AND name=?", (user_id, name)).fetchone():
        raise ApiError("已存在同名文件夹", 409)
    fid = new_id("f")
    ts = now()
    row = {"id": fid, "user_id": user_id, "name": name, "created_at": ts, "updated_at": ts}
    with conn:
        conn.execute("INSERT INTO folders(id, user_id, name, created_at, updated_at) VALUES(?,?,?,?,?)",
                     (fid, user_id, name, ts, ts))
        record_mutation(conn, user_id, "folder_add", "folder", fid, None, row, "新建分组「" + name + "」", actor)
    return row


def delete_folder(conn: sqlite3.Connection, user_id: str, folder_id: str, actor: str = "manual") -> None:
    row = conn.execute("SELECT * FROM folders WHERE id=? AND user_id=?", (folder_id, user_id)).fetchone()
    if not row:
        raise ApiError("文件夹不存在", 404)
    tasks = conn.execute("SELECT id FROM tasks WHERE user_id=? AND folder_id=?", (user_id, folder_id)).fetchall()
    before = dict(row)
    before["task_ids"] = [t["id"] for t in tasks]
    ts = now()
    with conn:
        conn.execute("UPDATE tasks SET folder_id=NULL, updated_at=? WHERE user_id=? AND folder_id=?", (ts, user_id, folder_id))
        conn.execute("DELETE FROM folders WHERE id=? AND user_id=?", (folder_id, user_id))
        record_mutation(conn, user_id, "folder_delete", "folder", folder_id, before, None,
                        "删除分组「" + row["name"] + "」", actor)


# ---------------------------------------------------------------------------
# 任务
# ---------------------------------------------------------------------------
def _task_public(conn: sqlite3.Connection, task_id: str, user_id: str) -> Optional[dict]:
    snap = _task_snapshot(conn, task_id)
    if snap and snap.get("user_id") == user_id:
        return snap
    return None


def list_tasks(conn: sqlite3.Connection, user_id: str) -> list[dict]:
    rows = conn.execute(
        "SELECT t.*, f.name AS folder_name FROM tasks t LEFT JOIN folders f ON f.id = t.folder_id "
        "WHERE t.user_id=? ORDER BY t.created_at DESC",
        (user_id,),
    ).fetchall()
    out = []
    for r in rows:
        d = dict(r)
        deps = conn.execute("SELECT depends_on_id FROM task_deps WHERE task_id=?", (r["id"],)).fetchall()
        d["depends_on"] = [x["depends_on_id"] for x in deps]
        out.append(d)
    return out


def _normalize_deps(conn: sqlite3.Connection, user_id: str, task_id: Optional[str], after: Any) -> list[str]:
    deps: list[str] = []
    if not after:
        return deps
    if not isinstance(after, list):
        raise ApiError("after 需为待办 id 数组")
    for dep in after:
        dep = str(dep)
        if task_id and dep == task_id:
            continue
        if dep in deps:
            continue
        if not conn.execute("SELECT 1 FROM tasks WHERE id=? AND user_id=?", (dep, user_id)).fetchone():
            raise ApiError("依赖的待办不存在：" + dep)
        deps.append(dep)
    return deps


def _resolve_folder(conn: sqlite3.Connection, user_id: str, folder: Any) -> Optional[str]:
    if folder in (None, ""):
        return None
    row = conn.execute("SELECT id FROM folders WHERE user_id=? AND (id=? OR name=?)", (user_id, str(folder), str(folder))).fetchone()
    if not row:
        raise ApiError("文件夹不存在：" + str(folder))
    return row["id"]


def add_task(conn: sqlite3.Connection, user_id: str, title: str, description: str = "", due: str = "",
             folder: Any = None, after: Any = None, source: str = "manual", actor: str = "manual",
             folder_id: Optional[str] = None) -> dict:
    title = (title or "").strip()
    if not title:
        raise ApiError("标题不能为空")
    if len(title) > 300:
        raise ApiError("标题过长（最多 300 字）")
    fid = folder_id if folder_id is not None else _resolve_folder(conn, user_id, folder)
    if fid:
        ok = conn.execute("SELECT 1 FROM folders WHERE id=? AND user_id=?", (fid, user_id)).fetchone()
        if not ok:
            raise ApiError("文件夹不存在")
    tid = new_id("t")
    ts = now()
    deps = _normalize_deps(conn, user_id, tid, after)
    with conn:
        conn.execute(
            "INSERT INTO tasks(id, user_id, title, description, due, folder_id, done_at, created_at, updated_at, source) "
            "VALUES(?,?,?,?,?,?,NULL,?,?,?)",
            (tid, user_id, title, description or "", str(due or ""), fid, ts, ts, source or "manual"),
        )
        for dep in deps:
            conn.execute("INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES(?,?)", (tid, dep))
        snap = _task_snapshot(conn, tid)
        record_mutation(conn, user_id, "task_add", "task", tid, None, snap, "新增待办「" + title + "」", actor)
    return _task_snapshot(conn, tid) or {}


def update_task(conn: sqlite3.Connection, user_id: str, task_id: str, patch: dict, actor: str = "manual") -> dict:
    cur = _task_snapshot(conn, task_id)
    if not cur or cur.get("user_id") != user_id:
        raise ApiError("待办不存在", 404)
    before = dict(cur)
    title = cur["title"]
    description = cur.get("description", "")
    due = cur.get("due", "")
    folder_id = cur.get("folder_id")
    if "title" in patch and patch["title"] is not None:
        title = str(patch["title"]).strip()
        if not title:
            raise ApiError("标题不能为空")
        if len(title) > 300:
            raise ApiError("标题过长（最多 300 字）")
    if "description" in patch and patch["description"] is not None:
        description = str(patch["description"])
    if "due" in patch and patch["due"] is not None:
        due = str(patch["due"])
    if "folder" in patch or "folder_id" in patch:
        folder_id = _resolve_folder(conn, user_id, patch.get("folder", patch.get("folder_id")))
    deps = None
    if "after" in patch and patch["after"] is not None:
        deps = _normalize_deps(conn, user_id, task_id, patch["after"])
    ts = now()
    with conn:
        conn.execute(
            "UPDATE tasks SET title=?, description=?, due=?, folder_id=?, updated_at=? WHERE id=? AND user_id=?",
            (title, description, due, folder_id, ts, task_id, user_id),
        )
        if deps is not None:
            conn.execute("DELETE FROM task_deps WHERE task_id=?", (task_id,))
            for dep in deps:
                conn.execute("INSERT OR IGNORE INTO task_deps(task_id, depends_on_id) VALUES(?,?)", (task_id, dep))
        after = _task_snapshot(conn, task_id)
        record_mutation(conn, user_id, "task_edit", "task", task_id, before, after,
                        "编辑待办「" + title + "」", actor)
    return _task_snapshot(conn, task_id) or {}


def set_task_done(conn: sqlite3.Connection, user_id: str, task_id: str, done: bool, actor: str = "manual") -> dict:
    cur = _task_snapshot(conn, task_id)
    if not cur or cur.get("user_id") != user_id:
        raise ApiError("待办不存在", 404)
    ts = now()
    before = {"done_at": cur.get("done_at")}
    done_at = ts if done else None
    with conn:
        conn.execute("UPDATE tasks SET done_at=?, updated_at=? WHERE id=? AND user_id=?", (done_at, ts, task_id, user_id))
        record_mutation(conn, user_id, "task_done" if done else "task_reopen", "task", task_id, before,
                        {"done_at": done_at}, ("完成待办「" if done else "恢复待办「") + cur["title"] + "」", actor)
    return _task_snapshot(conn, task_id) or {}


def delete_task(conn: sqlite3.Connection, user_id: str, task_id: str, actor: str = "manual") -> None:
    cur = _task_snapshot(conn, task_id)
    if not cur or cur.get("user_id") != user_id:
        raise ApiError("待办不存在", 404)
    dependents = conn.execute("SELECT task_id FROM task_deps WHERE depends_on_id=?", (task_id,)).fetchall()
    before = dict(cur)
    before["dependents"] = [r["task_id"] for r in dependents]
    with conn:
        conn.execute("DELETE FROM task_deps WHERE task_id=? OR depends_on_id=?", (task_id, task_id))
        conn.execute("DELETE FROM tasks WHERE id=? AND user_id=?", (task_id, user_id))
        record_mutation(conn, user_id, "task_delete", "task", task_id, before, None,
                        "删除待办「" + cur["title"] + "」", actor)


# ---------------------------------------------------------------------------
# 便签
# ---------------------------------------------------------------------------
def list_notes(conn: sqlite3.Connection, user_id: str) -> list[dict]:
    rows = conn.execute("SELECT * FROM notes WHERE user_id=? ORDER BY updated_at DESC", (user_id,)).fetchall()
    return [dict(r) for r in rows]


def _note_public(conn: sqlite3.Connection, note_id: str, user_id: str) -> Optional[dict]:
    row = conn.execute("SELECT * FROM notes WHERE id=? AND user_id=?", (note_id, user_id)).fetchone()
    return dict(row) if row else None


def add_note(conn: sqlite3.Connection, user_id: str, title: str = "", body: str = "", actor: str = "manual") -> dict:
    nid = new_id("n")
    ts = now()
    title = str(title or "")
    body = str(body or "")
    with conn:
        conn.execute("INSERT INTO notes(id, user_id, title, body, created_at, updated_at) VALUES(?,?,?,?,?,?)",
                     (nid, user_id, title, body, ts, ts))
        row = {"id": nid, "user_id": user_id, "title": title, "body": body, "created_at": ts, "updated_at": ts}
        record_mutation(conn, user_id, "note_add", "note", nid, None, row,
                        "新增便签「" + (title.strip() or "无标题") + "」", actor)
    return _note_public(conn, nid, user_id) or {}


def update_note(conn: sqlite3.Connection, user_id: str, note_id: str, patch: dict, actor: str = "manual") -> dict:
    cur = _note_public(conn, note_id, user_id)
    if not cur:
        raise ApiError("便签不存在", 404)
    before = dict(cur)
    title = cur["title"]
    body = cur["body"]
    if patch.get("title") is not None:
        title = str(patch["title"])
    if patch.get("body") is not None:
        body = str(patch["body"])
    ts = now()
    with conn:
        conn.execute("UPDATE notes SET title=?, body=?, updated_at=? WHERE id=? AND user_id=?",
                     (title, body, ts, note_id, user_id))
        # 便签自动保存频繁：合并同一便签尚未撤销的编辑记录，避免变更列表被刷屏
        last = conn.execute(
            "SELECT * FROM mutations WHERE user_id=? AND kind='note_edit' AND entity_id=? AND undone_at IS NULL "
            "ORDER BY seq DESC LIMIT 1", (user_id, note_id)).fetchone()
        if last is not None:
            conn.execute("UPDATE mutations SET after_json=?, created_at=?, summary=? WHERE id=?",
                         (json.dumps({"title": title, "body": body}, ensure_ascii=False), ts,
                          "编辑便签「" + (title.strip() or "无标题") + "」", last["id"]))
        else:
            record_mutation(conn, user_id, "note_edit", "note", note_id,
                            {"title": before["title"], "body": before["body"]}, {"title": title, "body": body},
                            "编辑便签「" + (title.strip() or "无标题") + "」", actor)
    return _note_public(conn, note_id, user_id) or {}


def delete_note(conn: sqlite3.Connection, user_id: str, note_id: str, actor: str = "manual") -> None:
    cur = _note_public(conn, note_id, user_id)
    if not cur:
        raise ApiError("便签不存在", 404)
    with conn:
        conn.execute("DELETE FROM notes WHERE id=? AND user_id=?", (note_id, user_id))
        record_mutation(conn, user_id, "note_delete", "note", note_id, cur, None,
                        "删除便签「" + (cur["title"].strip() or "无标题") + "」", actor)


# ---------------------------------------------------------------------------
# 快照
# ---------------------------------------------------------------------------
def snapshot(conn: sqlite3.Connection, auth: dict) -> dict:
    uid = auth["user_id"]
    return {
        "user": {"id": uid, "username": auth["username"]},
        "tasks": list_tasks(conn, uid),
        "notes": list_notes(conn, uid),
        "folders": list_folders(conn, uid),
        "changes": list_changes(conn, uid, 30),
        "seq": next_seq(conn, uid) - 1,
        "server_time": now(),
    }
