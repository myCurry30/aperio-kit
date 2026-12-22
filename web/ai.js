/* AI 整理（待办页）与 AI 模型配置 / 用量（设置页）
 * 依赖 window.Data（服务器模式 API）与 window.AperioUI。
 */
(function () {
  "use strict";

  const $ = (id) => document.getElementById(id);
  const D = window.Data;
  const UI = window.AperioUI;
  const esc = UI.esc;

  const PROVIDERS = {
    deepseek: { name: "DeepSeek", base_url: "https://api.deepseek.com", model: "deepseek-chat" },
    qwen: { name: "通义千问", base_url: "https://dashscope.aliyuncs.com/compatible-mode/v1", model: "qwen-plus" },
    openai: { name: "OpenAI", base_url: "https://api.openai.com/v1", model: "gpt-4o-mini" },
    custom: { name: "自定义", base_url: "", model: "" },
  };

  const state = {
    jobs: [],
    pollTimer: null,
    activeConfirmId: null,
    selectedJobId: null,
    configs: [],
    activeConfigId: null,
    editingConfigId: null,
    todoShow: false,
    initialized: false,
    busyJobs: {},
  };

  function isServer() { return D.mode() === "server"; }

  function fmtDateTime(ts) { return UI.fmtDateTime(ts); }

  // ------------------------------------------------------------ 待办页：AI 整理框
  function setAiHint(text, err) {
    const el = $("aiHint");
    if (!el) return;
    el.textContent = text || "";
    el.style.color = err ? "var(--ot-danger)" : "";
    const input = $("aiInput");
    if (input) {
      if (err) {
        input.setAttribute("aria-invalid", "true");
        input.setAttribute("aria-describedby", "aiHint");
      } else {
        input.removeAttribute("aria-invalid");
        input.removeAttribute("aria-describedby");
      }
    }
  }

  function fillFolders() {
    const sel = $("aiFolder");
    if (!sel) return;
    const cur = sel.value;
    sel.innerHTML = '<option value="">根目录</option>';
    D.folders().forEach((f) => {
      const opt = document.createElement("option");
      opt.value = f.id;
      opt.textContent = f.name;
      sel.appendChild(opt);
    });
    if (cur && [...sel.options].some((o) => o.value === cur)) sel.value = cur;
  }

  function jobSuggestions(job) {
    if (!job) return [];
    if (Array.isArray(job.suggestions)) return job.suggestions;
    const r = job.result;
    if (r) {
      if (Array.isArray(r)) return r;
      if (Array.isArray(r.suggestions)) return r.suggestions;
    }
    return [];
  }

  function jobStatusLabel(status) {
    const map = { waiting: "排队等待", running: "AI 整理中…", ready: "整理完成，待确认", failed: "整理失败", applied: "已应用", cancelled: "已取消" };
    return map[status] || status;
  }

  function renderJobs() {
    const box = $("aiJobs");
    if (!box) return;
    box.innerHTML = "";
    if (!state.jobs.length) return;
    const sorted = state.jobs.slice().sort((a, b) => (b.created_at || 0) - (a.created_at || 0));
    sorted.slice(0, 8).forEach((job) => {
      const row = document.createElement("div");
      row.className = "ai-job";
      const status = job.status || "waiting";
      const busy = status === "waiting" || status === "running";
      const n = jobSuggestions(job).length;
      let extra = "";
      if (status === "ready") extra = "已整理出 " + n + " 条建议";
      else if (status === "applied") extra = "已应用（" + (job.applied_count != null ? job.applied_count : n) + " 条）";
      else if (status === "failed") extra = job.error || "未知错误";

      const statusIcon = status === "failed" ? "alert" : (status === "applied" ? "check" : "sparkle");
      row.innerHTML =
        (busy ? '<div class="spinner" aria-hidden="true"></div>' : '<div class="job-ico' + (status === "failed" ? " is-err" : "") + '" aria-hidden="true">' +
          (window.AperioIcons ? window.AperioIcons.get(statusIcon) : "") + "</div>") +
        '<div class="body"><div class="title">' + esc(jobStatusLabel(status)) +
        (job.folder_name ? ' · 分组：' + esc(job.folder_name) : "") +
        ' <span class="small" style="font-weight:400">' + esc(fmtDateTime(job.created_at)) + "</span></div>" +
        '<div class="excerpt">' + esc(job.text || "") + "</div>" +
        (status === "failed" ? '<div class="error">' + esc(extra) + "</div>" :
          (extra ? '<div class="excerpt">' + esc(extra) + "</div>" : "")) +
        "</div>";

      const actions = document.createElement("div");
      actions.style.cssText = "display:flex;gap:4px;flex-wrap:wrap;justify-content:flex-end";
      if (status === "ready") {
        const b = document.createElement("button");
        b.className = "btn sm primary";
        b.textContent = state.activeConfirmId === job.id ? "收起确认" : "查看建议";
        b.addEventListener("click", () => {
          state.activeConfirmId = state.activeConfirmId === job.id ? null : job.id;
          state.selectedJobId = job.id;
          confirmDraft = null;
          renderJobs();
          renderConfirm();
        });
        actions.appendChild(b);
      }
      if (status === "failed") {
        const b = document.createElement("button");
        b.className = "btn sm";
        b.textContent = "重试";
        b.disabled = !!state.busyJobs[job.id];
        b.addEventListener("click", () => retryJob(job));
        actions.appendChild(b);
      }
      if (!busy) {
        const del = document.createElement("button");
        del.className = "btn sm ghost icon-only";
        del.title = "删除任务";
        del.setAttribute("aria-label", "删除 AI 整理任务");
        del.innerHTML = window.AperioIcons ? window.AperioIcons.get("close") : "×";
        del.addEventListener("click", async () => {
          try {
            await D.deleteAiJob(job.id);
            if (state.activeConfirmId === job.id) { state.activeConfirmId = null; state.selectedJobId = null; }
            state.jobs = state.jobs.filter((j) => j.id !== job.id);
            renderJobs();
            renderConfirm();
          } catch (e) { UI.toast(e.message || "删除失败", "err"); }
        });
        actions.appendChild(del);
      }
      row.appendChild(actions);
      box.appendChild(row);
    });
  }

  let confirmDraft = null;
  let confirmDraftJob = null;

  function initDraft(job) {
    const suggestions = jobSuggestions(job) || [];
    confirmDraft = suggestions.map((s, i) => ({
      index: s.index != null ? s.index : i,
      checked: true,
      title: s.title || "",
      description: s.description || "",
      due: s.due || "",
      after: Array.isArray(s.after) ? s.after : [],
    }));
    confirmDraftJob = job.id;
  }

  function renderConfirm() {
    const box = $("aiConfirm");
    if (!box) return;
    const job = state.jobs.find((j) => j.id === state.activeConfirmId);
    if (!job || job.status !== "ready") {
      box.classList.add("hidden");
      box.innerHTML = "";
      return;
    }
    if (!confirmDraft || confirmDraftJob !== job.id) initDraft(job);

    box.classList.remove("hidden");
    box.innerHTML = "";
    const head = document.createElement("div");
    head.className = "panel-title-row";
    head.innerHTML = '<h2 style="font-size:13px">确认要添加的待办 <span class="hint">可勾选、改标题 / 描述 / 截止日期；未勾选的不会添加</span></h2>';
    box.appendChild(head);

    if (!confirmDraft.length) {
      const p = document.createElement("div");
      p.className = "muted";
      p.textContent = "这次没有整理出可用的建议，可删除任务后重新提交。";
      box.appendChild(p);
      return;
    }

    const list = document.createElement("div");
    list.className = "suggestion-list";
    confirmDraft.forEach((d, idx) => {
      const row = document.createElement("div");
      row.className = "suggestion";

      const cb = document.createElement("input");
      cb.type = "checkbox";
      cb.checked = d.checked;
      cb.addEventListener("change", () => { d.checked = cb.checked; updateApplyBtn(); });

      const body = document.createElement("div");
      body.className = "s-body";

      const title = document.createElement("input");
      title.className = "s-title";
      title.value = d.title;
      title.addEventListener("input", () => { d.title = title.value; });

      body.appendChild(title);

      const desc = document.createElement("textarea");
      desc.className = "s-desc";
      desc.value = d.description;
      desc.rows = d.description ? 2 : 1;
      desc.addEventListener("input", () => { d.description = desc.value; });
      body.appendChild(desc);

      const meta = document.createElement("div");
      meta.className = "s-meta";
      const due = document.createElement("input");
      due.type = "text";
      due.className = "s-due";
      due.placeholder = "截止（如 2026-12-25 或 2026-12-25 15:00）";
      due.value = d.due || "";
      due.addEventListener("input", () => { d.due = due.value; });
      meta.appendChild(due);
      if (d.after && d.after.length) {
        const pill = document.createElement("span");
        pill.className = "tag-pill warn";
        const names = d.after.map((a) => {
          const dep = confirmDraft.find((x) => x.index === a);
          return dep ? ("#" + (a + 1) + " " + (dep.title || "未命名")) : ("#" + (a + 1));
        });
        pill.textContent = "依赖：" + names.join("、");
        meta.appendChild(pill);
      }
      body.appendChild(meta);

      const del = document.createElement("button");
      del.className = "s-del";
      del.title = "不添加此项";
      del.setAttribute("aria-label", "不添加此项");
      del.innerHTML = window.AperioIcons ? window.AperioIcons.get("close") : "×";
      del.addEventListener("click", () => { d.checked = false; row.style.opacity = "0.45"; cb.checked = false; updateApplyBtn(); });

      row.appendChild(cb);
      row.appendChild(body);
      row.appendChild(del);
      list.appendChild(row);
    });
    box.appendChild(list);

    const foot = document.createElement("div");
    foot.className = "row";
    const applyBtn = document.createElement("button");
    applyBtn.className = "btn primary";
    applyBtn.id = "aiApplyBtn";
    applyBtn.addEventListener("click", applyConfirm);
    const cancelBtn = document.createElement("button");
    cancelBtn.className = "btn";
    cancelBtn.textContent = "暂不应用";
    cancelBtn.addEventListener("click", () => {
      state.activeConfirmId = null;
      confirmDraft = null;
      confirmDraftJob = null;
      renderJobs();
      renderConfirm();
    });
    foot.appendChild(applyBtn);
    foot.appendChild(cancelBtn);
    box.appendChild(foot);
    updateApplyBtn();
  }

  function updateApplyBtn() {
    const btn = $("aiApplyBtn");
    if (!btn || !confirmDraft) return;
    const n = confirmDraft.filter((d) => d.checked && d.title.trim()).length;
    btn.textContent = "应用选中的 " + n + " 条";
    btn.disabled = n === 0;
  }

  async function applyConfirm() {
    const job = state.jobs.find((j) => j.id === state.activeConfirmId);
    if (!job || !confirmDraft) return;
    const selections = confirmDraft
      .filter((d) => d.checked && d.title.trim())
      .map((d) => {
        const idx = d.index;
        return {
          index: idx,
          title: d.title.trim(),
          description: d.description || "",
          due: (d.due || "").trim(),
          after: (d.after || []).filter((a) => {
            const dep = confirmDraft.find((x) => x.index === a);
            return dep && dep.checked && dep.title.trim();
          }),
        };
      });
    if (!selections.length) { UI.toast("请至少勾选一条有效的待办", ""); return; }
    const btn = $("aiApplyBtn");
    if (btn) { btn.disabled = true; btn.textContent = "正在添加到待办…"; }
    try {
      const res = await D.applyAiJob(job.id, selections);
      const created = res && res.created != null ? res.created : selections.length;
      UI.toast("已添加 " + created + " 条待办", "ok");
      state.activeConfirmId = null;
      confirmDraft = null;
      confirmDraftJob = null;
      await loadJobs();
      if (D.mode() === "server") { try { await D.refresh(); } catch (e) { /* ignore */ } }
      UI.renderTodos();
      renderJobs();
      renderConfirm();
    } catch (e) {
      UI.toast("应用失败：" + (e.message || e), "err");
      if (btn) updateApplyBtn();
    }
  }

  async function retryJob(job) {
    state.busyJobs[job.id] = true;
    renderJobs();
    try {
      await D.retryAiJob(job.id, job.text || "");
      await loadJobs();
      ensurePolling();
    } catch (e) {
      UI.toast("重试失败：" + (e.message || e), "err");
    } finally {
      delete state.busyJobs[job.id];
      renderJobs();
    }
  }

  async function submitAiJob() {
    if (!isServer()) {
      setAiHint("AI 整理需先连接服务器（设置 → 数据中心）", true);
      return;
    }
    const text = $("aiInput").value.trim();
    if (!text) { $("aiInput").focus(); setAiHint("请先输入要整理的内容", true); return; }
    const folderId = $("aiFolder").value || "";
    const btn = $("aiSubmit");
    UI.setBusy(btn, true, { busyText: "提交中…" });
    setAiHint("");
    try {
      const res = await D.createAiJob({ kind: "organize", text: text, folder_id: folderId });
      const job = res && res.job ? res.job : res;
      $("aiInput").value = "";
      await loadJobs();
      ensurePolling();
      setAiHint("已提交，AI 正在整理…");
      if (job && job.id) {
        state.activeConfirmId = job.id;
        state.selectedJobId = job.id;
      }
    } catch (e) {
      setAiHint(e.message || "提交失败", true);
      UI.toast("提交失败：" + (e.message || e), "err");
    } finally {
      UI.setBusy(btn, false);
    }
  }

  async function loadJobs() {
    if (!isServer()) { state.jobs = []; renderJobs(); return; }
    try {
      const data = await D.listAiJobs();
      state.jobs = Array.isArray(data) ? data : ((data && data.jobs) || []);
      renderJobs();
      const ready = state.jobs.find((j) => j.id === state.activeConfirmId && j.status === "ready");
      if (ready && (!confirmDraft || confirmDraftJob !== ready.id)) initDraft(ready);
      if (state.activeConfirmId) renderConfirm();
      const hasPending = state.jobs.some((j) => j.status === "waiting" || j.status === "running");
      if (!hasPending) stopPolling();
    } catch (e) {
      /* 静默：下次轮询重试 */
    }
  }

  function ensurePolling() {
    if (state.pollTimer) return;
    state.pollTimer = setInterval(async () => {
      if (document.hidden) return;
      const hasPending = state.jobs.some((j) => j.status === "waiting" || j.status === "running");
      if (!hasPending) { stopPolling(); return; }
      await loadJobs();
    }, 1500);
  }

  function stopPolling() {
    if (state.pollTimer) { clearInterval(state.pollTimer); state.pollTimer = null; }
  }

  function onTodoShow() {
    state.todoShow = true;
    fillFolders();
    if (!isServer()) {
      state.jobs = [];
      state.activeConfirmId = null;
      confirmDraft = null;
      confirmDraftJob = null;
      renderJobs();
      renderConfirm();
      setAiHint("本机模式：AI 整理需先连接服务器（设置 → 数据中心）", true);
      UI.setBusy($("aiSubmit"), false);
      $("aiSubmit").disabled = true;
      return;
    }
    UI.setBusy($("aiSubmit"), false);
    if ($("aiHint").textContent.indexOf("本机模式") >= 0) setAiHint("");
    loadJobs().then(() => {
      const hasPending = state.jobs.some((j) => j.status === "waiting" || j.status === "running");
      if (hasPending) ensurePolling();
      // 自动展开最新一个 ready 且未应用的任务
      if (!state.activeConfirmId) {
        const ready = state.jobs.find((j) => j.status === "ready" && !j.applied_at);
        if (ready) {
          state.activeConfirmId = ready.id;
          initDraft(ready);
          renderJobs();
          renderConfirm();
        }
      }
    });
  }

  // ------------------------------------------------------------ 设置页：模型配置
  function setCfgState(text, mode) {
    const el = $("aiCfgState");
    if (!el) return;
    el.textContent = text;
    el.style.color = mode === "err" ? "var(--ot-danger)" : "";
  }

  async function refreshSettings() {
    const server = isServer();
    const addBtn = $("aiCfgAdd");
    const usageBtn = $("aiUsageBtn");
    if (!server) {
      addBtn.disabled = true;
      usageBtn.disabled = true;
      setCfgState("本机模式：AI 整理需连接服务器（密钥与任务在服务器保存）。");
      $("aiConfigs").innerHTML = '<div class="muted">连接服务器后在这里管理 DeepSeek / 通义千问 / OpenAI / 自定义模型配置。</div>';
      $("aiUsageSummary").textContent = "连接服务器后显示近 30 天调用统计";
      return;
    }
    addBtn.disabled = false;
    usageBtn.disabled = false;
    try {
      const data = await D.getAiConfigs();
      state.configs = Array.isArray(data) ? data : ((data && data.configs) || []);
      state.activeConfigId = data && data.active_id != null ? data.active_id : (state.configs.find((c) => c.is_active) || {}).id;
      renderConfigs();
      setCfgState(state.configs.length ? "" : "尚未配置模型。点击「添加配置」填写服务商与 API Key。");
      loadUsageSummary();
    } catch (e) {
      setCfgState("加载配置失败：" + (e.message || e), "err");
    }
  }

  function providerName(p) {
    return (PROVIDERS[p] && PROVIDERS[p].name) || p || "自定义";
  }

  function renderConfigs() {
    const box = $("aiConfigs");
    box.innerHTML = "";
    if (!state.configs.length) {
      box.innerHTML = '<div class="muted">尚无模型配置。</div>';
      return;
    }
    state.configs.forEach((c) => {
      const row = document.createElement("div");
      row.className = "cfg-row" + (c.id === state.activeConfigId ? " active" : "");
      row.style.cursor = "pointer";
      row.innerHTML = '<span class="c-check" aria-hidden="true">' + (c.id === state.activeConfigId && window.AperioIcons ? window.AperioIcons.get("check") : "") + '</span>' +
        '<div class="c-main"><div class="c-name">' + esc(c.name || providerName(c.provider)) +
        (c.has_api_key ? "" : ' <span class="badge-status err">未填 Key</span>') + '</div>' +
        '<div class="c-sub">' + esc(providerName(c.provider)) + ' · ' + esc(c.model || "未填模型") + ' · ' + esc(c.base_url || "") +
        (c.format === "responses" ? " · Responses" : "") + '</div></div>';
      const edit = document.createElement("button");
      edit.className = "btn sm";
      edit.textContent = "编辑";
      edit.addEventListener("click", (ev) => { ev.stopPropagation(); openCfgModal(c); });
      row.appendChild(edit);
      row.addEventListener("click", async () => {
        if (c.id === state.activeConfigId) return;
        try {
          await D.saveAiConfigs({ configs: state.configs, active_id: c.id });
          state.activeConfigId = c.id;
          renderConfigs();
          UI.toast("已设为当前配置", "ok");
        } catch (e) { UI.toast(e.message || "切换失败", "err"); }
      });
      box.appendChild(row);
    });
  }

  function openCfgModal(cfg) {
    state.editingConfigId = cfg ? cfg.id : null;
    $("aiCfgModalTitle").textContent = cfg ? "编辑模型配置" : "添加模型配置";
    $("cfgName").value = cfg ? (cfg.name || "") : "";
    $("cfgProvider").value = cfg ? (cfg.provider || "deepseek") : "deepseek";
    $("cfgBaseUrl").value = cfg ? (cfg.base_url || "") : PROVIDERS.deepseek.base_url;
    $("cfgApiKey").value = "";
    $("cfgApiKey").placeholder = cfg && cfg.has_api_key ? ("已保存 " + (cfg.api_key_masked || "••••••••") + "（留空沿用）") : "sk-...";
    $("cfgModel").value = cfg ? (cfg.model || "") : PROVIDERS.deepseek.model;
    $("cfgThinking").value = cfg ? (cfg.thinking || "off") : "off";
    $("cfgFormat").value = cfg ? (cfg.format || "chat") : "chat";
    $("cfgVision").checked = !!(cfg && cfg.vision);
    $("cfgDelete").classList.toggle("hidden", !cfg);
    $("cfgTestState").textContent = "";
    $("cfgTestResult").textContent = "";
    $("cfgTestResult").className = "result-box";
    clearCfgErrors();
    if (UI.openModal) UI.openModal($("aiCfgModal"), $("cfgName"));
    else $("aiCfgModal").classList.remove("hidden");
  }

  function closeCfgModal() {
    if (UI.closeModal) UI.closeModal($("aiCfgModal"));
    else $("aiCfgModal").classList.add("hidden");
    state.editingConfigId = null;
  }

  function clearCfgErrors() {
    ["cfgBaseUrl", "cfgModel"].forEach((id) => {
      const el = $(id);
      if (!el) return;
      el.removeAttribute("aria-invalid");
      el.removeAttribute("aria-describedby");
    });
  }

  function markCfgError(id, msg) {
    UI.setResult($("cfgTestResult"), msg, "err");
    const el = $(id);
    if (el) {
      el.setAttribute("aria-invalid", "true");
      el.setAttribute("aria-describedby", "cfgTestResult");
      el.focus();
    }
    $("cfgTestResult").setAttribute("role", "alert");
  }

  function readCfgForm() {
    const body = {
      name: $("cfgName").value.trim(),
      provider: $("cfgProvider").value,
      base_url: $("cfgBaseUrl").value.trim(),
      model: $("cfgModel").value.trim(),
      thinking: $("cfgThinking").value,
      format: $("cfgFormat").value,
      vision: $("cfgVision").checked,
    };
    const key = $("cfgApiKey").value.trim();
    if (key) body.api_key = key;
    return body;
  }

  async function testCfg() {
    if (!isServer()) return;
    const body = readCfgForm();
    if (state.editingConfigId) body.id = state.editingConfigId;
    clearCfgErrors();
    if (!body.base_url) { markCfgError("cfgBaseUrl", "请填写接口地址（Base URL）"); return; }
    if (!body.model) { markCfgError("cfgModel", "请填写模型名称"); return; }
    $("cfgTestState").textContent = "测试中…";
    $("cfgTest").disabled = true;
    $("cfgTest").setAttribute("aria-busy", "true");
    try {
      const data = await D.aiTest(body);
      $("cfgTestState").textContent = "";
      UI.setResult($("cfgTestResult"),
        "连接成功 · 回复：" + (data.reply || "正常") +
        (data.latency_ms != null ? " · 耗时 " + data.latency_ms + "ms" : "") +
        (data.usage && data.usage.total_tokens ? " · tokens " + data.usage.total_tokens : ""), "ok");
    } catch (e) {
      $("cfgTestState").textContent = "";
      UI.setResult($("cfgTestResult"), "连接失败：" + (e.message || e), "err");
    } finally {
      $("cfgTest").disabled = false;
      $("cfgTest").removeAttribute("aria-busy");
      $("cfgTestState").setAttribute("role", "status");
    }
  }

  async function saveCfg() {
    if (!isServer()) return;
    const body = readCfgForm();
    if (!body.name) body.name = providerName(body.provider);
    clearCfgErrors();
    if (!body.base_url) { markCfgError("cfgBaseUrl", "请填写接口地址（Base URL）"); return; }
    if (!body.model) { markCfgError("cfgModel", "请填写模型名称"); return; }
    UI.setBusy($("aiCfgSave"), true, { busyText: "保存中…" });
    const configs = state.configs.map((c) => Object.assign({}, c));
    if (state.editingConfigId) {
      const idx = configs.findIndex((c) => c.id === state.editingConfigId);
      if (idx >= 0) {
        const merged = Object.assign({}, configs[idx], body);
        // 仅提交变更字段，保留服务端密钥
        configs[idx] = {
          id: merged.id, name: merged.name, provider: merged.provider, base_url: merged.base_url,
          model: merged.model, thinking: merged.thinking, format: merged.format, vision: merged.vision,
        };
        if (body.api_key) configs[idx].api_key = body.api_key;
      }
    } else {
      configs.push(body);
    }
    try {
      const active_id = state.activeConfigId || (state.editingConfigId || null);
      const res = await D.saveAiConfigs({ configs: configs, active_id: active_id });
      closeCfgModal();
      UI.toast("配置已保存", "ok");
      state.configs = Array.isArray(res) ? res : ((res && res.configs) || []);
      state.activeConfigId = res && res.active_id != null ? res.active_id : active_id;
      if (state.activeConfigId == null) {
        const first = state.configs.find((c) => c.id);
        if (first) {
          state.activeConfigId = first.id;
          await D.saveAiConfigs({ configs: state.configs, active_id: first.id }).catch(() => {});
        }
      }
      renderConfigs();
      setCfgState("");
    } catch (e) {
      UI.setResult($("cfgTestResult"), "保存失败：" + (e.message || e), "err");
    } finally {
      UI.setBusy($("aiCfgSave"), false);
    }
  }

  async function deleteCfg() {
    if (!state.editingConfigId) return;
    if (!confirm("确定删除这个模型配置吗？")) return;
    const configs = state.configs.filter((c) => c.id !== state.editingConfigId).map((c) => Object.assign({}, c));
    try {
      const active_id = state.activeConfigId === state.editingConfigId ? (configs[0] ? configs[0].id : null) : state.activeConfigId;
      const res = await D.saveAiConfigs({ configs: configs, active_id: active_id });
      closeCfgModal();
      state.configs = Array.isArray(res) ? res : ((res && res.configs) || configs);
      state.activeConfigId = res && res.active_id != null ? res.active_id : active_id;
      renderConfigs();
      UI.toast("配置已删除", "ok");
    } catch (e) { UI.toast(e.message || "删除失败", "err"); }
  }

  function onProviderChange() {
    const p = $("cfgProvider").value;
    const def = PROVIDERS[p];
    if (!def) return;
    if (!state.editingConfigId || p !== "custom") {
      $("cfgBaseUrl").value = def.base_url;
      $("cfgModel").value = def.model;
    }
  }

  // ------------------------------------------------------------ 设置页：用量
  async function loadUsageSummary() {
    if (!isServer()) return;
    try {
      const data = await D.aiUsage(30);
      const s = (data && data.summary) || {};
      const calls = s.calls != null ? s.calls : (s.count != null ? s.count : 0);
      const tokens = s.total_tokens != null ? s.total_tokens : 0;
      $("aiUsageSummary").textContent = calls
        ? "近 30 天调用 " + calls + " 次 · tokens " + tokens + (s.failed ? " · 失败 " + s.failed : "")
        : "近 30 天暂无调用";
    } catch (e) {
      $("aiUsageSummary").textContent = "用量统计不可用";
    }
  }

  async function loadUsageList() {
    if (!isServer()) return;
    const days = $("usageDays").value;
    const kind = $("usageKind").value;
    const box = $("usageList");
    box.innerHTML = '<div class="muted" style="padding:8px">加载中…</div>';
    try {
      const data = await D.aiUsage(days, kind);
      const items = (data && (data.items || data.records)) || [];
      const s = (data && data.summary) || {};
      $("usageSummary").textContent = (s.calls != null ? "共 " + s.calls + " 次 · " : "") + "tokens " + (s.total_tokens != null ? s.total_tokens : 0);
      if (!items.length) {
        box.innerHTML = '<div class="muted" style="padding:8px">该时间范围内没有调用记录。</div>';
        return;
      }
      box.innerHTML = "";
      items.forEach((it) => {
        const row = document.createElement("div");
        row.className = "usage-row";
        const ok = it.status !== "failed" && !it.error;
        row.innerHTML = '<div class="t-main" style="flex:1;min-width:0"><div class="c-name">' +
          esc(kindLabelUsage(it.kind)) + ' · ' + esc(it.provider || "") + ' · ' + esc(it.model || "") +
          ' <span class="badge-status ' + (ok ? "ok" : "err") + '">' + (ok ? "成功" : "失败") + '</span></div>' +
          '<div class="c-sub">' + esc(fmtDateTime(it.created_at)) +
          (it.prompt_tokens != null || it.completion_tokens != null ? " · 输入 " + (it.prompt_tokens || 0) + " / 输出 " + (it.completion_tokens || 0) : "") +
          (it.total_tokens != null ? " · 合计 " + it.total_tokens : "") +
          (it.latency_ms != null ? " · " + it.latency_ms + "ms" : "") + '</div>' +
          (it.error ? '<div class="error" style="font-size:11px;color:var(--ot-danger);margin-top:2px">' + esc(it.error) + "</div>" : "") +
          '</div>';
        box.appendChild(row);
      });
    } catch (e) {
      box.innerHTML = '<div class="muted" style="padding:8px;color:var(--ot-danger)">加载失败：' + esc(e.message || e) + "</div>";
    }
  }

  function kindLabelUsage(k) {
    const map = { organize: "AI 整理", test: "连接测试", tidy: "整理" };
    return map[k] || k || "调用";
  }

  function openUsageModal() {
    if (UI.openModal) UI.openModal($("aiUsageModal"));
    else $("aiUsageModal").classList.remove("hidden");
    loadUsageList();
  }

  function closeUsageModal() {
    if (UI.closeModal) UI.closeModal($("aiUsageModal"));
    else $("aiUsageModal").classList.add("hidden");
  }

  // ------------------------------------------------------------ 事件绑定
  function bind() {
    $("aiToggleBtn").addEventListener("click", () => {
      const body = $("aiBody");
      const hidden = body.classList.toggle("hidden");
      $("aiToggleBtn").textContent = hidden ? "展开" : "收起";
    });
    $("aiSubmit").addEventListener("click", submitAiJob);
    $("aiInput").addEventListener("keydown", (e) => {
      if ((e.ctrlKey || e.metaKey) && e.key === "Enter") submitAiJob();
    });

    $("aiCfgAdd").addEventListener("click", () => openCfgModal(null));
    $("aiCfgClose").addEventListener("click", closeCfgModal);
    $("aiCfgCancel").addEventListener("click", closeCfgModal);
    $("aiCfgSave").addEventListener("click", saveCfg);
    $("cfgTest").addEventListener("click", testCfg);
    $("cfgDelete").addEventListener("click", deleteCfg);
    $("cfgProvider").addEventListener("change", onProviderChange);

    $("aiUsageBtn").addEventListener("click", openUsageModal);
    $("aiUsageClose").addEventListener("click", closeUsageModal);
    $("aiUsageDone").addEventListener("click", closeUsageModal);
    $("usageDays").addEventListener("change", loadUsageList);
    $("usageKind").addEventListener("change", loadUsageList);

    document.addEventListener("mousedown", (e) => {
      if (e.target === $("aiCfgModal")) closeCfgModal();
      if (e.target === $("aiUsageModal")) closeUsageModal();
    });
  }

  function init() {
    if (state.initialized) return;
    state.initialized = true;
    bind();
    fillFolders();
    D.onChange(() => {
      if (UI.currentTool() === "todo") fillFolders();
    });
  }

  window.AperioAI = {
    init: init,
    onTodoShow: onTodoShow,
    refreshSettings: refreshSettings,
    loadJobs: loadJobs,
  };
})();
