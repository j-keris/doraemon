let currentTabId = null;
let currentCfg = null;
let currentPage = null;

function $(id) {
  return document.getElementById(id);
}

function render(state) {
  currentTabId = state.tabId;
  currentCfg = state.cfg;
  currentPage = state.pageState;

  const dot = $("status-dot");
  const statusText = $("status-text");
  const errBox = $("err-box");

  if (state.health && state.health.ok) {
    dot.className = "dot ok";
    const model = state.health.model || "已连接";
    statusText.textContent = model;
    statusText.title = `已连接 Doraemon 本地桥接（已缓存 ${state.health.cacheEntries || 0} 条译文）`;
    errBox.style.display = "none";
  } else {
    dot.className = "dot err";
    statusText.textContent = "未连接";
    errBox.textContent = (state.health && state.health.error) || "请先启动 Doraemon 桌面应用";
    errBox.style.display = "block";
  }

  const toggleBtn = $("toggle-btn");
  if (!state.pageState.supported) {
    toggleBtn.disabled = true;
    toggleBtn.textContent = "当前页面不支持翻译";
    toggleBtn.className = "primary-btn";
  } else {
    toggleBtn.disabled = false;
    if (state.pageState.active) {
      toggleBtn.textContent = `恢复原文（已译 ${state.pageState.translatedCount}/${state.pageState.totalCount} 段）`;
      toggleBtn.className = "primary-btn stop";
    } else {
      toggleBtn.textContent = "立即沉浸式翻译当前页";
      toggleBtn.className = "primary-btn";
    }
  }

  const mode = state.cfg.displayMode === "replace" ? "replace" : "bilingual";
  $("mode-bilingual").classList.toggle("active", mode === "bilingual");
  $("mode-replace").classList.toggle("active", mode === "replace");
  $("target-lang").value = state.cfg.targetLang || "auto";

  if (state.pageState.supported && state.pageState.hostname) {
    $("auto-site-row").style.display = "flex";
    $("site-host").textContent = state.pageState.hostname;
    $("auto-site-check").checked = Boolean(
      state.cfg.autoSites && state.cfg.autoSites[state.pageState.hostname],
    );
  } else {
    $("auto-site-row").style.display = "none";
  }

  $("cfg-port").value = state.cfg.port || 39427;
  $("cfg-token").value = state.cfg.token || "";
}

function loadState() {
  chrome.runtime.sendMessage({ type: "POPUP_GET_STATE" }, (res) => {
    if (chrome.runtime.lastError || !res) return;
    render(res);
  });
}

$("toggle-btn").addEventListener("click", () => {
  $("toggle-btn").disabled = true;
  chrome.runtime.sendMessage({ type: "POPUP_TOGGLE_TAB", tabId: currentTabId }, (res) => {
    if (res && !res.ok && res.error) {
      $("err-box").textContent = res.error;
      $("err-box").style.display = "block";
    }
    loadState();
  });
});

$("mode-bilingual").addEventListener("click", () => {
  chrome.runtime.sendMessage(
    { type: "POPUP_UPDATE_CONFIG", tabId: currentTabId, displayMode: "bilingual" },
    () => loadState(),
  );
});

$("mode-replace").addEventListener("click", () => {
  chrome.runtime.sendMessage(
    { type: "POPUP_UPDATE_CONFIG", tabId: currentTabId, displayMode: "replace" },
    () => loadState(),
  );
});

$("target-lang").addEventListener("change", () => {
  chrome.runtime.sendMessage(
    { type: "POPUP_UPDATE_CONFIG", tabId: currentTabId, targetLang: $("target-lang").value },
    () => loadState(),
  );
});

$("auto-site-check").addEventListener("change", () => {
  if (!currentCfg || !currentPage || !currentPage.hostname) return;
  const nextSites = { ...(currentCfg.autoSites || {}) };
  if ($("auto-site-check").checked) {
    nextSites[currentPage.hostname] = true;
  } else {
    delete nextSites[currentPage.hostname];
  }
  chrome.runtime.sendMessage(
    { type: "POPUP_UPDATE_CONFIG", tabId: currentTabId, autoSites: nextSites },
    () => loadState(),
  );
});

$("save-conn").addEventListener("click", () => {
  chrome.runtime.sendMessage(
    {
      type: "POPUP_UPDATE_CONFIG",
      port: Number($("cfg-port").value) || 39427,
      token: $("cfg-token").value.trim(),
    },
    () => loadState(),
  );
});

loadState();
