/* 数据层：本机模式（localStorage）与服务器模式（photon-server HTTP API）统一抽象。
 * 所有页面通过 window.Data 读写待办、便签、文件夹、变更记录与登录状态。
 */
(function () {
  "use strict";
  const S = window.Store;
  const PREFIX = "photon:";

  const state = {
    server: S.read("server", null), // {url, token, user}
    mode: S.read("server", null) && S.read("server", null).token ? "server" : "local",
    snapshot: null,
    seq: 0,
    listeners: [],
    pollTimer: null,
    lastSig: "",
  };

  function emit() {
    state.listeners.forEach(function (fn) { try { fn(); } catch (e) { /* ignore */ } });
  }
  function onChange(fn) { state.listeners.push(fn); }

  function uid(prefix) {
    return (prefix || "id") + "_" + Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
  }
  function nowSec() { return Math.floor(Date.now() / 1000); }

  // ------------------------------------------------------------ 本机数据
  function localTasks() {
    let list = S.read("todos", []);
    if (!Array.isArray(list)) list = [];
    let changed = false;
    list = list.map(function (t) {
      if (t && typeof t === "object") {
        if (!t.id) { t.id = uid("t"); changed = true; }
        if (t.title == null) { t.title = t.text || ""; changed = true; delete t.text; }
        if (t.done == null) { t.done = false; changed = true; }
        if (t.description == null) { t.description = ""; changed = true; }
        if (t.due == null) { t.due = ""; changed = true; }
        if (t.folder == null) { t.folder = ""; changed = true; }
        if (t.created_at == null) {
          t.created_at = Date.parse(t.created || new Date().toISOString()) / 1000 || nowSec();
          changed = true;
        }
        if (t.updated_at == null) { t.updated_at = t.created_at; changed = true; }
        if (t.source == null) { t.source = "manual"; changed = true; }
        delete t.created;
      }
      return t;
    });
    if (changed) S.write("todos", list);
    return list;
  }

  function localNotes() {
    let list = S.read("notes", []);
    if (!Array.isArray(list)) list = [];
    let changed = false;
    list = list.map(function (n) {
      if (n && typeof n === "object") {
        if (!n.id) { n.id = uid("n"); changed = true; }
        if (n.title == null) { n.title = ""; changed = true; }
        if (n.body == null) { n.body = ""; changed = true; }
        if (n.updated_at == null) {
          n.updated_at = Date.parse(n.updated || new Date().toISOString()) / 1000 || nowSec();
          changed = true;
        }
        delete n.updated;
      }
      return n;
    });
    if (changed) S.write("notes", list);
    return list;
  }

  function saveLocalTasks(list) { S.write("todos", list); }
  function saveLocalNotes(list) { S.write("notes", list); }

  // ------------------------------------------------------------ HTTP
  function baseUrl() {
    return state.server && state.server.url ? state.server.url.replace(/\/+$/, "") : "";
  }
  function authHeaders(extra) {
    const h = Object.assign({ "Content-Type": "application/json" }, extra || {});
    if (state.server && state.server.token) h.Authorization = "Bearer " + state.server.token;
    return h;
  }
  async function api(path, options) {
    options = options || {};
    if (!baseUrl()) throw new Error("尚未连接服务器");
    const url = baseUrl() + path;
    let resp;
    try {
      resp = await fetch(url, {
        method: options.method || "GET",
        headers: authHeaders(options.headers),
        body: options.body != null ? JSON.stringify(options.body) : undefined,
      });
    } catch (e) {
      throw new Error("无法连接服务器：" + e.message);
    }
    let data = null;
    const text = await resp.text();
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
    if (!resp.ok) {
      let msg = "请求失败（HTTP " + resp.status + "）";
      if (data && data.error && data.error.message) msg = data.error.message;
      else if (data && data.detail) msg = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
      throw new Error(msg);
    }
    return data;
  }

  // ------------------------------------------------------------ 统一读取
  function tasks() {
    if (state.mode === "server" && state.snapshot) {
      return (state.snapshot.tasks || []).map(function (t) {
        return Object.assign({}, t, { done: !!t.done_at, folder: t.folder_name || "" });
      }).sort(function (a, b) {
        if ((a.done ? 1 : 0) !== (b.done ? 1 : 0)) return (a.done ? 1 : 0) - (b.done ? 1 : 0);
        return (b.created_at || 0) - (a.created_at || 0);
      });
    }
    return localTasks().slice().sort(function (a, b) {
      if ((a.done ? 1 : 0) !== (b.done ? 1 : 0)) return (a.done ? 1 : 0) - (b.done ? 1 : 0);
      return (b.created_at || 0) - (a.created_at || 0);
    });
  }

  function notes() {
    if (state.mode === "server" && state.snapshot) {
      return (state.snapshot.notes || []).slice().sort(function (a, b) { return (b.updated_at || 0) - (a.updated_at || 0); });
    }
    return localNotes().slice().sort(function (a, b) { return (b.updated_at || 0) - (a.updated_at || 0); });
  }

  function folders() {
    if (state.mode === "server" && state.snapshot) return state.snapshot.folders || [];
    return [];
  }

  function changes() {
    if (state.mode === "server" && state.snapshot) return state.snapshot.changes || [];
    return [];
  }

  async function refresh() {
    if (state.mode !== "server" || !state.server || !state.server.token) return null;
    const snap = await api("/api/snapshot");
    state.snapshot = snap;
    state.seq = snap.seq || 0;
    emit();
    return snap;
  }

  // ------------------------------------------------------------ 写入（本机/服务器）
  async function addTask(input) {
    input = input || {};
    const title = String(input.title || "").trim();
    if (!title) throw new Error("标题不能为空");
    if (state.mode === "local") {
      const list = localTasks();
      const t = {
        id: uid("t"), title: title, description: String(input.description || ""),
        done: false, due: String(input.due || ""), folder: String(input.folder || ""),
        created_at: nowSec(), updated_at: nowSec(), source: input.source || "manual",
      };
      list.push(t);
      saveLocalTasks(list);
      emit();
      return t;
    }
    const res = await api("/api/tasks", {
      method: "POST",
      body: {
        title: title, description: input.description || "", due: input.due || "",
        folder: input.folder || "", after: input.after || [], source: input.source || "manual",
      },
    });
    await refresh();
    return res && res.task ? res.task : res;
  }

  async function updateTask(id, patch) {
    if (state.mode === "local") {
      const list = localTasks();
      const t = list.find(function (x) { return x.id === id; });
      if (!t) return null;
      Object.assign(t, patch || {}, { updated_at: nowSec() });
      saveLocalTasks(list);
      emit();
      return t;
    }
    const body = Object.assign({}, patch || {});
    if (body.done !== undefined) { body.done = !!body.done; delete body.done; }
    const res = await api("/api/tasks/" + encodeURIComponent(id), { method: "PATCH", body: body });
    await refresh();
    return res;
  }

  async function setTaskDone(id, done) {
    if (state.mode === "local") {
      const list = localTasks();
      const t = list.find(function (x) { return x.id === id; });
      if (!t) return null;
      t.done = !!done;
      t.updated_at = nowSec();
      saveLocalTasks(list);
      emit();
      return t;
    }
    const res = await api("/api/tasks/" + encodeURIComponent(id) + (done ? "/done" : "/reopen"), { method: "POST" });
    await refresh();
    return res;
  }

  async function deleteTask(id) {
    if (state.mode === "local") {
      saveLocalTasks(localTasks().filter(function (x) { return x.id !== id; }));
      emit();
      return;
    }
    await api("/api/tasks/" + encodeURIComponent(id), { method: "DELETE" });
    await refresh();
  }

  async function addNote(input) {
    input = input || {};
    if (state.mode === "local") {
      const list = localNotes();
      const n = { id: uid("n"), title: input.title || "", body: input.body || "", updated_at: nowSec() };
      list.unshift(n);
      saveLocalNotes(list);
      emit();
      return n;
    }
    const res = await api("/api/notes", { method: "POST", body: { title: input.title || "", body: input.body || "" } });
    await refresh();
    return res && res.note ? res.note : res;
  }

  async function updateNote(id, patch) {
    if (state.mode === "local") {
      const list = localNotes();
      const n = list.find(function (x) { return x.id === id; });
      if (!n) return null;
      Object.assign(n, patch || {}, { updated_at: nowSec() });
      saveLocalNotes(list);
      emit();
      return n;
    }
    const res = await api("/api/notes/" + encodeURIComponent(id), { method: "PATCH", body: patch || {} });
    // 便签自动保存不每次全量刷新，避免光标与请求抖动；合并进快照
    if (state.snapshot && state.snapshot.notes) {
      const n = state.snapshot.notes.find(function (x) { return x.id === id; });
      if (n) Object.assign(n, patch || {});
    }
    return res;
  }

  async function deleteNote(id) {
    if (state.mode === "local") {
      saveLocalNotes(localNotes().filter(function (x) { return x.id !== id; }));
      emit();
      return;
    }
    await api("/api/notes/" + encodeURIComponent(id), { method: "DELETE" });
    await refresh();
  }

  async function addFolder(name) {
    name = String(name || "").trim();
    if (!name) throw new Error("文件夹名称不能为空");
    if (state.mode !== "server") throw new Error("文件夹仅在服务器模式下可用");
    const res = await api("/api/folders", { method: "POST", body: { name: name } });
    await refresh();
    return res;
  }

  async function undo(seq) {
    if (state.mode !== "server") throw new Error("仅服务器模式支持撤销");
    const res = await api("/api/undo/" + encodeURIComponent(seq), { method: "POST" });
    await refresh();
    return res;
  }

  // ------------------------------------------------------------ 连接 / 登录 / 迁移
  async function httpJson(url, method, body, token) {
    const headers = { "Content-Type": "application/json" };
    if (token) headers.Authorization = "Bearer " + token;
    let resp;
    try { resp = await fetch(url, { method: method || "GET", headers: headers, body: body ? JSON.stringify(body) : undefined }); }
    catch (e) { throw new Error("无法连接服务器：" + e.message); }
    const text = await resp.text();
    let data = null;
    try { data = text ? JSON.parse(text) : null; } catch (e) { data = null; }
    if (!resp.ok) {
      let msg = "请求失败（HTTP " + resp.status + "）";
      if (data && data.error && data.error.message) msg = data.error.message;
      throw new Error(msg);
    }
    return data;
  }

  async function login(url, username, password) {
    url = String(url || "").trim().replace(/\/+$/, "");
    if (!url) throw new Error("请填写服务器地址");
    const data = await httpJson(url + "/api/auth/login", "POST", { username: username, password: password });
    state.server = { url: url, token: data.token, user: data.user };
    state.mode = "server";
    S.write("server", state.server);
    state.snapshot = null;
    await refresh();
    startPolling();
    emit();
    return state.server;
  }

  async function register(url, username, password) {
    url = String(url || "").trim().replace(/\/+$/, "");
    if (!url) throw new Error("请填写服务器地址");
    await httpJson(url + "/api/auth/register", "POST", { username: username, password: password });
    return login(url, username, password);
  }

  function disconnect() {
    stopPolling();
    state.server = null;
    state.mode = "local";
    state.snapshot = null;
    state.seq = 0;
    S.write("server", null);
    emit();
    return { todos: localTasks().length, notes: localNotes().length };
  }

  async function testHealth(url) {
    url = String(url || "").trim().replace(/\/+$/, "");
    const data = await httpJson(url + "/api/health", "GET");
    return data;
  }

  async function migrateLocal() {
    if (state.mode !== "server") throw new Error("请先连接服务器");
    const todos = localTasks();
    const notes = localNotes();
    let tasksDone = 0, notesDone = 0;
    for (const t of todos) {
      try {
        await api("/api/tasks", { method: "POST", body: { title: t.title, description: t.description || "", due: t.due || "", source: "migrate" } });
        tasksDone++;
      } catch (e) { /* 继续上传其余 */ }
    }
    for (const n of notes) {
      try {
        await api("/api/notes", { method: "POST", body: { title: n.title || "", body: n.body || "" } });
        notesDone++;
      } catch (e) { /* ignore */ }
    }
    if (tasksDone > 0) saveLocalTasks([]);
    if (notesDone > 0) saveLocalNotes([]);
    S.write("migrated", { at: nowSec(), tasks: tasksDone, notes: notesDone });
    await refresh();
    return { tasks: tasksDone, notes: notesDone };
  }

  function localSummary() {
    return { tasks: localTasks().length, notes: localNotes().length };
  }

  // ------------------------------------------------------------ 轮询（服务器模式）
  function startPolling() {
    stopPolling();
    state.pollTimer = setInterval(async function () {
      if (!document.hidden && state.mode === "server" && baseUrl()) {
        try { await refresh(); } catch (e) { /* 静默重试 */ }
      }
    }, 5000);
  }
  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  async function init() {
    if (state.mode === "server" && state.server && state.server.token && baseUrl()) {
      try {
        await refresh();
      } catch (e) {
        // 服务器暂时不可达：保留服务器配置，轮询会在恢复后自动同步
        state.snapshot = null;
      }
      startPolling();
    }
  }

  async function createAiJob(payload) { return api("/api/ai/jobs", { method: "POST", body: payload }); }
  async function listAiJobs() { return api("/api/ai/jobs"); }
  async function getAiJob(id) { return api("/api/ai/jobs/" + encodeURIComponent(id)); }
  async function retryAiJob(id, text) { return api("/api/ai/jobs/" + encodeURIComponent(id) + "/retry", { method: "POST", body: { text: text } }); }
  async function deleteAiJob(id) { return api("/api/ai/jobs/" + encodeURIComponent(id), { method: "DELETE" }); }
  async function applyAiJob(id, selections) { return api("/api/ai/jobs/" + encodeURIComponent(id) + "/apply", { method: "POST", body: { selections: selections } }); }
  async function getAiConfigs() { return api("/api/ai/configs"); }
  async function saveAiConfigs(payload) { return api("/api/ai/configs", { method: "PUT", body: payload }); }
  async function aiProviders() { return api("/api/ai/providers"); }
  async function aiTest(payload) { return api("/api/ai/test", { method: "POST", body: payload }); }
  async function aiUsage(days, kind) { return api("/api/ai/usage?days=" + (days || 30) + (kind ? "&kind=" + kind : "")); }
  async function tokensList() { return api("/api/tokens"); }
  async function tokensCreate(name, scope) { return api("/api/tokens", { method: "POST", body: { name: name, scope: scope } }); }
  async function tokensRevoke(id) { return api("/api/tokens/" + encodeURIComponent(id), { method: "DELETE" }); }

  window.Data = {
    state: state,
    onChange: onChange, emit: emit,
    mode: function () { return state.mode; },
    serverInfo: function () { return state.server; },
    baseUrl: baseUrl,
    api: api,
    init: init, refresh: refresh,
    tasks: tasks, notes: notes, folders: folders, changes: changes,
    addTask: addTask, updateTask: updateTask, setTaskDone: setTaskDone, deleteTask: deleteTask,
    addNote: addNote, updateNote: updateNote, deleteNote: deleteNote,
    addFolder: addFolder, undo: undo,
    login: login, register: register, disconnect: disconnect, testHealth: testHealth,
    migrateLocal: migrateLocal, localSummary: localSummary,
    startPolling: startPolling, stopPolling: stopPolling,
    createAiJob: createAiJob, listAiJobs: listAiJobs, getAiJob: getAiJob, retryAiJob: retryAiJob,
    deleteAiJob: deleteAiJob, applyAiJob: applyAiJob,
    getAiConfigs: getAiConfigs, saveAiConfigs: saveAiConfigs, aiProviders: aiProviders,
    aiTest: aiTest, aiUsage: aiUsage,
    tokensList: tokensList, tokensCreate: tokensCreate, tokensRevoke: tokensRevoke,
    PREFIX: PREFIX,
  };
})();
