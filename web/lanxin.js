/* 光圈儿聊天记录 — 重制工作台前端逻辑
 * 通过本机「光圈儿工作台」旧服务 API（默认 http://127.0.0.1:8765）只读查询聊天记录，
 * 并读写每日总结、工作台模型/飞书设置。不内嵌旧页面，UI 与工具箱风格统一。
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const UI = window.PhotonUI;

  const state = {
    online: false,
    initializing: false,
    checked: false,
    today: "",
    dates: [],
    selectedDate: "",
    pane: "today",
    messages: [],
    chats: [],
    todaySearch: "",
    summary: null,
    summaryPreview: false,
    summaryBusy: false,
    hFilters: { tf: "", tt: "" },
    wbLoaded: false,
    oauth: null,
  };

  function lxUrl() {
    return UI.getLanxinUrl();
  }

  function esc(s) { return UI.esc(s); }

  function setHealth(ok, text) {
    const el = $("lxHealth");
    el.textContent = text || (ok ? "已连接" : "未连接");
    el.className = "badge-status " + (ok ? "ok" : "err");
  }

  async function lxFetch(path, options) {
    options = options || {};
    const ctrl = new AbortController();
    const timeout = setTimeout(() => ctrl.abort(), options.timeout || 20000);
    try {
      const resp = await fetch(lxUrl() + path, {
        method: options.method || "GET",
        headers: options.body != null ? { "Content-Type": "application/json" } : undefined,
        body: options.body != null ? JSON.stringify(options.body) : undefined,
        signal: ctrl.signal,
      });
      const text = await resp.text();
      let data = null;
      try { data = text ? JSON.parse(text) : null; } catch (e) { data = { raw: text }; }
      if (!resp.ok) {
        let msg = "请求失败（HTTP " + resp.status + "）";
        if (data && data.detail) msg = typeof data.detail === "string" ? data.detail : JSON.stringify(data.detail);
        else if (data && data.error && data.error.message) msg = data.error.message;
        throw new Error(msg);
      }
      return data;
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("请求超时（工作台服务未响应）");
      if (e && /Failed to fetch|NetworkError|fetch/i.test(String(e.message || e))) {
        throw new Error("无法连接工作台服务：" + lxUrl());
      }
      throw e;
    } finally {
      clearTimeout(timeout);
    }
  }

  // ------------------------------------------------------------ 连接与初始化
  async function checkHealth(silent) {
    try {
      const data = await lxFetch("/api/health", { timeout: 4000 });
      if (!data || data.app !== "lanxin-gui") throw new Error("服务标识不匹配");
      state.online = true;
      setHealth(true, "已连接 · v" + (data.version || ""));
      $("lxOffline").classList.add("hidden");
      $("lxShell").classList.remove("hidden");
      return true;
    } catch (e) {
      state.online = false;
      setHealth(false, "未连接");
      $("lxShell").classList.add("hidden");
      $("lxOffline").classList.remove("hidden");
      $("lxUrlText").textContent = lxUrl();
      $("lxHint").textContent = (e && e.message ? e.message : "") + "（可点击「启动工作台后端」或先运行 lanxin-chat-reader 的 启动工作台.bat）";
      if (!silent) UI.setLanxinFoot(false);
      return false;
    }
  }

  async function loadDates() {
    const data = await lxFetch("/api/dates");
    state.today = data.today || state.today;
    state.dates = Array.isArray(data.dates) ? data.dates : [];
    if (!state.selectedDate) {
      const hasToday = state.dates.some((d) => d.date === state.today);
      state.selectedDate = hasToday || !state.dates.length ? state.today : state.dates[0].date;
    }
    renderDates();
  }

  function renderDates() {
    const box = $("lxDates");
    box.innerHTML = "";
    if (!state.dates.length) {
      box.innerHTML = '<div class="small" style="padding:8px">暂无聊天记录</div>';
      return;
    }
    state.dates.forEach((d) => {
      const btn = document.createElement("button");
      btn.className = "lx-date-btn" + (d.date === state.selectedDate ? " active" : "");
      const flags = [];
      if (d.has_summary) flags.push("总结");
      if (d.pushed) flags.push("已推送");
      if (d.date === state.today) flags.push("今天");
      btn.innerHTML = '<span>' + esc(d.date) + '</span><span class="c">' + (d.count != null ? d.count : 0) + ' 条</span>' +
        (flags.length ? '<span class="flag">' + esc(flags.join(" · ")) + '</span>' : "");
      btn.addEventListener("click", () => {
        state.selectedDate = d.date;
        renderDates();
        loadCurrentPane();
      });
      box.appendChild(btn);
    });
  }

  function selectedDateOrToday() {
    return state.selectedDate || state.today || "";
  }

  // ------------------------------------------------------------ 今天（时间线）
  function fmtWeekday(dateStr) {
    if (!dateStr) return "";
    const d = new Date(dateStr + "T00:00:00");
    if (isNaN(d.getTime())) return "";
    const w = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][d.getDay()];
    return w;
  }

  function msgHtml(m) {
    const who = m.self ? "我" : (m.sender || "对方");
    const avatar = (who || "?").trim().charAt(0);
    return '<div class="msg-row' + (m.self ? " self" : "") + '">' +
      '<div class="msg-avatar">' + esc(avatar) + '</div>' +
      '<div class="msg-col">' +
      '<div class="msg-meta">' + esc(who) + ' · ' + esc(m.chat || "") + ' · ' + esc(m.time || "") +
      (m.low_confidence ? ' <span class="low">低置信度</span>' : '') + '</div>' +
      '<div class="msg-bubble">' + esc(m.text || "") + '</div>' +
      '</div></div>';
  }

  function groupByHour(messages) {
    const groups = [];
    const map = {};
    messages.forEach((m) => {
      const h = String(m.time || "").slice(0, 2) || "--";
      if (!map[h]) { map[h] = { hour: h, items: [] }; groups.push(map[h]); }
      map[h].items.push(m);
    });
    return groups;
  }

  function renderToday() {
    const messages = state.messages || [];
    $("lxTodayTitle").textContent = selectedDateOrToday() + " " + fmtWeekday(selectedDateOrToday());
    const chatSet = {};
    messages.forEach((m) => { if (m.chat) chatSet[m.chat] = 1; });
    $("lxTodayStat").textContent = messages.length + " 条消息 · " + Object.keys(chatSet).length + " 个会话";

    const kw = (state.todaySearch || "").trim().toLowerCase();
    const body = $("lxTodayBody");
    body.innerHTML = "";
    const filtered = kw ? messages.filter((m) =>
      String(m.text || "").toLowerCase().includes(kw) ||
      String(m.chat || "").toLowerCase().includes(kw) ||
      String(m.sender || "").toLowerCase().includes(kw)) : messages;

    if (!filtered.length) {
      body.innerHTML = '<div class="lx-empty"><h3>' + (kw ? "没有匹配的消息" : "这一天没有聊天记录") + '</h3><p>' +
        (kw ? "换个关键词试试。" : "可在左侧选择其他日期，或确认采集器正在运行。") + '</p></div>';
      return;
    }
    const wrap = document.createElement("div");
    wrap.className = "tl-list";
    groupByHour(filtered).forEach((g) => {
      const hour = document.createElement("div");
      hour.className = "tl-hour";
      hour.textContent = g.hour + ":00";
      wrap.appendChild(hour);
      g.items.forEach((m) => {
        const holder = document.createElement("div");
        holder.innerHTML = msgHtml(m);
        wrap.appendChild(holder.firstChild);
      });
    });
    body.appendChild(wrap);
    body.scrollTop = body.scrollHeight;
  }

  async function loadToday() {
    const day = selectedDateOrToday();
    if (!day) { state.messages = []; renderToday(); return; }
    const data = await lxFetch("/api/messages?date=" + encodeURIComponent(day) + "&limit=10000");
    state.messages = data.messages || [];
    state.chats = data.chats || [];
    renderToday();
    populateChatSelect();
  }

  // ------------------------------------------------------------ 聊天记录查询
  function populateChatSelect() {
    const sel = $("lxChatSelect");
    const cur = sel.value;
    sel.innerHTML = '<option value="">全部会话</option>';
    state.chats.forEach((c) => {
      const opt = document.createElement("option");
      opt.value = c.chat;
      opt.textContent = c.chat + "（" + c.count + "）";
      sel.appendChild(opt);
    });
    if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
  }

  async function queryHistory() {
    const day = selectedDateOrToday();
    if (!day) return;
    const params = new URLSearchParams();
    params.set("date", day);
    if (state.hFilters.tf) params.set("time_from", state.hFilters.tf);
    if (state.hFilters.tt) params.set("time_to", state.hFilters.tt);
    const chat = $("lxChatSelect").value;
    if (chat) params.set("chat", chat);
    const q = $("lxQueryInput").value.trim();
    if (q) params.set("q", q);
    params.set("order", "asc");
    const body = $("lxQueryBody");
    body.innerHTML = '<div class="lx-empty"><h3>查询中…</h3></div>';
    try {
      const data = await lxFetch("/api/messages?" + params.toString());
      const list = data.messages || [];
      $("lxQueryStat").textContent = "命中 " + list.length + " 条";
      body.innerHTML = "";
      if (!list.length) {
        body.innerHTML = '<div class="lx-empty"><h3>没有匹配的聊天记录</h3><p>尝试调整日期、时段、会话或关键词。</p></div>';
        return;
      }
      list.forEach((m) => {
        const row = document.createElement("div");
        row.className = "search-row";
        row.innerHTML = '<span class="s-time">' + esc(m.time || "") + '</span>' +
          '<span class="s-chat" title="' + esc(m.chat || "") + '">' + esc(m.chat || "") + '</span>' +
          '<span class="s-who">' + esc(m.self ? "我" : (m.sender || "对方")) + '</span>' +
          '<span class="s-text">' + esc(m.text || "") + (m.low_confidence ? ' <span class="badge-status">低置信度</span>' : '') + '</span>';
        body.appendChild(row);
      });
    } catch (e) {
      body.innerHTML = '<div class="lx-empty"><h3>查询失败</h3><p>' + esc(e.message || e) + '</p></div>';
    }
  }

  // ------------------------------------------------------------ 每日总结
  function mdToHtml(md) {
    const src = String(md || "").replace(/\r\n/g, "\n");
    const lines = src.split("\n");
    let html = "";
    let inCode = false;
    let listType = null;
    let buf = [];
    function inline(s) {
      return esc(s)
        .replace(/`([^`]+)`/g, "<code>$1</code>")
        .replace(/\*\*([^*]+)\*\*/g, "<strong>$1</strong>");
    }
    function flushPara() {
      if (buf.length) { html += "<p>" + inline(buf.join("<br>")) + "</p>"; buf = []; }
    }
    function closeList() { if (listType) { html += "</" + listType + ">"; listType = null; } }
    lines.forEach((line) => {
      if (/^```/.test(line)) {
        flushPara(); closeList();
        if (inCode) { html += "</code></pre>"; inCode = false; }
        else { html += "<pre><code>"; inCode = true; }
        return;
      }
      if (inCode) { html += esc(line) + "\n"; return; }
      if (/^\s*$/.test(line)) { flushPara(); closeList(); return; }
      let m;
      if ((m = line.match(/^(#{1,3})\s+(.*)$/))) {
        flushPara(); closeList();
        const lv = m[1].length;
        html += "<h" + lv + ">" + inline(m[2]) + "</h" + lv + ">";
        return;
      }
      if ((m = line.match(/^\s*[-*]\s+(.*)$/))) {
        flushPara();
        if (listType !== "ul") { closeList(); html += "<ul>"; listType = "ul"; }
        html += "<li>" + inline(m[1]) + "</li>";
        return;
      }
      if ((m = line.match(/^\s*\d+[.)]\s+(.*)$/))) {
        flushPara();
        if (listType !== "ol") { closeList(); html += "<ol>"; listType = "ol"; }
        html += "<li>" + inline(m[1]) + "</li>";
        return;
      }
      closeList();
      buf.push(line);
    });
    flushPara();
    if (inCode) html += "</code></pre>";
    if (listType) html += "</" + listType + ">";
    return html;
  }

  function summaryMetaText(s) {
    const parts = [];
    if (s.exists) parts.push("已有总结");
    else parts.push("尚无总结");
    const meta = s.meta || {};
    if (meta.updated_at) parts.push("更新于 " + String(meta.updated_at).replace("T", " ").slice(0, 16));
    if (meta.model) parts.push("模型：" + meta.model);
    if (meta.source_messages != null) parts.push("来源消息 " + meta.source_messages + " 条");
    if (meta.truncated) parts.push("输入已截断");
    if (s.pushed) parts.push("已推送飞书");
    return parts.join(" · ");
  }

  function renderSummary() {
    const s = state.summary || { exists: false, content: "", meta: {}, pushed: false };
    $("lxSumTitle").textContent = "每日总结 · " + selectedDateOrToday();
    $("lxSumMeta").innerHTML = '<span class="badge-status ' + (s.exists ? "ok" : "") + '">' + esc(s.exists ? "已有总结" : "尚无总结") + '</span>' +
      '<span>' + esc(summaryMetaText(s).replace(/^已有总结 · |^尚无总结 · /, "")) + '</span>';
    const editor = $("lxSumEditor");
    if (document.activeElement !== editor || !state.summaryDirty) {
      editor.value = s.content || "";
    }
    state.summaryDirty = false;
    const info = $("lxSumInfo");
    const pieces = [];
    if (s.meta && s.meta.generated_at) pieces.push("生成于 " + String(s.meta.generated_at).replace("T", " ").slice(0, 16));
    if (s.meta && s.meta.edited_at) pieces.push("手动编辑于 " + String(s.meta.edited_at).replace("T", " ").slice(0, 16));
    if (s.meta && s.meta.doc_url) pieces.push('飞书文档：<a href="' + esc(s.meta.doc_url) + '" target="_blank" rel="noreferrer">' + esc(s.meta.doc_url) + "</a>");
    if (s.meta && s.meta.pushed_at) pieces.push("推送于 " + String(s.meta.pushed_at).replace("T", " ").slice(0, 19));
    info.innerHTML = pieces.join(" · ");
    const preview = $("lxSumPreview");
    if (state.summaryPreview) {
      editor.classList.add("hidden");
      preview.classList.remove("hidden");
      preview.innerHTML = mdToHtml(editor.value);
    } else {
      preview.classList.add("hidden");
      editor.classList.remove("hidden");
    }
    $("lxSumTogglePreview").textContent = state.summaryPreview ? "编辑" : "预览";
  }

  async function loadSummary() {
    const day = selectedDateOrToday();
    if (!day) return;
    try {
      const data = await lxFetch("/api/summaries/" + encodeURIComponent(day));
      state.summary = data;
      state.summaryDirty = false;
      renderSummary();
    } catch (e) {
      state.summary = { exists: false, content: "", meta: {}, pushed: false };
      renderSummary();
      $("lxSumInfo").textContent = "加载总结失败：" + (e.message || e);
    }
  }

  async function generateSummary() {
    if (state.summaryBusy) return;
    const day = selectedDateOrToday();
    if (!day) return;
    const editor = $("lxSumEditor");
    if (state.summary && state.summary.exists && editor.value.trim()) {
      if (!confirm("该日期已有总结，重新生成会覆盖现有内容（含手动修改）。确定继续吗？")) return;
    }
    state.summaryBusy = true;
    const btn = $("lxSumGen");
    btn.disabled = true;
    btn.textContent = "生成中…";
    $("lxSumInfo").textContent = "正在调用模型生成总结，请稍候（最长可能需要一两分钟）…";
    try {
      const data = await lxFetch("/api/summaries/" + encodeURIComponent(day) + "/generate?force=true", { method: "POST", timeout: 180000 });
      state.summary = data;
      state.summaryDirty = false;
      renderSummary();
      UI.toast("每日总结已生成", "ok");
      loadDates().catch(() => {});
    } catch (e) {
      $("lxSumInfo").textContent = "生成失败：" + (e.message || e);
      UI.toast("生成失败：" + (e.message || e), "err");
    } finally {
      state.summaryBusy = false;
      btn.disabled = false;
      btn.textContent = "AI 生成";
    }
  }

  async function saveSummary() {
    const day = selectedDateOrToday();
    if (!day) return;
    const content = $("lxSumEditor").value;
    try {
      const data = await lxFetch("/api/summaries/" + encodeURIComponent(day), { method: "PUT", body: { content: content } });
      state.summary = data;
      state.summaryDirty = false;
      renderSummary();
      UI.toast("总结已保存", "ok");
      return true;
    } catch (e) {
      UI.toast("保存失败：" + (e.message || e), "err");
      return false;
    }
  }

  async function pushSummary() {
    const day = selectedDateOrToday();
    if (!day) return;
    const btn = $("lxSumPush");
    if (state.summaryDirty || !state.summary || !state.summary.exists) {
      const ok = await saveSummary();
      if (ok === false) return;
    }
    btn.disabled = true;
    btn.textContent = "推送中…";
    try {
      const data = await lxFetch("/api/summaries/" + encodeURIComponent(day) + "/push", { method: "POST", body: { replace: true }, timeout: 60000 });
      await loadSummary();
      loadDates().catch(() => {});
      UI.toast("已推送飞书" + (data && data.doc_url ? "：" + data.doc_url : ""), "ok");
    } catch (e) {
      UI.toast("推送失败：" + (e.message || e), "err");
    } finally {
      btn.disabled = false;
      btn.textContent = "推送飞书";
    }
  }

  // ------------------------------------------------------------ 工作台设置
  async function loadWbSettings(force) {
    if (state.wbLoaded && !force) return;
    try {
      const data = await lxFetch("/api/settings");
      state.wbLoaded = true;
      const llm = data.llm || {};
      const feishu = data.feishu || {};
      const summary = data.summary || {};
      $("wbBaseUrl").value = llm.base_url || "";
      $("wbApiKey").value = "";
      $("wbApiKey").placeholder = llm.has_api_key ? ("已保存 " + (llm.api_key || "••••••••") + "（留空沿用）") : "未保存，请填写 API Key";
      $("wbModel").value = llm.model || "";
      $("wbTemp").value = llm.temperature != null ? llm.temperature : 0.3;
      $("wbMaxTok").value = llm.max_tokens != null ? llm.max_tokens : 2048;
      $("wbTimeout").value = llm.timeout_s != null ? llm.timeout_s : 120;
      $("wbFsAppId").value = feishu.app_id || "";
      $("wbFsSecret").value = "";
      $("wbFsSecret").placeholder = feishu.has_app_secret ? ("已保存 " + (feishu.app_secret || "••••••••") + "（留空沿用）") : "未保存，请填写 App Secret";
      $("wbFsFolder").value = feishu.folder_link || feishu.folder_token || "";
      $("wbFsDomain").value = feishu.tenant_domain || "";
      $("wbFsAuto").checked = feishu.auto_push !== false;
      $("wbTemplate").value = summary.template || data.default_template || "";
      $("wbResult").textContent = "";
      loadOauthStatus();
    } catch (e) {
      UI.setResult($("wbResult"), "加载工作台设置失败：" + (e.message || e), "err");
    }
  }

  function collectWbSettings() {
    const payload = {
      llm: {
        base_url: $("wbBaseUrl").value.trim(),
        model: $("wbModel").value.trim(),
        temperature: parseFloat($("wbTemp").value) || 0,
        max_tokens: parseInt($("wbMaxTok").value, 10) || 2048,
        timeout_s: parseInt($("wbTimeout").value, 10) || 120,
      },
      summary: { template: $("wbTemplate").value },
      feishu: {
        app_id: $("wbFsAppId").value.trim(),
        folder_token: $("wbFsFolder").value.trim(),
        tenant_domain: $("wbFsDomain").value.trim(),
        auto_push: $("wbFsAuto").checked,
      },
    };
    const key = $("wbApiKey").value.trim();
    if (key) payload.llm.api_key = key;
    const secret = $("wbFsSecret").value.trim();
    if (secret) payload.feishu.app_secret = secret;
    return payload;
  }

  async function saveWbSettings(silent) {
    try {
      const data = await lxFetch("/api/settings", { method: "PUT", body: collectWbSettings() });
      state.wbLoaded = false;
      // 用返回值刷新回显，但不重拉模板输入
      const llm = data.llm || {}, feishu = data.feishu || {};
      $("wbApiKey").value = "";
      $("wbApiKey").placeholder = llm.has_api_key ? ("已保存 " + (llm.api_key || "••••••••") + "（留空沿用）") : "未保存，请填写 API Key";
      $("wbFsSecret").value = "";
      $("wbFsSecret").placeholder = feishu.has_app_secret ? ("已保存 " + (feishu.app_secret || "••••••••") + "（留空沿用）") : "未保存，请填写 App Secret";
      state.wbLoaded = true;
      if (!silent) {
        UI.setResult($("wbResult"), "工作台设置已保存", "ok");
        UI.toast("工作台设置已保存", "ok");
      }
      return true;
    } catch (e) {
      UI.setResult($("wbResult"), "保存失败：" + (e.message || e), "err");
      return false;
    }
  }

  async function testWbLlm() {
    const st = $("wbLlmState");
    st.textContent = "测试中…";
    try {
      // 测试使用已保存配置，先保存当前表单
      const saved = await saveWbSettings(true);
      if (!saved) { st.textContent = "保存失败"; return; }
      const data = await lxFetch("/api/settings/test-llm", { method: "POST", timeout: 60000 });
      st.textContent = "模型可用，回复：" + (data.reply || "正常");
      UI.toast("模型连接成功", "ok");
    } catch (e) {
      st.textContent = "失败：" + (e.message || e);
    }
  }

  async function testWbFeishu() {
    const st = $("wbFsState");
    st.textContent = "测试中…";
    try {
      const saved = await saveWbSettings(true);
      if (!saved) { st.textContent = "保存失败"; return; }
      const data = await lxFetch("/api/settings/test-feishu", { method: "POST", timeout: 60000 });
      st.textContent = data.message || "飞书连接正常";
      UI.toast("飞书连接成功", "ok");
    } catch (e) {
      st.textContent = "失败：" + (e.message || e);
    }
  }

  async function loadOauthStatus() {
    try {
      const st = await lxFetch("/api/oauth/status");
      state.oauth = st;
      const el = $("wbOauthState");
      if (!st.configured) {
        el.textContent = "未配置飞书应用";
        el.className = "badge-status";
      } else if (st.authorized) {
        const who = st.whoami && st.whoami.name ? "（" + st.whoami.name + "）" : "";
        el.textContent = "已授权" + who;
        el.className = "badge-status ok";
      } else {
        el.textContent = "未授权";
        el.className = "badge-status err";
      }
      $("wbOauthHint").textContent = st.redirect_uri ? "授权回调地址（需在飞书开放平台配置）：" + st.redirect_uri : "";
      $("wbOauthStart").disabled = !st.configured;
      $("wbOauthLogout").disabled = !st.authorized;
    } catch (e) {
      $("wbOauthState").textContent = "状态未知";
      $("wbOauthState").className = "badge-status";
    }
  }

  function openExternal(url) {
    const opener = window.__TAURI__ && window.__TAURI__.opener;
    if (opener && opener.openUrl) opener.openUrl(url).catch(() => window.open(url, "_blank"));
    else window.open(url, "_blank");
  }

  // ------------------------------------------------------------ 页面切换
  function renderTabUI() {
    document.querySelectorAll("#lxTabs button").forEach((b) => b.classList.toggle("active", b.dataset.lx === state.pane));
    const map = { today: "lxPaneToday", history: "lxPaneHistory", summary: "lxPaneSummary", wbsettings: "lxPaneWbSettings" };
    Object.keys(map).forEach((k) => $(map[k]).classList.toggle("hidden", k !== state.pane));
  }

  function parseHash(hash) {
    if (!hash || hash[0] !== "#") return null;
    if (hash === "#today") return "today";
    if (hash === "#history" || hash === "#chat") return "history";
    if (hash === "#summary" || hash === "#wbsettings") return "wbsettings";
    return null;
  }

  let switching = false;
  async function loadCurrentPane() {
    if (!state.online) return;
    if (state.pane === "today") {
      try { await loadToday(); } catch (e) { $("lxTodayBody").innerHTML = '<div class="lx-empty"><h3>加载失败</h3><p>' + esc(e.message || e) + '</p></div>'; }
    } else if (state.pane === "history") {
      try {
        const data = await lxFetch("/api/messages?date=" + encodeURIComponent(selectedDateOrToday()) + "&limit=1");
        state.chats = data.chats || [];
        populateChatSelect();
      } catch (e) { /* ignore */ }
      queryHistory();
    } else if (state.pane === "summary") {
      await loadSummary();
    } else if (state.pane === "wbsettings") {
      loadWbSettings(false);
    }
  }

  function switchPane(pane) {
    if (!pane) return;
    state.pane = pane;
    renderTabUI();
    loadCurrentPane();
  }

  // ------------------------------------------------------------ 启动 / 空态
  async function startBackend() {
    $("lxHint").textContent = "正在尝试启动工作台后端…";
    const res = await UI.invoke("lanxin_start_backend");
    if (res && res.ok) {
      $("lxHint").textContent = res.message || "已启动，请稍候…";
      for (let i = 0; i < 40; i++) {
        await new Promise((r) => setTimeout(r, 500));
        const ok = await checkHealth(true);
        if (ok) {
          UI.setLanxinFoot(true);
          UI.toast("工作台后端已就绪", "ok");
          await afterOnline();
          return;
        }
      }
      $("lxHint").textContent = (res.message || "") + "（等待超时，请点击重试或检查控制台）";
    } else {
      $("lxHint").textContent = (res && res.message) || "未检测到后端，请先手动启动工作台";
      UI.toast("启动后端失败", "err");
    }
  }

  async function afterOnline() {
    $("lxOffline").classList.add("hidden");
    $("lxShell").classList.remove("hidden");
    try {
      await loadDates();
    } catch (e) { /* ignore */ }
    renderTabUI();
    loadCurrentPane();
  }

  async function onShow() {
    const hashPane = parseHash(location.hash);
    if (hashPane) state.pane = hashPane;
    renderTabUI();
    const ok = await checkHealth(false);
    if (ok) {
      UI.setLanxinFoot(true);
      if (!state.checked) {
        state.checked = true;
        await afterOnline();
      } else {
        await loadDates().catch(() => {});
        loadCurrentPane();
      }
    } else {
      UI.setLanxinFoot(false);
    }
  }

  async function refreshAll() {
    const ok = await checkHealth(false);
    if (!ok) return;
    UI.setLanxinFoot(true);
    await loadDates().catch(() => {});
    loadCurrentPane();
  }

  // ------------------------------------------------------------ 事件绑定
  function bind() {
    document.querySelectorAll("#lxTabs button").forEach((b) => {
      b.addEventListener("click", () => switchPane(b.dataset.lx));
    });
    $("lxRefresh").addEventListener("click", refreshAll);
    $("lxOpenExternal").addEventListener("click", () => openExternal(lxUrl() + "/"));
    $("lxStartBackend").addEventListener("click", startBackend);
    $("lxRetryBackend").addEventListener("click", refreshAll);

    $("lxTodaySearch").addEventListener("input", () => {
      state.todaySearch = $("lxTodaySearch").value;
      renderToday();
    });

    document.querySelectorAll("#lxTimeChips button").forEach((b) => {
      b.addEventListener("click", () => {
        document.querySelectorAll("#lxTimeChips button").forEach((x) => x.classList.toggle("active", x === b));
        state.hFilters.tf = b.dataset.tf || "";
        state.hFilters.tt = b.dataset.tt || "";
      });
    });
    $("lxQueryBtn").addEventListener("click", queryHistory);
    $("lxQueryInput").addEventListener("keydown", (e) => { if (e.key === "Enter") queryHistory(); });

    $("lxSumGen").addEventListener("click", generateSummary);
    $("lxSumSave").addEventListener("click", saveSummary);
    $("lxSumPush").addEventListener("click", pushSummary);
    $("lxSumEditor").addEventListener("input", () => { state.summaryDirty = true; });
    $("lxSumTogglePreview").addEventListener("click", () => {
      state.summaryPreview = !state.summaryPreview;
      renderSummary();
    });

    $("wbSave").addEventListener("click", () => saveWbSettings(false));
    $("wbTestLlm").addEventListener("click", testWbLlm);
    $("wbTestFs").addEventListener("click", testWbFeishu);
    $("wbOauthStart").addEventListener("click", () => openExternal(lxUrl() + "/api/oauth/start"));
    $("wbOauthLogout").addEventListener("click", async () => {
      try {
        await lxFetch("/api/oauth/logout", { method: "POST" });
        UI.toast("已退出飞书授权", "ok");
        loadOauthStatus();
      } catch (e) { UI.toast("退出授权失败：" + (e.message || e), "err"); }
    });

    window.addEventListener("hashchange", () => {
      if (UI.currentTool() !== "lanxin") return;
      const p = parseHash(location.hash);
      if (p && p !== state.pane) { switchPane(p); }
    });
  }

  function init() {
    bind();
    if (UI.currentTool() === "lanxin") {
      onShow();
    }
  }

  window.Lanxin = { init: init, onShow: onShow, switchPane: switchPane };
})();
