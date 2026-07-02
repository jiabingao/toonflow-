(function () {
  const PANEL_ID = "production-agent-status-panel";
  const STYLE_ID = "production-agent-status-style";
  const API_BASE = "";
  const REFRESH_MS = 15000;
  const POSITION_KEY = "tfProductionStatusPosition";

  let timer = null;
  let lastStatus = null;
  let resizeBound = false;

  function isProductionPage() {
    return location.hash.startsWith("#/production");
  }

  function injectStyle() {
    if (document.getElementById(STYLE_ID)) return;
    const style = document.createElement("style");
    style.id = STYLE_ID;
    style.textContent = `
      #${PANEL_ID} {
        position: fixed;
        left: 16px;
        bottom: 16px;
        z-index: 99999;
        width: 360px;
        max-width: calc(100vw - 32px);
        color: #172033;
        background: rgba(255, 255, 255, 0.96);
        border: 1px solid rgba(40, 55, 80, 0.16);
        box-shadow: 0 10px 30px rgba(20, 30, 50, 0.18);
        border-radius: 8px;
        font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif;
        font-size: 13px;
        overflow: hidden;
        backdrop-filter: blur(8px);
      }
      #${PANEL_ID}.is-collapsed .tf-body { display: none; }
      #${PANEL_ID} .tf-head {
        display: flex;
        align-items: center;
        justify-content: space-between;
        padding: 10px 12px;
        background: #f6f8fb;
        border-bottom: 1px solid rgba(40, 55, 80, 0.1);
        cursor: grab;
        touch-action: none;
        user-select: none;
      }
      #${PANEL_ID}.is-dragging .tf-head { cursor: grabbing; }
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
      #${PANEL_ID} .tf-row {
        display: flex;
        justify-content: space-between;
        gap: 12px;
        margin: 6px 0;
      }
      #${PANEL_ID} .tf-row span:first-child { color: #61708a; white-space: nowrap; }
      #${PANEL_ID} .tf-row span:last-child { text-align: right; overflow-wrap: anywhere; }
      #${PANEL_ID} .tf-stage {
        margin: 8px 0;
        padding: 8px;
        border-radius: 6px;
        background: #f8fafc;
        line-height: 1.45;
      }
      #${PANEL_ID} .tf-actions {
        display: flex;
        gap: 8px;
        margin-top: 10px;
      }
      #${PANEL_ID} button {
        flex: 1;
        height: 30px;
        border: 1px solid rgba(40, 55, 80, 0.16);
        border-radius: 6px;
        background: #fff;
        color: #172033;
        cursor: pointer;
      }
      #${PANEL_ID} button.primary {
        border-color: #315efb;
        background: #315efb;
        color: #fff;
      }
      #${PANEL_ID} button:disabled {
        opacity: 0.5;
        cursor: not-allowed;
      }
      #${PANEL_ID} .tf-list {
        max-height: 90px;
        overflow: auto;
        margin-top: 8px;
        padding: 7px;
        border-radius: 6px;
        background: #fff7ed;
        color: #8a3f0a;
        line-height: 1.4;
      }
      #${PANEL_ID} .tf-ok { color: #12805c; }
      #${PANEL_ID} .tf-warn { color: #b54708; }
      #${PANEL_ID} .tf-error { color: #b42318; }
    `;
    document.head.appendChild(style);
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

  function clamp(value, min, max) {
    return Math.max(min, Math.min(max, value));
  }

  function getSavedPosition() {
    try {
      const saved = JSON.parse(localStorage.getItem(POSITION_KEY) || "null");
      if (!saved || !Number.isFinite(saved.left) || !Number.isFinite(saved.top)) return null;
      return saved;
    } catch {
      return null;
    }
  }

  function applyPanelPosition(panel) {
    const saved = getSavedPosition();
    if (!saved) return;
    const rect = panel.getBoundingClientRect();
    const left = clamp(saved.left, 8, Math.max(8, window.innerWidth - rect.width - 8));
    const top = clamp(saved.top, 8, Math.max(8, window.innerHeight - rect.height - 8));
    panel.style.left = `${left}px`;
    panel.style.top = `${top}px`;
    panel.style.right = "auto";
    panel.style.bottom = "auto";
  }

  function savePanelPosition(panel) {
    const rect = panel.getBoundingClientRect();
    localStorage.setItem(POSITION_KEY, JSON.stringify({ left: rect.left, top: rect.top }));
  }

  function bindPanelDrag(panel) {
    const header = panel.querySelector(".tf-head");
    if (!header) return;

    let drag = null;

    const moveDrag = (event) => {
      if (!drag) return;
      const dx = event.clientX - drag.startX;
      const dy = event.clientY - drag.startY;
      if (Math.abs(dx) + Math.abs(dy) > 3) drag.moved = true;

      const rect = panel.getBoundingClientRect();
      const left = clamp(drag.left + dx, 8, Math.max(8, window.innerWidth - rect.width - 8));
      const top = clamp(drag.top + dy, 8, Math.max(8, window.innerHeight - rect.height - 8));
      panel.style.left = `${left}px`;
      panel.style.top = `${top}px`;
      panel.style.right = "auto";
      panel.style.bottom = "auto";
      event.preventDefault();
    };

    const finishDrag = (event) => {
      if (!drag) return;
      if (drag.moved) panel.dataset.suppressToggle = "1";
      savePanelPosition(panel);
      panel.classList.remove("is-dragging");
      header.releasePointerCapture?.(event.pointerId);
      window.removeEventListener("pointermove", moveDrag);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", cancelDrag);
      drag = null;
    };

    const cancelDrag = () => {
      drag = null;
      panel.classList.remove("is-dragging");
      window.removeEventListener("pointermove", moveDrag);
      window.removeEventListener("pointerup", finishDrag);
      window.removeEventListener("pointercancel", cancelDrag);
    };

    header.addEventListener("pointerdown", (event) => {
      if (event.button !== 0) return;
      const rect = panel.getBoundingClientRect();
      drag = {
        startX: event.clientX,
        startY: event.clientY,
        left: rect.left,
        top: rect.top,
        moved: false,
      };
      panel.classList.add("is-dragging");
      header.setPointerCapture?.(event.pointerId);
      window.addEventListener("pointermove", moveDrag);
      window.addEventListener("pointerup", finishDrag);
      window.addEventListener("pointercancel", cancelDrag);
      event.preventDefault();
    });
  }

  function bindResizeClamp() {
    if (resizeBound) return;
    resizeBound = true;
    window.addEventListener("resize", () => {
      const panel = document.getElementById(PANEL_ID);
      if (!panel) return;
      applyPanelPosition(panel);
      savePanelPosition(panel);
    });
  }

  async function postJson(path, body) {
    const token = getToken();
    if (!token) throw new Error("未找到登录 token，请刷新或重新登录后再查看生产状态");
    const res = await fetch(`${API_BASE}${path}`, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        Authorization: token,
      },
      body: JSON.stringify(body || {}),
    });
    const data = await res.json().catch(() => ({}));
    if (!res.ok || data.code === 400) {
      throw new Error(data.message || data?.data?.reason || `请求失败 ${res.status}`);
    }
    return data.data;
  }

  function ensurePanel() {
    if (!isProductionPage()) {
      const existing = document.getElementById(PANEL_ID);
      if (existing) existing.remove();
      if (timer) {
        clearInterval(timer);
        timer = null;
      }
      return null;
    }
    injectStyle();
    let panel = document.getElementById(PANEL_ID);
    if (panel) return panel;

    panel = document.createElement("div");
    panel.id = PANEL_ID;
    if (localStorage.getItem("tfProductionStatusCollapsed") === "1") panel.classList.add("is-collapsed");
    panel.innerHTML = `
      <div class="tf-head" data-action="toggle">
        <div class="tf-title">生产状态</div>
        <div class="tf-pill" data-role="summary">加载中</div>
      </div>
      <div class="tf-body">
        <div class="tf-row"><span>项目</span><span data-role="project">-</span></div>
        <div class="tf-row"><span>剧集</span><span data-role="script">-</span></div>
        <div class="tf-stage" data-role="stage">正在读取生产状态...</div>
        <div class="tf-row"><span>分镜</span><span data-role="storyboard">-</span></div>
        <div class="tf-row"><span>任务</span><span data-role="tasks">-</span></div>
        <div class="tf-row"><span>金额</span><span data-role="cost">-</span></div>
        <div class="tf-row"><span>刷新</span><span data-role="updated">-</span></div>
        <div class="tf-list" data-role="problems" style="display:none"></div>
        <div class="tf-actions">
          <button data-action="refresh">刷新</button>
          <button class="primary" data-action="repair">补全 prompt</button>
        </div>
      </div>
    `;
    panel.addEventListener("click", (event) => {
      const target = event.target;
      if (!(target instanceof HTMLElement)) return;
      if (panel.dataset.suppressToggle === "1") {
        delete panel.dataset.suppressToggle;
        return;
      }
      const action = target.dataset.action;
      if (action === "toggle") {
        panel.classList.toggle("is-collapsed");
        localStorage.setItem("tfProductionStatusCollapsed", panel.classList.contains("is-collapsed") ? "1" : "0");
      }
      if (action === "refresh") refreshStatus();
      if (action === "repair") repairPrompts();
    });
    document.body.appendChild(panel);
    applyPanelPosition(panel);
    bindPanelDrag(panel);
    bindResizeClamp();
    return panel;
  }

  function setText(role, text, className) {
    const panel = ensurePanel();
    if (!panel) return;
    const node = panel.querySelector(`[data-role="${role}"]`);
    if (!node) return;
    node.textContent = text;
    node.className = className || "";
  }

  function renderError(err) {
    setText("summary", "异常", "tf-error");
    setText("stage", err.message || String(err), "tf-error");
  }

  function renderStatus(data) {
    lastStatus = data;
    const storyboard = data.storyboard || {};
    const tasks = data.tasks || {};
    const missing = storyboard.missingPromptCount || 0;
    const failed = storyboard.failed || 0;
    const running = storyboard.running || 0;
    const summary = missing ? `缺 prompt ${missing}` : failed ? `失败 ${failed}` : running ? `运行 ${running}` : "就绪";
    const summaryClass = missing || failed ? "tf-warn" : "tf-ok";

    setText("summary", summary, summaryClass);
    setText("project", data.project ? `${data.project.name || "-"} #${data.project.id}` : "-");
    setText("script", data.script ? `${data.script.name || "-"} #${data.script.id}` : "-");
    setText("stage", data.stage || "-");
    setText(
      "storyboard",
      `总 ${storyboard.total || 0} / 完成 ${storyboard.completed || 0} / 运行 ${running} / 失败 ${failed} / 缺 prompt ${missing}`,
    );
    setText("tasks", `运行 ${tasks.running || 0} / 完成 ${tasks.completed || 0} / 失败 ${tasks.failed || 0}`);
    setText("cost", data.cost?.available ? String(data.cost.value || "-") : data.cost?.reason || "未记录 usage/cost");
    setText("updated", new Date(data.lastUpdated || Date.now()).toLocaleTimeString());

    const panel = ensurePanel();
    const list = panel?.querySelector('[data-role="problems"]');
    if (list) {
      const problems = storyboard.latestProblems || tasks.latestFailures || [];
      if (problems.length) {
        list.style.display = "";
        list.innerHTML = problems
          .slice(0, 5)
          .map((item) => `#${item.id} ${item.state || item.taskClass || ""}: ${item.reason || "待处理"}`)
          .join("<br>");
      } else {
        list.style.display = "none";
      }
    }

    const repairButton = panel?.querySelector('[data-action="repair"]');
    if (repairButton) repairButton.disabled = !missing;
  }

  async function refreshStatus() {
    if (!ensurePanel()) return;
    try {
      const data = await postJson("/api/production/status", {});
      renderStatus(data);
    } catch (err) {
      renderError(err);
    }
  }

  async function repairPrompts() {
    if (!lastStatus?.project?.id || !lastStatus?.script?.id) {
      await refreshStatus();
    }
    if (!lastStatus?.project?.id || !lastStatus?.script?.id) return;

    setText("stage", "正在补全缺失 prompt...");
    try {
      const result = await postJson("/api/production/storyboard/repairPrompt", {
        projectId: lastStatus.project.id,
        scriptId: lastStatus.script.id,
        storyboardIds: lastStatus.storyboard?.missingPromptIds || null,
      });
      setText("stage", `已补全 ${result.repairedCount || 0} 条 prompt，正在刷新状态...`, "tf-ok");
      await refreshStatus();
    } catch (err) {
      renderError(err);
    }
  }

  function boot() {
    const panel = ensurePanel();
    if (!panel) return;
    refreshStatus();
    if (!timer) timer = setInterval(refreshStatus, REFRESH_MS);
  }

  window.addEventListener("hashchange", boot);
  if (document.readyState === "loading") {
    document.addEventListener("DOMContentLoaded", boot);
  } else {
    boot();
  }
})();
