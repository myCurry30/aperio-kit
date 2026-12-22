/* 悬浮工具坞逻辑：
 * - 收起 = 圆形悬浮球（可拖动，松手吸附最近一侧并记住位置）
 * - 点击悬浮球 = 只展开功能图标列；悬停图标 = 说明卡；点击图标 = 进入功能
 * - 悬停 120ms 也可展开图标列（移出 380ms 收起）；点击展开后离开 800ms 收起
 */
(function () {
  "use strict";
  if (window.AperioIcons) window.AperioIcons.apply(document);

  const root = document.getElementById("dockRoot");
  const orb = document.getElementById("dockOrb");
  const tip = document.getElementById("dockTip");
  const tipIco = document.getElementById("dockTipIco");
  const tipName = document.getElementById("dockTipName");
  const tipSub = document.getElementById("dockTipSub");
  const tipDesc = document.getElementById("dockTipDesc");
  const rail = document.getElementById("dockRail");

  const TOOL_INFO = {
    lanxin: {
      name: "光圈儿聊天记录",
      sub: "聊天轨迹 · 每日总结",
      desc: "按时间线查看今天的聊天记录与历史日期，按会话或关键词搜索，生成、编辑并推送每日工作总结。",
      ico: "lanxin",
    },
    todo: {
      name: "待办",
      sub: "任务清单 · AI 整理",
      desc: "记录待办、勾选完成、管理先后关系；把一段随手文字交给 AI，整理成带截止与前置的待办事项。",
      ico: "todo",
    },
    notes: {
      name: "便签",
      sub: "随手记 · 自动保存",
      desc: "快速记下想法、片段与清单，输入即自动保存，可同步到自己的服务器。",
      ico: "notes",
    },
    text: {
      name: "文本工具",
      sub: "JSON · 时间戳 · Base64",
      desc: "JSON 格式化与压缩、Unix 时间戳与日期互转、UTF-8 Base64 编解码。",
      ico: "text",
    },
    timer: {
      name: "番茄钟",
      sub: "专注计时",
      desc: "25 分钟专注计时，开始、暂停、重置，到点提醒休息。",
      ico: "timer",
    },
    settings: {
      name: "设置",
      sub: "快捷键 · 服务器 · AI · Agent",
      desc: "修改全局快捷键、连接数据服务器、配置 AI 整理模型与用量、管理 Agent 接入令牌。",
      ico: "settings",
    },
  };

  function tauriInvoke(cmd, args) {
    try {
      return window.__TAURI__ && window.__TAURI__.core
        ? window.__TAURI__.core.invoke(cmd, args || {})
        : Promise.resolve(null);
    } catch (e) {
      return Promise.resolve(null);
    }
  }

  let expanded = false;
  let pinned = false;
  let pending = false;
  let enterTimer = null;
  let leaveTimer = null;
  let leaveDelay = 380;

  function setEdge(edge) {
    root.dataset.edge = edge === "left" ? "left" : "right";
  }

  function setExpanded(next, options) {
    options = options || {};
    if (next === expanded) {
      if (options.pinned) pinned = true;
      return;
    }
    if (pending) return;
    pending = true;
    expanded = next;
    if (next) {
      pinned = !!options.pinned;
      leaveDelay = pinned ? 800 : 380;
    } else {
      pinned = false;
      leaveDelay = 380;
      hideTip();
    }
    root.classList.toggle("collapsed", !next);
    tauriInvoke("dock_set_expanded", { expanded: next }).finally(function () {
      pending = false;
    });
  }

  function showTip(btn) {
    const id = btn.getAttribute("data-tool");
    const info = TOOL_INFO[id];
    if (!info) return;
    rail.querySelectorAll(".rail-btn").forEach(function (b) {
      b.classList.toggle("active", b === btn);
    });
    tipIco.innerHTML = window.AperioIcons ? window.AperioIcons.get(info.ico) : "";
    tipName.textContent = info.name;
    tipSub.textContent = info.sub;
    tipDesc.textContent = info.desc;
    tip.classList.add("show");
    tip.setAttribute("aria-hidden", "false");
  }

  function hideTip() {
    rail.querySelectorAll(".rail-btn").forEach(function (b) {
      b.classList.remove("active");
    });
    tip.classList.remove("show");
    tip.setAttribute("aria-hidden", "true");
  }

  // ---- 悬停展开 / 移出收起 ----
  root.addEventListener("mouseenter", function () {
    clearTimeout(leaveTimer);
    if (!expanded) {
      clearTimeout(enterTimer);
      enterTimer = setTimeout(function () {
        setExpanded(true, { pinned: false });
      }, 120);
    }
  });
  root.addEventListener("mouseleave", function () {
    clearTimeout(enterTimer);
    if (expanded) {
      clearTimeout(leaveTimer);
      leaveTimer = setTimeout(function () {
        setExpanded(false);
      }, leaveDelay);
    }
  });

  // 悬停图标 → 说明卡
  rail.addEventListener("mouseover", function (e) {
    const btn = e.target.closest(".rail-btn");
    if (btn) showTip(btn);
  });
  rail.addEventListener("mouseleave", hideTip);
  rail.addEventListener("focusin", function (e) {
    const btn = e.target.closest(".rail-btn");
    if (btn) showTip(btn);
  });

  // ---- 悬浮球：点击展开/收起 + 拖动换边 ----
  let dragState = null;
  let suppressClickUntil = 0;
  orb.addEventListener("pointerdown", function (e) {
    if (e.button !== 0) return;
    dragState = { x: e.screenX, y: e.screenY, dragging: false, pointerId: e.pointerId };
    try { orb.setPointerCapture(e.pointerId); } catch (err) { /* ignore */ }
  });
  orb.addEventListener("pointermove", function (e) {
    if (!dragState || dragState.dragging) return;
    const dx = e.screenX - dragState.x;
    const dy = e.screenY - dragState.y;
    if (Math.abs(dx) + Math.abs(dy) < 6) return;
    dragState.dragging = true;
    suppressClickUntil = Date.now() + 700;
    clearTimeout(leaveTimer);
    clearTimeout(enterTimer);
    // 原生窗口拖动：松手后 Rust 侧 Moved 防抖吸附并换边
    try {
      const win = window.__TAURI__ && window.__TAURI__.window;
      if (win && win.getCurrentWindow) {
        win.getCurrentWindow().startDragging();
      }
    } catch (err) { /* ignore */ }
    setTimeout(function () { tauriInvoke("dock_drop"); }, 600);
  });
  function endDrag() {
    if (dragState) {
      if (dragState.dragging) {
        setTimeout(function () { tauriInvoke("dock_drop"); }, 120);
      }
      dragState = null;
    }
  }
  orb.addEventListener("pointerup", endDrag);
  orb.addEventListener("pointercancel", endDrag);

  orb.addEventListener("click", function (e) {
    if (Date.now() < suppressClickUntil) { e.preventDefault(); return; }
    e.stopPropagation();
    if (expanded && pinned) setExpanded(false);
    else setExpanded(true, { pinned: true });
  });

  // 点击图标 → 打开对应功能（don't intercept drags; keep single click)
  rail.addEventListener("click", function (e) {
    const btn = e.target.closest(".rail-btn");
    if (!btn) return;
    e.stopPropagation();
    const tool = btn.getAttribute("data-tool");
    hideTip();
    tauriInvoke("open_tool", { toolId: tool });
    setExpanded(false);
  });

  document.addEventListener("keydown", function (e) {
    if (e.key === "Escape" && expanded) setExpanded(false);
  });

  // ---- 与 Rust 状态同步 ----
  function applyDockState(payload) {
    let isExpanded = false;
    if (typeof payload === "boolean") isExpanded = payload;
    else if (payload && typeof payload === "object") {
      isExpanded = !!payload.expanded;
      if (payload.edge) setEdge(payload.edge);
    }
    if (isExpanded !== expanded) {
      expanded = isExpanded;
      if (!isExpanded) { pinned = false; hideTip(); }
      root.classList.toggle("collapsed", !isExpanded);
    }
  }
  if (window.__TAURI__ && window.__TAURI__.event) {
    window.__TAURI__.event.listen("dock-state", function (ev) { applyDockState(ev.payload); });
    window.__TAURI__.event.listen("dock-prefs", function (ev) {
      if (ev.payload && ev.payload.edge) setEdge(ev.payload.edge);
    });
    window.__TAURI__.event.listen("dock-close-requested", function () {
      setExpanded(false);
    });
  }
  tauriInvoke("get_settings").then(function (s) {
    if (s && s.dock && s.dock.edge) setEdge(s.dock.edge);
  });
})();
