/* Aperio v0.2 主窗逻辑（原生 JS，无构建、无 CDN）
 * 负责：侧栏折叠、页面导航、总览、待办、便签、文本工具、番茄钟、设置页（快捷键 / 悬浮球 / 数据中心 / Agent / 后端地址）。
 * 重制工作台见 lanxin.js；AI 整理与模型配置见 ai.js。
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const S = window.Store;
  const D = window.Data;
  const I = window.AperioIcons;

  function invoke(cmd, args) {
    const core = window.__TAURI__ && window.__TAURI__.core;
    return core ? core.invoke(cmd, args || {}) : Promise.resolve(null);
  }

  function toast(msg, kind) {
    const el = $("toast");
    if (!el) return;
    el.setAttribute("role", kind === "err" ? "alert" : "status");
    el.textContent = msg;
    el.className = "toast show " + (kind || "");
    clearTimeout(toast._t);
    toast._t = setTimeout(() => el.classList.remove("show"), 2600);
  }

  // ---------------- 弹窗可访问性：焦点进入 / 陷阱 / 归还 / Esc 关闭 ----------------
  const modalStack = [];
  const FOCUSABLE = 'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])';

  function focusablesIn(root) {
    if (!root) return [];
    return Array.prototype.filter.call(root.querySelectorAll(FOCUSABLE), (el) => {
      return el.offsetWidth > 0 || el.offsetHeight > 0 || el.getClientRects().length > 0;
    });
  }

  function openModal(mask, focusEl) {
    if (!mask) return;
    if (modalStack.indexOf(mask) < 0) {
      mask._prevFocus = document.activeElement;
      modalStack.push(mask);
    }
    mask.classList.remove("hidden");
    const dlg = mask.querySelector(".modal") || mask;
    const target = focusEl || (dlg.querySelector("input:not([type=checkbox]):not([disabled]), select:not([disabled]), textarea:not([disabled])") || dlg);
    if (target && target.focus) target.focus();
  }

  function closeModal(mask) {
    if (!mask) return;
    const wasOpen = !mask.classList.contains("hidden") || modalStack.indexOf(mask) >= 0;
    mask.classList.add("hidden");
    const i = modalStack.indexOf(mask);
    if (i >= 0) modalStack.splice(i, 1);
    const prev = mask._prevFocus;
    mask._prevFocus = null;
    if (wasOpen && prev && prev.focus && document.contains(prev)) {
      try { prev.focus(); } catch (e) { /* ignore */ }
    }
  }

  function closeTopModal() {
    if (!modalStack.length) return false;
    closeModal(modalStack[modalStack.length - 1]);
    return true;
  }

  function modalOpen() {
    return modalStack.length > 0;
  }

  function trapModalTab(e) {
    if (!modalStack.length) return false;
    const top = modalStack[modalStack.length - 1];
    const dlg = top.querySelector(".modal") || top;
    const list = focusablesIn(dlg);
    if (!list.length) { e.preventDefault(); if (dlg.focus) dlg.focus(); return true; }
    const first = list[0], last = list[list.length - 1];
    const active = document.activeElement;
    if (!dlg.contains(active)) { e.preventDefault(); (e.shiftKey ? last : first).focus(); return true; }
    if (e.shiftKey && active === first) { e.preventDefault(); last.focus(); return true; }
    if (!e.shiftKey && active === last) { e.preventDefault(); first.focus(); return true; }
    return false;
  }

  // ---------------- 异步按钮状态 ----------------
  function setBusy(btn, busy, opts) {
    if (!btn) return;
    const o = opts || {};
    const label = btn.querySelector(".btn-label");
    if (busy) {
      if (btn._idleHtml == null) {
        btn._idleHtml = label ? label.innerHTML : btn.innerHTML;
        btn._idleLabel = label ? label.textContent : "";
      }
      btn.disabled = true;
      btn.setAttribute("aria-busy", "true");
      if (o.busyText) {
        if (label) label.textContent = o.busyText;
        else btn.textContent = o.busyText;
      }
    } else {
      btn.disabled = false;
      btn.removeAttribute("aria-busy");
      if (btn._idleHtml != null) {
        const idle = btn._idleHtml;
        btn._idleHtml = null;
        if (label) label.innerHTML = idle;
        else btn.innerHTML = idle;
      }
      if (I) I.apply(btn);
    }
  }

  function esc(s) {
    return String(s == null ? "" : s).replace(/&/g, "&amp;").replace(/</g, "&lt;")
      .replace(/>/g, "&gt;").replace(/"/g, "&quot;").replace(/'/g, "&#39;");
  }

  function pad2(n) { return String(n).padStart(2, "0"); }

  function fmtTime(ts) {
    if (!ts) return "";
    const d = new Date(Number(ts) * 1000);
    if (isNaN(d.getTime())) return "";
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function fmtDateTime(ts) {
    if (!ts) return "";
    let d = ts;
    if (typeof ts === "number") d = new Date(ts * 1000);
    else d = new Date(ts);
    if (isNaN(d.getTime())) return String(ts).slice(0, 16);
    return d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  async function copyText(text) {
    try {
      const clip = window.__TAURI__ && window.__TAURI__.clipboardManager;
      if (clip && clip.writeText) { await clip.writeText(text); return true; }
    } catch (e) { /* fallthrough */ }
    try { await navigator.clipboard.writeText(text); return true; } catch (e) { return false; }
  }

  function setResult(el, text, kind) {
    if (!el) return;
    el.textContent = text || "";
    el.className = "result-box" + (kind ? " " + kind : "");
  }

  function getLanxinUrl() {
    return (S.read("lanxin_url", "http://127.0.0.1:8765") || "http://127.0.0.1:8765").replace(/\/+$/, "");
  }

  // ---------------- 工具注册表 ----------------
  const TOOLS = [
    { id: "lanxin", name: "光圈儿聊天记录", desc: "聊天轨迹 · 每日总结 · 飞书推送", icon: "lanxin" },
    { id: "todo", name: "待办", desc: "任务清单 · AI 整理", icon: "todo" },
    { id: "notes", name: "便签", desc: "随手记，自动保存", icon: "notes" },
    { id: "text", name: "文本工具", desc: "JSON · 时间戳 · Base64", icon: "text" },
    { id: "timer", name: "番茄钟", desc: "25 分钟专注", icon: "timer" },
    { id: "settings", name: "设置", desc: "快捷键 · 数据中心 · Agent · AI", icon: "settings" },
  ];

  const PAGE_META = {
    overview: { title: "总览", sub: "轻量个人小工具箱" },
    lanxin: { title: "光圈儿聊天记录", sub: "重制工作台：今天 · 聊天记录 · 每日总结 · 工作台设置（调用本机工作台服务）" },
    todo: { title: "待办", sub: "任务清单与 AI 整理，支持服务器多端同步与变更撤销" },
    notes: { title: "便签", sub: "随手记录，自动保存" },
    text: { title: "文本工具", sub: "JSON 格式化 · 时间戳换算 · Base64（UTF-8）" },
    timer: { title: "番茄钟", sub: "25 分钟专注" },
    settings: { title: "设置", sub: "快捷键 · 悬浮球与工具坞 · 数据中心 · Agent 接入 · AI 整理" },
  };

  // 侧栏顺序：对应快捷键 Alt+1 … Alt+7
  const TOOL_ORDER = ["overview", "lanxin", "todo", "notes", "text", "timer", "settings"];

  let currentTool = "overview";

  // ---------------- 侧栏折叠（点击边缘按钮在图标栏与完整导航间切换，状态持久化） ----------------
  const sidebar = $("sidebar");

  // 收起后悬停在图标上显示名称 + 快捷键 + 一句描述
  let sideTipTimer = 0;
  let sideTipAnchor = null;

  function hideSideTip() {
    clearTimeout(sideTipTimer);
    sideTipAnchor = null;
    const tip = $("sideTip");
    if (tip) {
      tip.classList.remove("show");
      tip.setAttribute("aria-hidden", "true");
    }
  }

  function showSideTip(anchor) {
    const tip = $("sideTip");
    if (!tip || !sidebar.classList.contains("collapsed")) return;
    if (anchor === sideTipAnchor && tip.classList.contains("show")) return;
    sideTipAnchor = anchor;
    let name = "";
    let desc = "";
    let key = "";
    if (anchor.classList.contains("side-status")) {
      const txt = anchor.querySelector(".side-foot-text");
      name = txt ? txt.textContent.trim() : "";
    } else {
      const label = anchor.querySelector(".side-label");
      name = label ? label.textContent.trim() : "";
      desc = anchor.getAttribute("data-tip") || "";
      key = anchor.getAttribute("data-key") || "";
    }
    if (!name) return;
    const tipName = $("sideTipName");
    const tipKey = $("sideTipKey");
    const tipDesc = $("sideTipDesc");
    if (tipName) tipName.textContent = name;
    if (tipKey) {
      tipKey.textContent = key;
      tipKey.classList.toggle("hidden", !key);
    }
    if (tipDesc) {
      tipDesc.textContent = desc;
      tipDesc.classList.toggle("hidden", !desc);
    }
    // 先量后放，避免气泡贴边或盖住内容
    tip.style.visibility = "hidden";
    tip.classList.remove("show");
    tip.setAttribute("aria-hidden", "false");
    const rect = anchor.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();
    const top = Math.max(8, Math.min(window.innerHeight - tipRect.height - 8, rect.top + rect.height / 2 - tipRect.height / 2));
    tip.style.left = Math.round(sidebar.getBoundingClientRect().right + 8) + "px";
    tip.style.top = Math.round(top) + "px";
    tip.style.visibility = "";
    tip.classList.add("show");
  }

  function scheduleSideTip(anchor) {
    clearTimeout(sideTipTimer);
    if (!sidebar.classList.contains("collapsed")) return;
    sideTipTimer = setTimeout(() => showSideTip(anchor), 90);
  }

  function sideTipTarget(node) {
    return node && node.closest ? node.closest(".side-item, .side-status") : null;
  }

  function bindSideTips() {
    sidebar.addEventListener("mouseover", (e) => {
      if (!sidebar.classList.contains("collapsed")) return;
      const target = sideTipTarget(e.target);
      if (target) scheduleSideTip(target);
    });
    sidebar.addEventListener("mouseout", (e) => {
      const target = sideTipTarget(e.target);
      if (!target) return;
      const related = sideTipTarget(e.relatedTarget);
      if (related !== target) hideSideTip();
    });
    sidebar.addEventListener("mouseleave", hideSideTip);
    sidebar.addEventListener("focusin", (e) => {
      const target = sideTipTarget(e.target);
      if (target) showSideTip(target);
    });
    sidebar.addEventListener("focusout", (e) => {
      const target = sideTipTarget(e.target);
      if (!target) return;
      const related = sideTipTarget(e.relatedTarget);
      if (related !== target) hideSideTip();
    });
    window.addEventListener("resize", hideSideTip);
    window.addEventListener("scroll", hideSideTip, true);
    document.addEventListener("keydown", (e) => {
      if (e.key === "Escape") hideSideTip();
    });
  }

  function setSidebarCollapsed(collapsed) {
    hideSideTip();
    sidebar.classList.toggle("collapsed", collapsed);
    const btn = $("btnSidebar");
    if (btn) {
      btn.title = collapsed ? "展开侧栏" : "折叠侧栏";
      btn.setAttribute("aria-label", collapsed ? "展开侧栏" : "折叠侧栏");
    }
    S.write("sidebar_collapsed", collapsed ? "1" : "0");
  }

  function bindSidebar() {
    setSidebarCollapsed(S.read("sidebar_collapsed", "0") === "1");
    $("btnSidebar").addEventListener("click", () => {
      setSidebarCollapsed(!sidebar.classList.contains("collapsed"));
    });
    bindSideTips();
  }

  // ---------------- 页面切换 ----------------
  function updatePageSub() {
    let sub = PAGE_META[currentTool].sub;
    if (currentTool === "overview") {
      sub = "轻量个人小工具箱 · " + (D.mode() === "server" ? "数据存放在服务器" : "数据保存在本机");
    }
    $("pageSub").textContent = sub;
    updatePageMeta();
  }

  // 页头副标题：总览显示今日日期 + 待办/便签概览，其余页面显示所属分类
  function updatePageMeta() {
    const el = $("pageMeta");
    if (!el) return;
    if (currentTool !== "overview") {
      el.textContent = "工具";
      return;
    }
    const now = new Date();
    const week = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][now.getDay()];
    const open = D.tasks().filter((t) => !t.done).length;
    el.textContent = (now.getMonth() + 1) + "月" + now.getDate() + "日 " + week + " · " + open + " 项未完成待办 · " + D.notes().length + " 条便签";
  }

  function showTool(id) {
    if (!PAGE_META[id]) id = "overview";
    hideSideTip();
    currentTool = id;
    document.querySelectorAll(".side-item").forEach((b) => b.classList.toggle("active", b.dataset.tool === id));
    document.querySelectorAll(".page").forEach((p) => p.classList.toggle("hidden", p.id !== "page-" + id));
    const head = $("pageHead");
    if (head) {
      head.classList.toggle("day", id === "overview");
      head.classList.toggle("tool", id !== "overview");
    }
    document.querySelectorAll(".side-item.active").forEach((b) => b.setAttribute("aria-current", "page"));
    document.querySelectorAll(".side-item:not(.active)").forEach((b) => b.removeAttribute("aria-current"));
    $("pageTitle").textContent = PAGE_META[id].title;
    updatePageSub();
    $("pages").scrollTop = 0;
    if (id === "overview") renderOverview();
    if (id === "lanxin" && window.Lanxin) window.Lanxin.onShow();
    if (id === "todo") {
      renderTodos();
      if (window.AperioAI) window.AperioAI.onTodoShow();
    }
    if (id === "notes") renderNotes();
    if (id === "timer") renderTimer();
    if (id === "settings") loadSettingsPage();
  }

  // ---------------- 侧栏底部状态 ----------------
  function updateDataFoot() {
    const info = D.serverInfo();
    const dot = $("dotData");
    const txt = $("txtData");
    const wrap = $("statusData");
    if (D.mode() === "server" && info) {
      const online = !!D.state.snapshot;
      dot.className = "dot " + (online ? "ok" : "warn");
      const user = info.user && info.user.username ? info.user.username : "";
      txt.textContent = "服务器 · " + (user || "已登录");
      if (wrap) wrap.setAttribute("aria-label", "数据模式：服务器 " + info.url + (online ? "（已连接）" : "（离线，等待服务器恢复）"));
    } else {
      dot.className = "dot ok";
      txt.textContent = "本机数据 · v0.2.0";
      if (wrap) wrap.setAttribute("aria-label", "数据模式：本机（localStorage）");
    }
  }

  function updateBadges() {
    const open = D.tasks().filter((t) => !t.done).length;
    $("todoBadge").textContent = String(open);
    $("todoBadge").setAttribute("aria-hidden", "true");
  }

  // ---------------- 总览 ----------------
  let lanxinStatusBusy = false;

  function setLanxinFoot(ok) {
    $("dotLanxin").className = "dot " + (ok ? "ok" : "err");
    $("txtLanxin").textContent = ok ? "聊天服务已连接" : "聊天服务未连接";
    const wrap = $("statusLanxin");
    if (wrap) wrap.setAttribute("aria-label", "聊天工作台服务 " + getLanxinUrl() + (ok ? "（已连接）" : "（未连接）"));
  }

  async function refreshLanxinStatus() {
    const url = getLanxinUrl();
    try {
      const resp = await fetch(url + "/api/health", { method: "GET" });
      if (resp.ok) {
        const data = await resp.json();
        if (data && data.app === "lanxin-gui") {
          setLanxinFoot(true);
          try {
            const st = await (await fetch(url + "/api/status")).json();
            const el = $("ovToday");
            if (el) el.textContent = st.today_count != null ? st.today_count : "–";
          } catch (e) { /* ignore */ }
          return true;
        }
      }
    } catch (e) { /* ignore */ }
    setLanxinFoot(false);
    const el = $("ovToday");
    if (el) el.textContent = "–";
    return false;
  }

  function renderOverview() {
    const todos = D.tasks();
    const notes = D.notes();
    $("ovTodo").textContent = String(todos.filter((t) => !t.done).length);
    $("ovNotes").textContent = String(notes.length);
    $("ovTime").textContent = String(TOOLS.length);
    const grid = $("toolGrid");
    grid.innerHTML = "";
    TOOLS.forEach((t) => {
      const b = document.createElement("button");
      b.className = "tool-card";
      b.innerHTML = '<span class="t-ico" data-icon="' + t.icon + '"></span><span><div class="t-name">' +
        esc(t.name) + '</div><div class="t-desc">' + esc(t.desc) + "</div></span>";
      b.addEventListener("click", () => showTool(t.id));
      grid.appendChild(b);
    });
    if (I) I.apply(grid);
    renderChanges();
    refreshLanxinStatus();
  }

  function renderChanges() {
    const box = $("ovChanges");
    if (!box) return;
    if (D.mode() !== "server") {
      box.innerHTML = '<div class="muted">连接服务器后，这里显示最近的改动记录，可逐条撤销。</div>';
      return;
    }
    const list = D.changes();
    if (!list.length) {
      box.innerHTML = '<div class="muted">暂无变更记录。</div>';
      return;
    }
    box.innerHTML = "";
    list.forEach((c) => {
      const row = document.createElement("div");
      row.className = "search-row";
      const kind = c.kind || "";
      const actor = c.actor || "";
      const when = fmtDateShort(c.created_at);
      row.innerHTML = '<span class="s-time" style="flex-basis:74px">' + esc(when) + '</span>' +
        '<span class="s-chat">' + esc(kindLabel(kind)) + '</span>' +
        '<span class="s-who">' + esc(actorLabel(actor)) + '</span>' +
        '<span class="s-text">' + esc(c.summary || "") + (c.undone_at ? ' <span class="badge-status">已撤销</span>' : "") + "</span>";
      if (!c.undone_at && c.seq != null) {
        const btn = document.createElement("button");
        btn.className = "btn sm ghost";
        btn.textContent = "撤销";
        btn.addEventListener("click", async () => {
          btn.disabled = true;
          try {
            await D.undo(c.seq);
            toast("已撤销该变更", "ok");
          } catch (e) {
            toast(e.message || "撤销失败", "err");
            btn.disabled = false;
          }
        });
        row.appendChild(btn);
      }
      box.appendChild(row);
    });
  }

  function fmtDateShort(ts) {
    if (!ts) return "";
    const d = new Date(Number(ts) * 1000);
    if (isNaN(d.getTime())) return "";
    return pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " + pad2(d.getHours()) + ":" + pad2(d.getMinutes());
  }

  function kindLabel(kind) {
    const map = {
      task_add: "新增待办", task_edit: "编辑待办", task_done: "完成待办", task_reopen: "恢复待办",
      task_delete: "删除待办", note_add: "新增便签", note_edit: "编辑便签", note_delete: "删除便签",
      folder_add: "新建分组", folder_delete: "删除分组", ai_apply: "AI 生成待办", undo: "撤销",
    };
    return map[kind] || kind;
  }

  function actorLabel(actor) {
    const map = { manual: "本机", agent: "Agent", ai: "AI 整理", migrate: "迁移", undo: "撤销", system: "系统" };
    return map[actor] || actor;
  }

  // ---------------- 待办 ----------------
  let todoFilterMode = "open";

  function renderTodos() {
    const all = D.tasks();
    const openCount = all.filter((t) => !t.done).length;
    $("todoBadge").textContent = String(openCount);
    $("todoBadge").setAttribute("aria-hidden", "true");
    $("todoStats").textContent = openCount + " 项未完成 · " + (all.length - openCount) + " 项已完成";
    const live = $("todoLive");
    if (live) {
      const phrase = openCount + " 项未完成待办";
      if (live.textContent !== phrase) live.textContent = phrase;
    }

    let list;
    if (todoFilterMode === "open") list = all.filter((t) => !t.done);
    else if (todoFilterMode === "done") list = all.filter((t) => t.done);
    else list = all;

    const box = $("todoList");
    box.innerHTML = "";
    if (!list.length) {
      const empty = document.createElement("div");
      empty.className = "empty-state";
      const text = document.createElement("p");
      text.textContent = todoFilterMode === "open" ? "还没有未完成的待办，添加一条，或在上面把一段话交给 AI 整理。"
        : (todoFilterMode === "done" ? "还没有已完成的待办。" : "还没有待办，添加一条吧。");
      empty.appendChild(text);
      if (todoFilterMode !== "done") {
        const act = document.createElement("button");
        act.className = "btn sm";
        act.textContent = "添加一条待办";
        act.addEventListener("click", () => { $("todoInput").focus(); });
        empty.appendChild(act);
      }
      box.appendChild(empty);
    }
    list.forEach((t) => {
      const item = document.createElement("div");
      item.className = "todo-item" + (t.done ? " done" : "");

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = !!t.done;
      cb.title = t.done ? "标记为未完成" : "标记为已完成";
      cb.addEventListener("change", async () => {
        try {
          await D.setTaskDone(t.id, cb.checked);
        } catch (e) {
          cb.checked = !cb.checked;
          toast(e.message || "操作失败", "err");
        }
      });

      const txt = document.createElement("span");
      txt.className = "txt";
      const titleDiv = document.createElement("div");
      titleDiv.textContent = t.title || "(无标题)";
      txt.appendChild(titleDiv);
      if (t.description) {
        const desc = document.createElement("div");
        desc.className = "t-desc";
        desc.textContent = t.description;
        txt.appendChild(desc);
      }

      const tags = document.createElement("span");
      tags.className = "tags";
      if (t.due) {
        const p = document.createElement("span");
        p.className = "tag-pill due";
        p.textContent = "截止 " + t.due;
        tags.appendChild(p);
      }
      if (t.folder) {
        const p = document.createElement("span");
        p.className = "tag-pill";
        p.textContent = "分组：" + t.folder;
        tags.appendChild(p);
      }
      if (t.source && t.source !== "manual") {
        const p = document.createElement("span");
        p.className = "tag-pill ai";
        p.textContent = t.source === "ai" ? "AI 整理" : (t.source === "agent" ? "Agent" : (t.source === "migrate" ? "迁移" : t.source));
        tags.appendChild(p);
      }

      const meta = document.createElement("span");
      meta.className = "todo-meta";
      meta.textContent = fmtDateShort(t.created_at);

      const del = document.createElement("button");
      del.className = "del";
      del.title = "删除";
      del.setAttribute("aria-label", "删除待办：" + (t.title || ""));
      del.innerHTML = I ? I.get("close") : "×";
      del.addEventListener("click", async () => {
        try {
          await D.deleteTask(t.id);
          toast("待办已删除", "ok");
        } catch (e) { toast(e.message || "删除失败", "err"); }
      });

      item.appendChild(cb);
      item.appendChild(txt);
      if (tags.childElementCount) item.appendChild(tags);
      item.appendChild(meta);
      item.appendChild(del);
      box.appendChild(item);
    });

    // 撤销上次变更（仅服务器模式，取最新一条未撤销）
    const undoBtn = $("todoUndoBtn");
    let last = null;
    if (D.mode() === "server") {
      last = D.changes().find((c) => !c.undone_at && c.seq != null);
    }
    if (last) {
      undoBtn.style.display = "";
      undoBtn.textContent = "撤销上次变更（" + kindLabel(last.kind) + "）";
      undoBtn.onclick = async () => {
        undoBtn.disabled = true;
        try {
          await D.undo(last.seq);
          toast("已撤销", "ok");
        } catch (e) { toast(e.message || "撤销失败", "err"); }
        undoBtn.disabled = false;
      };
    } else {
      undoBtn.style.display = "none";
    }
  }

  async function addTodo() {
    const input = $("todoInput");
    const title = input.value.trim();
    if (!title) { input.focus(); return; }
    try {
      await D.addTask({ title: title });
      input.value = "";
      input.focus();
    } catch (e) {
      toast(e.message || "添加失败", "err");
    }
  }

  // ---------------- 便签 ----------------
  let activeNoteId = null;
  let noteDirty = false;
  let noteSaveTimer = null;
  let noteSaving = false;

  function renderNoteList(notes) {
    const box = $("notesList");
    box.innerHTML = "";
    if (!notes.length) {
      box.appendChild(noteEmptyState());
      return;
    }
    notes.forEach((n) => {
      const row = document.createElement("button");
      row.className = "note-row" + (n.id === activeNoteId ? " active" : "");
      row.dataset.id = n.id;
      row.innerHTML = '<div class="n-title">' + esc(n.title || "无标题") + '</div><div class="n-date">' +
        esc(fmtDateShort(n.updated_at)) + "</div>";
      row.addEventListener("click", () => {
        if (noteDirty) flushNoteSave();
        loadNote(n.id);
      });
    box.appendChild(row);
    });
  }

  function noteEmptyState() {
    const wrap = document.createElement("div");
    wrap.className = "empty-state empty-state-inline";
    const text = document.createElement("p");
    text.textContent = "暂无便签，从第一条随手记开始。";
    const act = document.createElement("button");
    act.className = "btn sm";
    act.textContent = "新建便签";
    act.addEventListener("click", () => newNote());
    wrap.appendChild(text);
    wrap.appendChild(act);
    return wrap;
  }

  function loadNote(id) {
    const notes = D.notes();
    const n = notes.find((x) => x.id === id);
    if (!n) return;
    activeNoteId = id;
    noteDirty = false;
    $("noteTitle").value = n.title || "";
    $("noteBody").value = n.body || "";
    $("noteMeta").textContent = "更新于 " + fmtTime(n.updated_at);
    renderNoteList(notes);
  }

  function renderNotes(selectId) {
    const notes = D.notes();
    if (selectId && notes.some((n) => n.id === selectId)) {
      loadNote(selectId);
      return;
    }
    if (!notes.length) {
      activeNoteId = null;
      noteDirty = false;
      const nlist = $("notesList");
      nlist.innerHTML = "";
      nlist.appendChild(noteEmptyState());
      $("noteTitle").value = "";
      $("noteBody").value = "";
      $("noteMeta").textContent = "";
      return;
    }
    const cur = notes.find((n) => n.id === activeNoteId);
    if (!cur) {
      loadNote(notes[0].id);
      return;
    }
    renderNoteList(notes);
    if (!noteDirty) {
      const focused = document.activeElement === $("noteBody") || document.activeElement === $("noteTitle");
      if (!focused) {
        $("noteTitle").value = cur.title || "";
        $("noteBody").value = cur.body || "";
      }
      $("noteMeta").textContent = "更新于 " + fmtTime(cur.updated_at);
    }
  }

  function scheduleNoteSave() {
    noteDirty = true;
    $("noteMeta").textContent = "编辑中…";
    clearTimeout(noteSaveTimer);
    noteSaveTimer = setTimeout(flushNoteSave, 700);
  }

  async function flushNoteSave() {
    clearTimeout(noteSaveTimer);
    if (!noteDirty || noteSaving) return;
    noteSaving = true;
    const title = $("noteTitle").value;
    const body = $("noteBody").value;
    try {
      if (!activeNoteId) {
        if (!title.trim() && !body.trim()) { noteDirty = false; noteSaving = false; return; }
        const res = await D.addNote({ title: title, body: body });
        const n = res && res.note ? res.note : res;
        if (n && n.id) activeNoteId = n.id;
      } else {
        const res = await D.updateNote(activeNoteId, { title: title, body: body });
        if (res && res.note) {
          const i = D.state.snapshot && D.state.snapshot.notes ? D.state.snapshot.notes.findIndex((x) => x.id === activeNoteId) : -1;
          if (i >= 0) Object.assign(D.state.snapshot.notes[i], res.note);
        }
      }
      noteDirty = false;
      $("noteMeta").textContent = "已保存 · " + fmtDateTime(new Date());
      const notes = D.notes();
      renderNoteList(notes);
      if (D.mode() === "server") D.refresh().catch(() => {});
    } catch (e) {
      $("noteMeta").textContent = "保存失败：" + (e.message || "网络错误") + "（内容保留，稍后重试）";
    } finally {
      noteSaving = false;
    }
  }

  function newNote() {
    if (noteDirty) flushNoteSave();
    activeNoteId = null;
    noteDirty = false;
    $("noteTitle").value = "";
    $("noteBody").value = "";
    $("noteMeta").textContent = "新便签：输入后自动保存";
    renderNoteList(D.notes());
    $("noteTitle").focus();
  }

  async function deleteNote() {
    if (!activeNoteId) { toast("请先选择要删除的便签", ""); return; }
    if (!confirm("确定删除这条便签吗？")) return;
    const id = activeNoteId;
    clearTimeout(noteSaveTimer);
    noteDirty = false;
    try {
      await D.deleteNote(id);
      activeNoteId = null;
      renderNotes();
      toast("便签已删除", "ok");
    } catch (e) { toast(e.message || "删除失败", "err"); }
  }

  function notesOnDataChange() {
    if (noteDirty || noteSaving) renderNoteList(D.notes());
    else renderNotes();
  }

  // ---------------- 文本工具 ----------------
  function jsonFormat(minify) {
    const raw = $("jsonInput").value.trim();
    if (!raw) { setResult($("jsonResult"), "请输入 JSON"); return; }
    try {
      const obj = JSON.parse(raw);
      setResult($("jsonResult"), minify ? JSON.stringify(obj) : JSON.stringify(obj, null, 2));
    } catch (e) {
      setResult($("jsonResult"), "解析失败：" + e.message, "err");
    }
  }

  function tsConvert() {
    const raw = $("tsInput").value.trim();
    if (!raw) { setResult($("tsResult"), "请输入时间戳或日期字符串"); return; }
    let d;
    if (/^\d+$/.test(raw)) {
      const n = Number(raw);
      d = new Date(raw.length >= 13 ? n : n * 1000);
    } else {
      d = new Date(raw);
    }
    if (isNaN(d.getTime())) { setResult($("tsResult"), "无法解析：请输入 Unix 时间戳或日期（如 2026-12-22 08:00:00）", "err"); return; }
    const local = d.getFullYear() + "-" + pad2(d.getMonth() + 1) + "-" + pad2(d.getDate()) + " " +
      pad2(d.getHours()) + ":" + pad2(d.getMinutes()) + ":" + pad2(d.getSeconds());
    setResult($("tsResult"), "本地时间：" + local + "\nUTC：" + d.toISOString() +
      "\n秒级时间戳：" + Math.floor(d.getTime() / 1000) + "\n毫秒时间戳：" + d.getTime());
  }

  function b64Encode() {
    try {
      const bytes = new TextEncoder().encode($("b64Input").value);
      let bin = "";
      bytes.forEach((b) => { bin += String.fromCharCode(b); });
      setResult($("b64Result"), btoa(bin));
    } catch (e) { setResult($("b64Result"), "编码失败：" + e.message, "err"); }
  }

  function b64Decode() {
    try {
      const bin = atob($("b64Input").value.trim());
      const bytes = Uint8Array.from(bin, (c) => c.charCodeAt(0));
      setResult($("b64Result"), new TextDecoder().decode(bytes));
    } catch (e) { setResult($("b64Result"), "解码失败：请输入合法的 Base64", "err"); }
  }

  // ---------------- 番茄钟 ----------------
  const timer = { total: 25 * 60, remain: 25 * 60, running: false, handle: null };
  function renderTimer() {
    const m = Math.floor(timer.remain / 60);
    const s = timer.remain % 60;
    $("timerDisplay").textContent = pad2(m) + ":" + pad2(s);
    $("timerState").textContent = timer.running ? "专注中…" : (timer.remain === timer.total ? "专注 25 分钟" : "已暂停");
  }
  function timerTick() {
    if (timer.remain <= 0) {
      clearInterval(timer.handle);
      timer.running = false;
      timer.remain = timer.total;
      renderTimer();
      toast("专注时间到，休息一下吧", "ok");
      return;
    }
    timer.remain -= 1;
    renderTimer();
  }
  function timerStart() {
    if (timer.running) return;
    timer.running = true;
    timer.handle = setInterval(timerTick, 1000);
    renderTimer();
  }
  function timerPause() {
    timer.running = false;
    clearInterval(timer.handle);
    renderTimer();
  }
  function timerReset() {
    timerPause();
    timer.remain = timer.total;
    renderTimer();
  }

  // ---------------- 设置页：全局快捷键 ----------------
  const sc = { shortcut: "Ctrl+Alt+Space", enabled: true, loaded: false };
  let scRecording = false;

  function prettyAccel(accel) {
    return String(accel || "").split("+").map((p) => {
      const x = p.trim();
      if (/^ctrl$/i.test(x)) return "Ctrl";
      if (/^alt$/i.test(x)) return "Alt";
      if (/^shift$/i.test(x)) return "Shift";
      if (/^(super|meta|win|cmd|command)$/i.test(x)) return "Win";
      if (/^space$/i.test(x)) return "Space";
      return x;
    }).join(" + ");
  }

  function refreshShortcutDisplay() {
    $("scDisplay").textContent = prettyAccel(sc.shortcut);
    $("scEnabled").checked = !!sc.enabled;
  }

  function keyToAccel(e) {
    const k = e.key;
    if (!k) return null;
    const mods = [];
    if (e.ctrlKey) mods.push("Ctrl");
    if (e.altKey) mods.push("Alt");
    if (e.shiftKey) mods.push("Shift");
    if (e.metaKey) mods.push("Super");
    if (k === "Control" || k === "Alt" || k === "Shift" || k === "Meta") return null;
    let main = null;
    if (/^F([1-9]|1[0-9]|2[0-4])$/.test(k)) {
      main = k;
    } else if (k === " ") {
      main = "Space";
    } else if (k === "Escape") {
      return null;
    } else if (/^[a-zA-Z0-9]$/.test(k) || k.length === 1) {
      const code = e.code || "";
      if (/^Key[A-Z]$/.test(code)) main = code.slice(3);
      else if (/^Digit[0-9]$/.test(code)) main = code.slice(5);
      else if (/^Numpad[0-9]$/.test(code)) main = "Num" + code.slice(6);
      else if (code === "Backquote") main = "`";
      else if (code === "Backslash") main = "\\";
      else if (code === "BracketLeft") main = "[";
      else if (code === "BracketRight") main = "]";
      else if (code === "Comma") main = ",";
      else if (code === "Period") main = ".";
      else if (code === "Semicolon") main = ";";
      else if (code === "Slash") main = "/";
      else if (code === "Minus") main = "-";
      else if (code === "Equal") main = "=";
      else if (code === "Quote") main = "'";
      else main = k.toUpperCase();
    } else if (k === "ArrowUp") main = "Up";
    else if (k === "ArrowDown") main = "Down";
    else if (k === "ArrowLeft") main = "Left";
    else if (k === "ArrowRight") main = "Right";
    else if (k === "Backspace") main = "Backspace";
    else if (k === "Delete") main = "Delete";
    else if (k === "Enter") main = "Enter";
    else if (k === "Tab") main = "Tab";
    else if (k === "Home" || k === "End" || k === "PageUp" || k === "PageDown" || k === "Insert") main = k;
    else return null;
    if (main == null) return null;
    if (!/^F\d+$/.test(main) && mods.length === 0) {
      return { error: "快捷键需包含至少一个修饰键（Ctrl / Alt / Shift / Win）或为 F1–F24 功能键" };
    }
    return { accel: mods.concat([main]).join("+") };
  }

  function beginRecord() {
    scRecording = true;
    $("scDisplay").classList.add("recording");
    $("scDisplay").textContent = "请按下新的组合键…（Esc 取消）";
    $("scRecord").textContent = "取消录制";
    setResult($("scResult"), "");
  }

  function endRecord() {
    scRecording = false;
    $("scDisplay").classList.remove("recording");
    $("scRecord").textContent = "录制";
    refreshShortcutDisplay();
  }

  async function applyShortcut(accel) {
    setResult($("scResult"), "正在应用快捷键 " + prettyAccel(accel) + " …");
    let res = null;
    try { res = await invoke("set_shortcut", { accelerator: accel }); }
    catch (e) { setResult($("scResult"), "调用失败：" + (e && e.message ? e.message : e), "err"); endRecord(); return; }
    if (res == null) {
      sc.shortcut = accel;
      S.write("shortcut_local", accel);
      endRecord();
      setResult($("scResult"), "已保存为 " + prettyAccel(accel) + "（桌面版生效）", "ok");
      return;
    }
    if (res.ok) {
      sc.shortcut = res.shortcut || accel;
      sc.enabled = true;
      endRecord();
      setResult($("scResult"), "已更新全局快捷键：" + prettyAccel(sc.shortcut), "ok");
      toast("快捷键已更新", "ok");
    } else {
      endRecord();
      setResult($("scResult"), res.error || "快捷键注册失败（可能被其他程序占用）", "err");
      refreshShortcutDisplay();
    }
  }

  async function loadShortcutPanel() {
    let st = null;
    try { st = await invoke("get_settings"); } catch (e) { st = null; }
    if (st && st.shortcut) {
      sc.shortcut = st.shortcut;
      sc.enabled = st.shortcut_enabled !== false;
      sc.loaded = true;
      refreshShortcutDisplay();
      if (st.shortcut_error) setResult($("scResult"), st.shortcut_error, "err");
      else if (!scRecording) setResult($("scResult"), "");
    } else {
      sc.shortcut = S.read("shortcut_local", "Ctrl+Alt+Space") || "Ctrl+Alt+Space";
      sc.enabled = true;
      refreshShortcutDisplay();
      if (!scRecording) setResult($("scResult"), "当前在浏览器中预览：快捷键设置仅桌面版生效", "");
    }
  }

  // ---------------- 设置页：悬浮球与工具坞 ----------------
  let dockEdge = "right";

  async function loadDockPanel() {
    let st = null;
    try { st = await invoke("get_settings"); } catch (e) { st = null; }
    if (st && st.dock) {
      $("dockEnabled").checked = st.dock.enabled !== false;
      dockEdge = st.dock.edge === "left" ? "left" : "right";
    } else {
      dockEdge = S.read("dock_edge", "right") === "left" ? "left" : "right";
      $("dockEnabled").checked = true;
    }
    setDockEdgeUI();
  }

  function setDockEdgeUI() {
    document.querySelectorAll("#dockEdgeSeg button").forEach((b) => b.classList.toggle("active", b.dataset.edge === dockEdge));
  }

  async function onDockEdgeClick(edge) {
    const old = dockEdge;
    dockEdge = edge;
    setDockEdgeUI();
    try {
      const res = await invoke("dock_set_edge", { edge: edge });
      if (res === null) { S.write("dock_edge", edge); return; }
    } catch (e) {
      dockEdge = old;
      setDockEdgeUI();
      toast("切换贴靠边缘失败：" + (e && e.message ? e.message : e), "err");
    }
  }

  async function onDockEnabledChange() {
    const enabled = $("dockEnabled").checked;
    try {
      await invoke("dock_set_enabled", { enabled: enabled });
      toast(enabled ? "已显示桌面悬浮球" : "已隐藏桌面悬浮球", "ok");
    } catch (e) {
      $("dockEnabled").checked = !enabled;
      toast("切换失败：" + (e && e.message ? e.message : e), "err");
    }
  }

  // ---------------- 设置页：数据中心 ----------------
  function renderDataCenter() {
    const mode = D.mode();
    const info = D.serverInfo();
    const stateEl = $("dsState");
    const subEl = $("dsStateSub");
    if (mode === "server" && info) {
      stateEl.textContent = "已连接服务器";
      stateEl.className = "badge-status ok";
      const user = info.user && info.user.username ? info.user.username : "已登录";
      const online = !!D.state.snapshot;
      subEl.textContent = "当前用户：" + user + " · " + info.url + (online ? "（在线）" : "（离线，使用缓存数据）") + " · 待办/便签保存在服务器 SQLite";
      $("dsDisconnect").classList.remove("hidden");
      if (!$("dsUrl").value) $("dsUrl").value = info.url;
    } else {
      stateEl.textContent = "本机数据";
      stateEl.className = "badge-status";
      subEl.textContent = "待办、便签保存在本机 WebView 数据目录；连接服务器后统一存放在服务器。";
      $("dsDisconnect").classList.add("hidden");
      if (!$("dsUrl").value) $("dsUrl").value = "http://127.0.0.1:8790";
    }
    const sum = D.localSummary();
    if (mode === "server") {
      $("dsMigrateInfo").textContent = (sum.tasks + sum.notes) > 0
        ? "本机尚有 " + sum.tasks + " 条待办、" + sum.notes + " 条便签，可一键上传到服务器。"
        : "本机没有待迁移的数据。";
      $("dsMigrate").disabled = (sum.tasks + sum.notes) === 0;
    } else {
      $("dsMigrateInfo").textContent = "本机当前 " + sum.tasks + " 条待办、" + sum.notes + " 条便签。连接服务器后如本机有数据，可一键上传到服务器。";
      $("dsMigrate").disabled = true;
    }
    renderAgentSection();
    updateDataFoot();
  }

  async function doLogin(isRegister) {
    const url = $("dsUrl").value.trim().replace(/\/+$/, "");
    const username = $("dsUser").value.trim();
    const password = $("dsPass").value;
    if (!url) { setResult($("dsResult"), "请填写服务器地址", "err"); return; }
    if (!username) { setResult($("dsResult"), "请填写用户名", "err"); return; }
    if (!password) { setResult($("dsResult"), "请填写密码", "err"); return; }
    setResult($("dsResult"), isRegister ? "正在注册并登录…" : "正在登录…");
    try {
      if (isRegister) await D.register(url, username, password);
      else await D.login(url, username, password);
      $("dsPass").value = "";
      setResult($("dsResult"), (isRegister ? "注册成功，" : "") + "已连接服务器：" + url + "（" + username + "）", "ok");
      toast(isRegister ? "注册成功，已登录" : "已连接服务器", "ok");
      renderDataCenter();
      if (window.AperioAI) window.AperioAI.refreshSettings();
      if (currentTool === "overview") renderOverview();
    } catch (e) {
      setResult($("dsResult"), (isRegister ? "注册失败：" : "登录失败：") + (e.message || e), "err");
    }
  }

  async function testServerHealth() {
    const url = $("dsUrl").value.trim().replace(/\/+$/, "");
    if (!url) { setResult($("dsResult"), "请填写服务器地址", "err"); return; }
    setResult($("dsResult"), "正在测试连接…");
    try {
      const data = await D.testHealth(url);
      setResult($("dsResult"), "连接成功：" + (data.app || "ok") + " · 版本 " + (data.version || "") + " · " + (data.time || ""), "ok");
    } catch (e) {
      setResult($("dsResult"), "连接失败：" + (e.message || e), "err");
    }
  }

  function disconnectServer() {
    if (!confirm("断开服务器后将回到本机数据模式（服务器上的数据不会删除）。确定断开吗？")) return;
    const info = D.disconnect();
    setResult($("dsResult"), "已断开服务器，回到本机模式。", "ok");
    toast("已断开服务器", "ok");
    renderDataCenter();
    if (window.AperioAI) window.AperioAI.refreshSettings();
    if (currentTool === "overview") renderOverview();
  }

  async function migrateLocal() {
    if (D.mode() !== "server") return;
    const sum = D.localSummary();
    if (sum.tasks + sum.notes === 0) { toast("本机没有可迁移的数据", ""); return; }
    if (!confirm("将本机的 " + sum.tasks + " 条待办、" + sum.notes + " 条便签上传到服务器并清空本机数据，继续吗？")) return;
    setResult($("dsResult"), "正在上传本机数据…");
    try {
      const res = await D.migrateLocal();
      setResult($("dsResult"), "迁移完成：上传 " + res.tasks + " 条待办、" + res.notes + " 条便签。", "ok");
      toast("本机数据已迁移到服务器", "ok");
      renderDataCenter();
      renderTodos();
    } catch (e) {
      setResult($("dsResult"), "迁移失败：" + (e.message || e), "err");
    }
  }

  function showServerDocs() {
    setResult($("dsResult"),
      "部署步骤：\n1. 进入 aperio-kit\\server 目录\n2. 运行 run_server.bat（或 python -X utf8 -m uvicorn app.main:app --host 127.0.0.1 --port 8790）\n3. 本页填写 http://127.0.0.1:8790，先注册新账号再登录\n4. 远程部署请加 HTTPS 反向代理并放行端口；详细说明见 server\\README.md", "ok");
  }

  // ---------------- 设置页：Agent 接入 ----------------
  async function renderAgentSection() {
    const server = D.mode() === "server";
    $("agCreate").disabled = !server;
    $("agName").disabled = !server;
    $("agScope").disabled = !server;
    const box = $("agTokens");
    if (!server) {
      box.innerHTML = '<div class="muted">连接服务器并登录后，可创建 Agent 令牌。</div>';
      $("agSnippet").classList.add("hidden");
      return;
    }
    try {
      const data = await D.tokensList();
      const list = Array.isArray(data) ? data : ((data && data.tokens) || []);
      box.innerHTML = "";
      if (!list.length) {
        box.innerHTML = '<div class="muted">还没有令牌。填写名称、选择读写或只读，点击「创建令牌」。</div>';
        return;
      }
      list.forEach((t) => {
        const row = document.createElement("div");
        row.className = "token-row";
        const scope = t.scope === "read" ? "只读" : "读写";
        const last = t.last_used_at ? fmtDateTime(t.last_used_at) : "从未使用";
        row.innerHTML = '<div class="t-main"><div class="t-name">' + esc(t.name || "未命名令牌") +
          '</div><div class="t-sub">' + scope + ' · 创建于 ' + esc(fmtDateTime(t.created_at)) + ' · 最近使用：' + esc(last) +
          (t.prefix ? ' · ' + esc(t.prefix) + '…' : "") + '</div></div>';
        const del = document.createElement("button");
        del.className = "btn sm danger";
        del.textContent = "撤销";
        del.addEventListener("click", async () => {
          if (!confirm("撤销后使用该令牌的 Agent 将无法访问，确定撤销「" + (t.name || "") + "」吗？")) return;
          try {
            await D.tokensRevoke(t.id);
            toast("令牌已撤销", "ok");
            renderAgentSection();
          } catch (e) { toast(e.message || "撤销失败", "err"); }
        });
        row.appendChild(del);
        box.appendChild(row);
      });
    } catch (e) {
    box.innerHTML = '<div class="small" style="color:var(--ot-danger)">加载令牌失败：' + esc(e.message || e) + "</div>";
    }
  }

  async function createAgentToken() {
    if (D.mode() !== "server") { toast("请先在「数据中心」连接服务器", ""); return; }
    const name = $("agName").value.trim();
    if (!name) { $("agName").focus(); toast("请填写令牌名称", "err"); return; }
    const scope = $("agScope").value;
    try {
      const res = await D.tokensCreate(name, scope);
      const tok = res && res.token;
      if (!tok) throw new Error("服务器未返回令牌明文");
      const base = D.baseUrl();
      const mcp = {
        mcpServers: {
          "aperio-kit": {
            type: "http",
            url: base + "/mcp",
            headers: { Authorization: "Bearer " + tok },
          },
        },
      };
      const text = "令牌「" + name + "」创建成功（明文只显示这一次，请立即保存）：\n" + tok +
        "\n\nMCP（Streamable HTTP）配置：\n" + JSON.stringify(mcp, null, 2) +
        "\n\nHTTP 工具调用示例：\ncurl -s -X POST " + base + "/api/v1/tools/list_tasks" +
        " -H \"Authorization: Bearer " + tok + "\" -H \"Content-Type: application/json\" -d \"{\\\"arguments\\\":{}}\"";
      $("agSnippetText").textContent = text;
      $("agSnippet").classList.remove("hidden");
      $("agSnippetMsg").textContent = "";
      $("agName").value = "";
      renderAgentSection();
      toast("令牌已创建", "ok");
    } catch (e) {
      toast(e.message || "创建令牌失败", "err");
    }
  }

  // ---------------- 设置页：后端地址 / 关于 ----------------
  async function testLanxinFromSettings(showToast) {
    const url = $("setLanxinUrl").value.trim().replace(/\/+$/, "") || "http://127.0.0.1:8765";
    setResult($("setLanxinResult"), "测试中…");
    try {
      const resp = await fetch(url + "/api/health");
      if (!resp.ok) throw new Error("HTTP " + resp.status);
      const data = await resp.json();
      if (data.app && data.app !== "lanxin-gui") throw new Error("返回的应用标识不是 lanxin-gui");
      setResult($("setLanxinResult"), "连接成功：" + (data.app || "ok") + " · 版本 " + (data.version || ""), "ok");
      if (showToast) toast("工作台服务连接正常", "ok");
      return true;
    } catch (e) {
      setResult($("setLanxinResult"), "连接失败：" + (e.message || e), "err");
      if (showToast) toast("工作台服务连接失败", "err");
      return false;
    }
  }

  function loadSettingsPage() {
    $("setLanxinUrl").value = getLanxinUrl();
    loadShortcutPanel();
    loadDockPanel();
    renderDataCenter();
    renderAgentSection();
    if (window.AperioAI) window.AperioAI.refreshSettings();
  }

  // ---------------- 设置页绑定 ----------------
  function bindSettings() {
    $("scRecord").addEventListener("click", () => {
      if (scRecording) { endRecord(); return; }
      beginRecord();
    });
    $("scReset").addEventListener("click", () => applyShortcut("Ctrl+Alt+Space"));
    $("scEnabled").addEventListener("change", async () => {
      const enabled = $("scEnabled").checked;
      let res = null;
      try { res = await invoke("set_shortcut_enabled", { enabled: enabled }); }
      catch (e) { res = null; }
      if (res == null) {
        S.write("shortcut_enabled_local", enabled);
        setResult($("scResult"), enabled ? "已启用全局快捷键（桌面版生效）" : "已停用全局快捷键（桌面版生效）", "ok");
        return;
      }
      if (res.ok) {
        sc.enabled = !!enabled;
        setResult($("scResult"), enabled ? "已启用全局快捷键" : "已停用全局快捷键", "ok");
      } else {
        $("scEnabled").checked = !enabled;
        setResult($("scResult"), res.error || "切换快捷键失败", "err");
      }
    });

    $("dockEnabled").addEventListener("change", onDockEnabledChange);
    document.querySelectorAll("#dockEdgeSeg button").forEach((b) => {
      b.addEventListener("click", () => onDockEdgeClick(b.dataset.edge));
    });

    $("dsLogin").addEventListener("click", () => doLogin(false));
    $("dsRegister").addEventListener("click", () => doLogin(true));
    $("dsTest").addEventListener("click", testServerHealth);
    $("dsDisconnect").addEventListener("click", disconnectServer);
    $("dsMigrate").addEventListener("click", migrateLocal);
    $("dsDocs").addEventListener("click", showServerDocs);
    $("dsPass").addEventListener("keydown", (e) => { if (e.key === "Enter") doLogin(false); });

    $("agCreate").addEventListener("click", createAgentToken);
    $("agCopySnippet").addEventListener("click", async () => {
      const ok = await copyText($("agSnippetText").textContent);
      $("agSnippetMsg").textContent = ok ? "已复制" : "复制失败，请手动选择复制";
    });

    $("setSaveLanxin").addEventListener("click", () => {
      const url = $("setLanxinUrl").value.trim().replace(/\/+$/, "") || "http://127.0.0.1:8765";
      S.write("lanxin_url", url);
      $("setLanxinUrl").value = url;
      setResult($("setLanxinResult"), "已保存工作台后端地址：" + url, "ok");
      toast("已保存后端地址", "ok");
      refreshLanxinStatus();
      if (window.Lanxin) window.Lanxin.onShow();
    });
    $("setTestLanxin").addEventListener("click", () => testLanxinFromSettings(true));
    $("btnAbout").addEventListener("click", () => {
      toast("Aperio v0.2.0 · Rust/Tauri 2 + 原生前端 · 数据中心 / Agent / AI 整理", "");
    });
    $("btnCheckServer").addEventListener("click", async () => {
      const ok = await refreshLanxinStatus();
      toast(ok ? "聊天工作台服务在线" : "聊天工作台服务未连接", ok ? "ok" : "err");
    });
  }

  // ---------------- 事件绑定 ----------------
  function bindCommon() {
    document.querySelectorAll(".side-item").forEach((b) => b.addEventListener("click", () => showTool(b.dataset.tool)));

    $("btnClose").addEventListener("click", () => invoke("main_hide"));
    $("btnMin").addEventListener("click", () => invoke("window_minimize"));
    $("btnMax").addEventListener("click", () => invoke("window_toggle_maximize"));

    const tb = document.querySelector(".titlebar");
    tb.addEventListener("mousedown", async (e) => {
      if (e.target.closest("button")) return;
      if (e.buttons === 1) {
        try {
          if (e.detail === 2) await invoke("window_toggle_maximize");
          else {
            const win = window.__TAURI__ && window.__TAURI__.window;
            if (win && win.getCurrentWindow) await win.getCurrentWindow().startDragging();
          }
        } catch (err) { /* ignore */ }
      }
    });

    $("ovRefresh").addEventListener("click", async () => {
      if (D.mode() === "server") {
        try { await D.refresh(); } catch (e) { toast(e.message || "刷新失败", "err"); }
      }
      renderOverview();
      toast("已刷新", "ok");
    });

    // 待办
    $("todoAdd").addEventListener("click", addTodo);
    $("todoInput").addEventListener("keydown", (e) => { if (e.key === "Enter") addTodo(); });
    document.querySelectorAll("#todoFilter button").forEach((b) => {
      b.addEventListener("click", () => {
        todoFilterMode = b.dataset.f || "open";
        document.querySelectorAll("#todoFilter button").forEach((x) => x.classList.toggle("active", x === b));
        renderTodos();
      });
    });

    // 便签
    $("noteNew").addEventListener("click", newNote);
    $("noteDelete").addEventListener("click", deleteNote);
    $("noteTitle").addEventListener("input", scheduleNoteSave);
    $("noteBody").addEventListener("input", scheduleNoteSave);
    $("noteTitle").addEventListener("blur", () => { if (noteDirty) flushNoteSave(); });
    $("noteBody").addEventListener("blur", () => { if (noteDirty) flushNoteSave(); });

    // 文本工具
    $("jsonFormat").addEventListener("click", () => jsonFormat(false));
    $("jsonMinify").addEventListener("click", () => jsonFormat(true));
    $("jsonCopy").addEventListener("click", async () => {
      const ok = await copyText($("jsonResult").textContent);
      toast(ok ? "已复制" : "复制失败", ok ? "ok" : "err");
    });
    $("tsNow").addEventListener("click", () => { $("tsInput").value = String(Math.floor(Date.now() / 1000)); tsConvert(); });
    $("tsConvert").addEventListener("click", tsConvert);
    $("b64Encode").addEventListener("click", b64Encode);
    $("b64Decode").addEventListener("click", b64Decode);

    // 番茄钟
    $("timerStart").addEventListener("click", timerStart);
    $("timerPause").addEventListener("click", timerPause);
    $("timerReset").addEventListener("click", timerReset);

    bindSettings();

    // 全局键盘：录制优先，其次 Ctrl+K / Esc
    document.addEventListener("keydown", (e) => {
      if (scRecording) {
        e.preventDefault();
        e.stopPropagation();
        if (e.key === "Escape") { endRecord(); return; }
        const r = keyToAccel(e);
        if (!r) return;
        if (r.error) { setResult($("scResult"), r.error, "err"); return; }
        applyShortcut(r.accel);
        return;
      }
      // 弹窗打开时：Tab 焦点陷阱 + Esc 关闭栈顶弹窗
      if (modalOpen()) {
        if (e.key === "Tab") { trapModalTab(e); return; }
        if (e.key === "Escape") { e.preventDefault(); closeTopModal(); return; }
      }
      // 页面内快捷键：Alt+1 … Alt+7 对应侧栏工具顺序（忽略 AltGr 组合）
      if (e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && !e.repeat) {
        const m = /^Digit([1-7])$/.exec(e.code || "");
        if (m) {
          const tool = TOOL_ORDER[Number(m[1]) - 1];
          if (tool) {
            e.preventDefault();
            showTool(tool);
            return;
          }
        }
      }
      if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "k") {
        const tag = (e.target && e.target.tagName || "").toLowerCase();
        if (tag === "input" || tag === "textarea") return;
        e.preventDefault();
        showTool("overview");
        return;
      }
      if (e.key === "Escape" && currentTool !== "overview") {
        const tag = (e.target && e.target.tagName || "").toLowerCase();
        if (tag === "input" || tag === "textarea" || tag === "select") return;
        showTool("overview");
      }
    });

    // 来自 dock 的「打开工具」事件
    if (window.__TAURI__ && window.__TAURI__.event) {
      window.__TAURI__.event.listen("open-tool", (ev) => {
        showTool(ev.payload || "overview");
      });
    }
  }

  let lastBadge = -1;
  let lastSocket = "";

  function onDataChange() {
    updateBadges();
    updateDataFoot();
    const badge = D.tasks().filter((t) => !t.done).length;
    lastBadge = badge;
    lastSocket = D.mode() + "|" + (D.serverInfo() ? (D.serverInfo().url || "") : "");
    updatePageSub();
    if (currentTool === "overview") {
      renderOverview();
    } else if (currentTool === "todo") {
      renderTodos();
    } else if (currentTool === "notes") {
      notesOnDataChange();
    } else if (currentTool === "settings") {
      // 只刷新状态徽标与迁移信息，不覆盖表单输入
      const mode = D.mode();
      const info = D.serverInfo();
      const sum = D.localSummary();
      if (mode === "server" && info) {
        $("dsState").textContent = "已连接服务器";
        $("dsState").className = "badge-status ok";
        $("dsStateSub").textContent = "当前用户：" + ((info.user && info.user.username) || "已登录") + " · " + info.url + (D.state.snapshot ? "（在线）" : "（离线，使用缓存数据）") + " · 待办/便签保存在服务器 SQLite";
        $("dsDisconnect").classList.remove("hidden");
        $("dsMigrateInfo").textContent = (sum.tasks + sum.notes) > 0 ? "本机尚有 " + sum.tasks + " 条待办、" + sum.notes + " 条便签，可一键上传到服务器。" : "本机没有待迁移的数据。";
        $("dsMigrate").disabled = (sum.tasks + sum.notes) === 0;
      } else {
        $("dsState").textContent = "本机数据";
        $("dsState").className = "badge-status";
        $("dsStateSub").textContent = "待办、便签保存在本机 WebView 数据目录；连接服务器后统一存放在服务器。";
        $("dsDisconnect").classList.add("hidden");
        $("dsMigrateInfo").textContent = "本机当前 " + sum.tasks + " 条待办、" + sum.notes + " 条便签。连接服务器后如本机有数据，可一键上传到服务器。";
        $("dsMigrate").disabled = true;
      }
    }
  }

  function bootLater() {
    // 等 lanxin.js / ai.js 都加载并执行完再初始化，避免在脚本加载间隙漏掉模块
    D.onChange(onDataChange);
    if (window.Lanxin) window.Lanxin.init();
    if (window.AperioAI) window.AperioAI.init();
    D.init().then(() => {
      updateDataFoot();
      updateBadges();
      renderDataCenter();
      if (currentTool === "overview") renderOverview();
    }).catch(() => { /* ignore */ });
  }

  function init() {
    bindSidebar();
    bindCommon();
    if (I) I.apply(document);
    updateBadges();
    updateDataFoot();
    showTool("overview");
    if (document.readyState === "loading") {
      document.addEventListener("DOMContentLoaded", bootLater);
    } else {
      setTimeout(bootLater, 0);
    }
  }

  // 暴露给 lanxin.js / ai.js 使用
  window.AperioUI = {
    $: $, esc: esc, toast: toast, invoke: invoke, copyText: copyText, setResult: setResult,
    fmtTime: fmtTime, fmtDateTime: fmtDateTime, fmtDateShort: fmtDateShort,
    getLanxinUrl: getLanxinUrl, refreshLanxinStatus: refreshLanxinStatus, setLanxinFoot: setLanxinFoot,
    renderTodos: renderTodos, renderOverview: renderOverview, showTool: showTool,
    openModal: openModal, closeModal: closeModal, closeTopModal: closeTopModal, modalOpen: modalOpen,
    setBusy: setBusy,
    currentTool: function () { return currentTool; },
  };

  init();
})();
