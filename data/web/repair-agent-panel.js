(function () {
  const PANEL_ID = "toonflow-repair-agent-panel";
  const STYLE_ID = "toonflow-repair-agent-style";
  const STORAGE_KEY = "tfRepairAgentLastRun";

  function isTargetPage() {
    return location.hash.startsWith("#/scriptAgent") || location.hash.startsWith("#/production");
  }

  function findTokenInValue(value, depth) {
    if (!value || depth > 4) return "";
    if (typeof value === "string") {
      const bearer = value.match(/Bearer\s+eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/);
      if (bearer) return bearer[0];
      const jwt = value.match(/\beyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+\b/);
      if (jwt) return `Bearer ${jwt[0]}`;
      try {
        return findTokenInValue(JSON.parse(value), depth + 1);
      } catch {
        return "";
      }
    }
    if (Array.isArray(value)) {
      for (const item of value) {
        const token = findTokenInValue(item, depth + 1);
        if (token) return token;
      }
      return "";
    }
    if (typeof value === "object") {
      for (const key of Object.keys(value)) {
        const token = findTokenInValue(value[key], depth + 1);
        if (token) return token;
      }
    }
    return "";
  }

  function getToken() {
    for (const storage of [localStorage, sessionStorage]) {
      for (let i = 0; i < storage.length; i += 1) {
        const token = findTokenInValue(storage.getItem(storage.key(i)), 0);
        if (token) return token;
      }
    }
    return "";
  }

  async function request(path, options) {
    const token = getToken();
    if (!token) throw new Error("未找到登录 token，请刷新 Toonflow 或重新登录。");
    const res = await fetch(path, {
      method: options?.method || "GET",
      headers: {
        "Content-Type": "application/json",
        Authorization: token,
      },
      body: options?.body ? JSON.stringify(options.body) : undefined,
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code === 400) throw new Error(data.message || `请求失败 ${res.status}`);
    return data.data;
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        right: 16px;
        bottom: 16px;
        z-index: 99999;
        width: 460px;
        max-width: calc(100vw - 32px);
        color: #172033;
        background: rgba(255, 255, 255, 0.98);
        border: 1px solid rgba(40, 55, 80, 0.16);
        box-shadow: 0 10px 30px rgba(20, 30, 50, 0.18);
        border-radius: 8px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Microsoft YaHei", sans-serif;
        font-size: 13px;
        overflow: hidden;
      }
      #${PANEL_ID}.is-collapsed .tf-body { display: none; }
      #${PANEL_ID} .tf-head {
        display: flex;
        justify-content: space-between;
        align-items: center;
        padding: 10px 12px;
        background: #f6f8fb;
        border-bottom: 1px solid rgba(40, 55, 80, 0.1);
        cursor: pointer;
      }
      #${PANEL_ID} .tf-title { font-weight: 700; }
      #${PANEL_ID} .tf-pill {
        display: inline-flex;
        align-items: center;
        height: 20px;
        padding: 0 7px;
        border-radius: 999px;
        background: #eef2ff;
        color: #3949ab;
        font-size: 12px;
      }
      #${PANEL_ID} .tf-body { padding: 10px 12px 12px; }
      #${PANEL_ID} label { display: block; color: #61708a; margin-bottom: 5px; }
      #${PANEL_ID} textarea, #${PANEL_ID} input {
        width: 100%;
        box-sizing: border-box;
        border: 1px solid rgba(40, 55, 80, 0.18);
        border-radius: 6px;
        padding: 8px;
        color: #172033;
        background: #fff;
        font: inherit;
      }
      #${PANEL_ID} textarea { min-height: 82px; resize: vertical; }
      #${PANEL_ID} .tf-row { display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-top: 8px; }
      #${PANEL_ID} .tf-actions { display: flex; gap: 8px; margin-top: 10px; flex-wrap: wrap; }
      #${PANEL_ID} button {
        flex: 1;
        min-width: 96px;
        height: 30px;
        border: 1px solid rgba(40, 55, 80, 0.16);
        border-radius: 6px;
        background: #fff;
        color: #172033;
        cursor: pointer;
      }
      #${PANEL_ID} button.primary { border-color: #315efb; background: #315efb; color: #fff; }
      #${PANEL_ID} button.danger { border-color: #b42318; color: #b42318; }
      #${PANEL_ID} .tf-result {
        margin-top: 10px;
        max-height: 300px;
        overflow: auto;
        border-radius: 6px;
        background: #f8fafc;
        padding: 8px;
        line-height: 1.45;
        white-space: pre-wrap;
        overflow-wrap: anywhere;
      }
      #${PANEL_ID} .tf-ok { color: #12805c; }
      #${PANEL_ID} .tf-error { color: #b42318; }
    `;
    document.head.appendChild(style);
  }

  function getContextIds() {
    const text = [location.href, JSON.stringify(history.state || {})].join("\n");
    const projectMatch = text.match(/projectId["'=:%2F\s]+(\d+)/i);
    const scriptMatch = text.match(/(?:scriptId|episodesId)["'=:%2F\s]+(\d+)/i);
    return {
      projectId: projectMatch ? Number(projectMatch[1]) : null,
      scriptId: scriptMatch ? Number(scriptMatch[1]) : null,
    };
  }

  function setResult(value, className) {
    const panel = document.getElementById(PANEL_ID);
    const node = panel?.querySelector("[data-role='result']");
    if (!node) return;
    node.className = `tf-result ${className || ""}`;
    node.textContent = typeof value === "string" ? value : JSON.stringify(value, null, 2);
  }

  function ensurePanel() {
    if (!isTargetPage()) {
      document.getElementById(PANEL_ID)?.remove();
      return null;
    }
    injectStyle();
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    const ids = getContextIds();
    panel = document.createElement("div");
    panel.id = PANEL_ID;
    panel.innerHTML = `
      <div class="tf-head" data-action="toggle">
        <div class="tf-title">短剧修片</div>
        <div class="tf-pill" data-role="status">OpenMontage</div>
      </div>
      <div class="tf-body">
        <label>修片目标</label>
        <textarea data-role="target">修前10集，固定顾怀安服饰和黄墨镜；嘴型错位、人物错位、服饰漂移、道具物理错误进入重生；转场和 BGM 割裂能剪就剪。</textarea>
        <div class="tf-row">
          <div><label>projectId</label><input data-role="projectId" value="${ids.projectId || ""}" placeholder="项目ID"></div>
          <div><label>scriptIds</label><input data-role="scriptIds" value="${ids.scriptId || ""}" placeholder="1,2,3"></div>
        </div>
        <div class="tf-actions">
          <button class="primary" data-action="analyze">分析</button>
          <button data-action="refresh">读取 run</button>
          <button data-action="edit">只剪可修项</button>
          <button data-action="regen">重生不可修项</button>
          <button class="danger" data-action="rollback">回滚</button>
        </div>
        <div class="tf-result" data-role="result">先点“分析”。系统会创建 repairRun，抽帧、识别问题帧、生成修复计划；不会自动替换当前视频。</div>
      </div>
    `;
    panel.addEventListener("click", onPanelClick);
    document.body.appendChild(panel);
    return panel;
  }

  function getPanelValues() {
    const panel = ensurePanel();
    const projectId = Number(panel.querySelector("[data-role='projectId']").value);
    const scriptIds = panel
      .querySelector("[data-role='scriptIds']")
      .value.split(/[,\s，]+/)
      .map((item) => Number(item))
      .filter((item) => Number.isFinite(item) && item > 0);
    const target = panel.querySelector("[data-role='target']").value.trim();
    return { projectId, scriptIds, target };
  }

  function saveRunId(id) {
    if (id) localStorage.setItem(STORAGE_KEY, String(id));
  }

  function getRunId() {
    const raw = localStorage.getItem(STORAGE_KEY);
    return raw ? Number(raw) : null;
  }

  async function analyze() {
    const { projectId, scriptIds, target } = getPanelValues();
    if (!projectId || !target) throw new Error("需要 projectId 和修片目标。");
    setResult("正在创建 repairRun，并调用 OpenMontage 分析问题帧...");
    const run = await request("/api/repair/runs", { method: "POST", body: { projectId, scriptIds, target, scope: scriptIds.join(",") } });
    saveRunId(run.id);
    const analyzed = await request(`/api/repair/runs/${run.id}/analyze`, { method: "POST", body: {} });
    setResult(summarizeRun(analyzed), "tf-ok");
  }

  async function refresh() {
    const runId = getRunId();
    if (!runId) throw new Error("还没有 repairRun，请先分析。");
    const run = await request(`/api/repair/runs/${runId}`);
    setResult(summarizeRun(run), "tf-ok");
  }

  async function execute(action) {
    const runId = getRunId();
    if (!runId) throw new Error("还没有 repairRun，请先分析。");
    const actionMap = { edit: "edit", regen: "regenerate", rollback: "rollback" };
    const label = action === "edit" ? "只剪辑可修复项" : action === "regen" ? "把不可剪项送入 Toonflow 重生" : "回滚本次修片";
    if (!confirm(`确认执行：${label}？`)) return;
    const result = await request(`/api/repair/runs/${runId}/${actionMap[action]}`, {
      method: "POST",
      body: { confirmed: true },
    });
    setResult(result, "tf-ok");
  }

  function summarizeRun(run) {
    const summary = run.plan?.summary || {};
    const items = Array.isArray(run.items) ? run.items : [];
    const anchors = run.plan?.anchorVersions || [];
    const qa = run.qa || {};
    const lines = [
      `repairRun #${run.id} ${run.status}`,
      `轨道=${summary.totalTracks || 0}，分镜=${summary.totalStoryboards || 0}，角色锚点=${anchors.length}，问题项=${items.length}`,
      `OpenMontage=${run.bridge?.used ? "已调用" : run.bridge?.reason || "未调用"}`,
      `真实分析=${qa.analyzedCount ?? 0}，跳过=${qa.skippedCount ?? 0}`,
      "",
      "问题项:",
      ...items.slice(0, 12).map((item) => {
        const result = item.result || {};
        const artifactCount = Object.values(result.artifacts || {}).flat().length;
        const problemFrames = Array.isArray(result.problemFrames) ? result.problemFrames : [];
        const firstProblem = problemFrames[0]?.problem || "";
        const output = result.outputVideoId || result.videoId || result.regenerateTaskVideoId || "";
        const blocked = result.blockedReason || result.error || "";
        return `#${item.id} 轨道=${item.trackId} 动作=${item.action} 状态=${item.status} 严重度=${item.severity} 输出=${output || "-"} 产物=${artifactCount} 问题帧=${problemFrames.length}${firstProblem ? ` 首帧问题=${firstProblem}` : ""}${blocked ? ` 阻塞=${blocked}` : ""}`;
      }),
      "",
      "角色锚点:",
      ...anchors.slice(0, 6).map((item) => `asset=${item.assetName || item.assetId}: ${item.newAnchor}`),
      "",
      "QA:",
      `预检=${qa.toolPreflight ? "已有" : "待分析"}`,
      `lipSync=${qa.toolPreflight?.tools?.lip_sync?.status || "unknown"}，transcriber=${qa.toolPreflight?.tools?.transcriber?.status || "unknown"}`,
    ];
    return lines.join("\n");
  }

  async function onPanelClick(event) {
    const target = event.target;
    if (!(target instanceof HTMLElement)) return;
    const action = target.dataset.action;
    if (!action) return;
    if (action === "toggle") {
      document.getElementById(PANEL_ID)?.classList.toggle("is-collapsed");
      return;
    }
    try {
      if (action === "analyze") await analyze();
      else if (action === "refresh") await refresh();
      else if (action === "edit" || action === "regen" || action === "rollback") await execute(action);
    } catch (error) {
      setResult(error.message || String(error), "tf-error");
    }
  }

  function boot() {
    ensurePanel();
  }

  window.addEventListener("hashchange", boot);
  if (document.readyState === "loading") document.addEventListener("DOMContentLoaded", boot);
  else boot();
})();
