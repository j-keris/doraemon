const DEFAULT_PORT = 39427;
const KEEPALIVE_ALARM = "doraemon-bridge-keepalive";
const MENU_TRANSLATE_ZH = "doraemon-translate-zh-cn";
const CONFIG_KEYS = ["port", "token", "targetLang", "displayMode", "autoSites"];
const HEALTH_TIMEOUT_MS = 4000;
const STREAM_IDLE_TIMEOUT_MS = 45000;
const SSE_BACKOFF_STEPS_MS = [5000, 15000, 30000, 60000, 120000];
const SSE_ALARM_MIN_INTERVAL_MS = 60000;

let bundledConfigCache = null;
let bundledConfigPromise = null;
let storedConfigCache = null;
let storedConfigPromise = null;
let storedConfigVersion = 0;

let sseController = null;
let sseConnected = false;
let sseGeneration = 0;
let reconnectTimer = null;
let reconnectStepIndex = 0;
let lastSseAttemptAt = 0;
let lastHealth = null;
const tabActiveState = new Map(); // tabId -> { active, targetLang, displayMode }

function detectBrowserName() {
  const ua = (navigator.userAgent || "").toLowerCase();
  if (ua.includes("edg/")) return "Edge";
  if (ua.includes("brave")) return "Brave";
  if (ua.includes("vivaldi")) return "Vivaldi";
  if (ua.includes("opr/")) return "Opera";
  return "Chrome";
}

async function readBundledBridgeConfig() {
  if (bundledConfigCache !== null) return bundledConfigCache;
  if (!bundledConfigPromise) {
    bundledConfigPromise = (async () => {
      try {
        const url = chrome.runtime.getURL("bridge-config.json");
        const res = await fetch(url);
        if (!res.ok) return {};
        const data = await res.json();
        return data && typeof data === "object" ? data : {};
      } catch {
        return {};
      }
    })().then((cfg) => {
      bundledConfigCache = cfg;
      bundledConfigPromise = null;
      return cfg;
    });
  }
  return bundledConfigPromise;
}

async function readStoredConfig() {
  if (storedConfigCache !== null) return storedConfigCache;
  if (!storedConfigPromise) {
    const versionAtStart = storedConfigVersion;
    storedConfigPromise = chrome.storage.local
      .get(CONFIG_KEYS)
      .then((data) => {
        const snapshot = data && typeof data === "object" ? { ...data } : {};
        if (storedConfigVersion === versionAtStart) {
          storedConfigCache = snapshot;
        }
        storedConfigPromise = null;
        return storedConfigCache !== null ? storedConfigCache : snapshot;
      })
      .catch(() => {
        storedConfigPromise = null;
        return {};
      });
  }
  return storedConfigPromise;
}

if (chrome.storage && chrome.storage.onChanged) {
  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== "local") return;
    let relevant = false;
    for (const key of CONFIG_KEYS) {
      if (Object.prototype.hasOwnProperty.call(changes, key)) {
        relevant = true;
        break;
      }
    }
    if (!relevant) return;
    storedConfigVersion += 1;
    if (storedConfigCache !== null) {
      for (const key of CONFIG_KEYS) {
        if (!Object.prototype.hasOwnProperty.call(changes, key)) continue;
        const { newValue } = changes[key];
        if (newValue === undefined) {
          delete storedConfigCache[key];
        } else {
          storedConfigCache[key] = newValue;
        }
      }
    } else {
      storedConfigPromise = null;
    }
  });
}

async function getConfig() {
  const [bundled, stored] = await Promise.all([
    readBundledBridgeConfig(),
    readStoredConfig(),
  ]);

  const port = Number(stored.port || bundled.port || DEFAULT_PORT) || DEFAULT_PORT;
  const token = String(stored.token || bundled.token || "").trim();
  const targetLang = stored.targetLang || "auto";
  const displayMode = stored.displayMode === "replace" ? "replace" : "bilingual";
  const autoSites = stored.autoSites && typeof stored.autoSites === "object" ? stored.autoSites : {};
  return { port, token, targetLang, displayMode, autoSites };
}

function bridgeBaseUrl(port) {
  return `http://127.0.0.1:${port}`;
}

async function checkBridgeHealth() {
  const cfg = await getConfig();
  if (!cfg.token) {
    lastHealth = { ok: false, error: "缺少本地连接 Token，请从 Doraemon 重新导出扩展目录" };
    return lastHealth;
  }
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), HEALTH_TIMEOUT_MS);
  try {
    const res = await fetch(`${bridgeBaseUrl(cfg.port)}/api/health`, {
      signal: ctrl.signal,
      headers: { "X-Doraemon-Token": cfg.token },
    });
    if (!res.ok) {
      const txt = await res.text().catch(() => "");
      lastHealth = {
        ok: false,
        error: res.status === 401 || res.status === 403 ? "Token 验证失败，请重新导出扩展或在高级设置更新 Token" : (txt || `HTTP ${res.status}`),
      };
      return lastHealth;
    }
    const json = await res.json();
    lastHealth = { ...json, ok: true };
    return lastHealth;
  } catch (err) {
    lastHealth = {
      ok: false,
      error:
        err && err.name === "AbortError"
          ? "连接 Doraemon 桌面应用超时"
          : "未检测到运行中的 Doraemon 桌面应用",
    };
    return lastHealth;
  } finally {
    clearTimeout(timer);
  }
}

function cancelReconnectTimer() {
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
}

function scheduleReconnect(gen) {
  if (gen !== sseGeneration) return;
  if (reconnectTimer || sseController) return;
  const wait = SSE_BACKOFF_STEPS_MS[Math.min(reconnectStepIndex, SSE_BACKOFF_STEPS_MS.length - 1)];
  if (reconnectStepIndex < SSE_BACKOFF_STEPS_MS.length - 1) {
    reconnectStepIndex += 1;
  }
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    if (gen !== sseGeneration) return;
    void connectBridgeEvents();
  }, wait);
}

async function connectBridgeEvents() {
  if (sseController) return;
  cancelReconnectTimer();
  const gen = ++sseGeneration;
  const cfg = await getConfig();
  if (gen !== sseGeneration || sseController) return;
  if (!cfg.token) return;

  lastSseAttemptAt = Date.now();
  const ctrl = new AbortController();
  sseController = ctrl;
  const url = `${bridgeBaseUrl(cfg.port)}/api/events?token=${encodeURIComponent(cfg.token)}&browser=${encodeURIComponent(detectBrowserName())}`;

  try {
    const res = await fetch(url, {
      signal: ctrl.signal,
      headers: { Accept: "text/event-stream" },
      cache: "no-store",
    });
    if (!res.ok || !res.body) {
      throw new Error(`HTTP ${res.status}`);
    }
    if (gen !== sseGeneration) {
      ctrl.abort();
      return;
    }

    sseConnected = true;
    reconnectStepIndex = 0;
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buf = "";
    let eventName = "message";

    while (true) {
      const { value, done } = await reader.read();
      if (done || gen !== sseGeneration) break;
      buf += decoder.decode(value, { stream: true });
      let nl = buf.indexOf("\n");
      while (nl >= 0) {
        const rawLine = buf.slice(0, nl).replace(/\r$/, "");
        buf = buf.slice(nl + 1);
        if (rawLine === "") {
          eventName = "message";
        } else if (rawLine.startsWith("event:")) {
          eventName = rawLine.slice(6).trim();
        } else if (rawLine.startsWith("data:")) {
          const payloadStr = rawLine.slice(5).trim();
          if (eventName === "command" && payloadStr) {
            try {
              const cmd = JSON.parse(payloadStr);
              if (cmd && cmd.action === "toggle-translate") {
                void triggerToggleOnActiveTab();
              }
            } catch {
              // ignore malformed event payload
            }
          }
        }
        nl = buf.indexOf("\n");
      }
    }
  } catch {
    // Disconnected or Doraemon closed; reconnect on backoff
  } finally {
    if (sseController === ctrl) {
      sseController = null;
    }
    if (gen === sseGeneration) {
      sseConnected = false;
      scheduleReconnect(gen);
    }
  }
}

async function injectContentScripts(tabId) {
  try {
    await chrome.scripting.insertCSS({ target: { tabId, allFrames: true }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId, allFrames: true }, files: ["content.js"] });
  } catch {
    await chrome.scripting.insertCSS({ target: { tabId }, files: ["content.css"] });
    await chrome.scripting.executeScript({ target: { tabId }, files: ["content.js"] });
  }
}

async function getTopFramePageState(tabId) {
  return await chrome.tabs.sendMessage(tabId, { type: "DORAEMON_GET_PAGE_STATE" }, { frameId: 0 });
}

async function triggerToggleOnActiveTab(explicitTabId, forcedTargetLang) {
  let tabId = explicitTabId;
  if (!tabId) {
    const tabs = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
    const tab = tabs.find((t) => t.id && /^https?:\/\//i.test(t.url || ""));
    if (!tab || !tab.id) {
      return { ok: false, error: "当前标签页不是可翻译网页（仅支持 http/https 页面）" };
    }
    tabId = tab.id;
  }
  const cfg = await getConfig();
  const targetLang = forcedTargetLang || cfg.targetLang;
  try {
    let topState = null;
    try {
      topState = await getTopFramePageState(tabId);
    } catch {
      // Tab was probably already open before extension install — inject cleanly across frames.
      await injectContentScripts(tabId);
      topState = { active: false };
    }

    const alreadySameTarget =
      Boolean(topState && topState.active) &&
      (!forcedTargetLang ||
        topState.targetLang === forcedTargetLang ||
        topState.effectiveTarget === forcedTargetLang);
    const nextActive = !alreadySameTarget;
    if (nextActive) {
      tabActiveState.set(tabId, {
        active: true,
        targetLang,
        displayMode: cfg.displayMode,
      });
    } else {
      tabActiveState.delete(tabId);
    }

    // Broadcast to top frame AND every iframe in this tab
    await chrome.tabs.sendMessage(tabId, {
      type: "DORAEMON_SET_ACTIVE",
      active: nextActive,
      targetLang,
      displayMode: cfg.displayMode,
    });

    let latest = { active: nextActive, translatedCount: 0, totalCount: 0 };
    try {
      const topReply = await getTopFramePageState(tabId);
      if (topReply && typeof topReply === "object") latest = topReply;
    } catch {}
    return { ok: true, ...latest };
  } catch (err) {
    return { ok: false, error: `无法注入当前标签页：${String(err)}` };
  }
}

// Stream batch translations directly from local Doraemon bridge to content.js over a Port.
chrome.runtime.onConnect.addListener((port) => {
  if (port.name !== "doraemon-translate-stream") return;
  const controllers = new Map();
  let portDisconnected = false;
  let abortGen = 0;

  port.onDisconnect.addListener(() => {
    portDisconnected = true;
    abortGen += 1;
    for (const ctrl of controllers.values()) {
      ctrl.abort();
    }
    controllers.clear();
  });

  port.onMessage.addListener((msg) => {
    if (!msg || typeof msg !== "object") return;
    if (msg.type === "ABORT_ALL") {
      abortGen += 1;
      for (const ctrl of controllers.values()) ctrl.abort();
      controllers.clear();
      return;
    }
    if (msg.type !== "TRANSLATE_BATCH") return;

    const { requestId, targetLang, pageTitle, items } = msg;
    const batchGen = abortGen;
    void (async () => {
      const cfg = await getConfig();
      if (portDisconnected || batchGen !== abortGen) return;
      if (!cfg.token) {
        try {
          port.postMessage({
            type: "ERROR",
            requestId,
            error: "未配置 Doraemon 连接 Token，请从 Doraemon 桌面端重新导出扩展目录",
          });
        } catch {}
        return;
      }

      const ctrl = new AbortController();
      controllers.set(requestId, ctrl);
      let idleTimer = null;
      let timedOut = false;
      let receivedDone = false;
      let sentTerminalEvent = false;
      let reader = null;

      const clearIdleTimer = () => {
        if (idleTimer) {
          clearTimeout(idleTimer);
          idleTimer = null;
        }
      };

      const resetIdleTimer = () => {
        clearIdleTimer();
        idleTimer = setTimeout(() => {
          timedOut = true;
          ctrl.abort();
        }, STREAM_IDLE_TIMEOUT_MS);
      };

      const safePost = (payload) => {
        if (portDisconnected) return false;
        try {
          port.postMessage(payload);
          return true;
        } catch {
          portDisconnected = true;
          ctrl.abort();
          return false;
        }
      };

      const handleSseLine = (line) => {
        if (!line.startsWith("data:")) return;
        const raw = line.slice(5).trim();
        if (!raw) return;
        let ev;
        try {
          ev = JSON.parse(raw);
        } catch {
          // ignore malformed JSON chunk
          return;
        }
        if (ev.error) {
          sentTerminalEvent = true;
          safePost({ type: "ERROR", requestId, error: ev.error });
        } else if (ev.done) {
          receivedDone = true;
          sentTerminalEvent = true;
          safePost({
            type: "DONE",
            requestId,
            effectiveTarget: ev.effectiveTarget,
            cachedCount: ev.cachedCount || 0,
            translatedCount: ev.translatedCount || 0,
          });
        } else if (typeof ev.id === "number" && typeof ev.t === "string") {
          safePost({
            type: "ITEM",
            requestId,
            id: ev.id,
            t: ev.t,
            cached: Boolean(ev.cached),
          });
        }
      };

      try {
        resetIdleTimer();
        const res = await fetch(`${bridgeBaseUrl(cfg.port)}/api/translate-batch`, {
          method: "POST",
          signal: ctrl.signal,
          headers: {
            "Content-Type": "application/json",
            "X-Doraemon-Token": cfg.token,
            Accept: "text/event-stream",
          },
          body: JSON.stringify({
            targetLang: targetLang || cfg.targetLang || "auto",
            pageTitle: pageTitle || "",
            items: Array.isArray(items) ? items : [],
          }),
        });

        if (!res.ok || !res.body) {
          const text = await res.text().catch(() => "");
          throw new Error(text || `本地桥接请求失败 (HTTP ${res.status})`);
        }

        reader = res.body.getReader();
        const decoder = new TextDecoder();
        let buf = "";

        while (true) {
          resetIdleTimer();
          const { value, done } = await reader.read();
          if (done) break;
          buf += decoder.decode(value, { stream: true });
          let nl = buf.indexOf("\n");
          while (nl >= 0) {
            const line = buf.slice(0, nl).replace(/\r$/, "").trim();
            buf = buf.slice(nl + 1);
            handleSseLine(line);
            nl = buf.indexOf("\n");
          }
        }

        buf += decoder.decode();
        if (buf.trim()) {
          handleSseLine(buf.replace(/\r$/, "").trim());
          buf = "";
        }

        if (!receivedDone && !sentTerminalEvent && !portDisconnected && !ctrl.signal.aborted) {
          sentTerminalEvent = true;
          try {
            port.postMessage({
              type: "ERROR",
              requestId,
              error: "翻译连接意外中断，请重试",
            });
          } catch {}
        }
      } catch (err) {
        if (reader) {
          try {
            void reader.cancel().catch(() => {});
          } catch {}
        }
        if (!sentTerminalEvent && !portDisconnected && (timedOut || !ctrl.signal.aborted)) {
          sentTerminalEvent = true;
          const msgText = timedOut
            ? "翻译响应超时，请稍后重试"
            : err && err.name === "TypeError"
              ? "无法连接 Doraemon 桌面应用，请确认 Doraemon 正在运行"
              : String(err && err.message ? err.message : err);
          try {
            port.postMessage({ type: "ERROR", requestId, error: msgText });
          } catch {}
        }
      } finally {
        clearIdleTimer();
        controllers.delete(requestId);
      }
    })();
  });
});

chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || typeof msg !== "object") return false;

  if (msg.type === "POPUP_GET_STATE") {
    void (async () => {
      const cfg = await getConfig();
      const health = await checkBridgeHealth();
      if (health.ok && !sseConnected && !sseController) {
        reconnectStepIndex = 0;
        void connectBridgeEvents();
      }
      const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
      const activeTab = tabs[0];
      let pageState = { active: false, translatedCount: 0, totalCount: 0, supported: false, hostname: "" };
      if (activeTab && activeTab.id && /^https?:\/\//i.test(activeTab.url || "")) {
        const hostname = new URL(activeTab.url).hostname;
        pageState.supported = true;
        pageState.hostname = hostname;
        try {
          const status = await getTopFramePageState(activeTab.id);
          if (status && typeof status === "object") {
            pageState = { ...pageState, ...status, supported: true, hostname };
          }
        } catch {
          // Content script not injected yet on pre-existing tab
        }
      }
      sendResponse({ cfg, health, sseConnected, pageState, tabId: activeTab?.id || null });
    })();
    return true;
  }

  if (msg.type === "POPUP_TOGGLE_TAB") {
    void triggerToggleOnActiveTab(msg.tabId).then(sendResponse);
    return true;
  }

  if (msg.type === "POPUP_UPDATE_CONFIG") {
    void (async () => {
      const next = {};
      if (msg.port !== undefined) next.port = Number(msg.port) || DEFAULT_PORT;
      if (msg.token !== undefined) next.token = String(msg.token).trim();
      if (msg.targetLang !== undefined) next.targetLang = msg.targetLang;
      if (msg.displayMode !== undefined) next.displayMode = msg.displayMode;
      if (msg.autoSites !== undefined) next.autoSites = msg.autoSites;
      await chrome.storage.local.set(next);
      storedConfigVersion += 1;
      if (storedConfigCache !== null) {
        Object.assign(storedConfigCache, next);
      } else {
        storedConfigPromise = null;
      }

      if (msg.port !== undefined || msg.token !== undefined) {
        sseGeneration += 1;
        cancelReconnectTimer();
        if (sseController) {
          const prevCtrl = sseController;
          sseController = null;
          sseConnected = false;
          prevCtrl.abort();
        }
        reconnectStepIndex = 0;
        void connectBridgeEvents();
      }

      if (msg.tabId && (msg.targetLang !== undefined || msg.displayMode !== undefined)) {
        const prev = tabActiveState.get(msg.tabId);
        if (prev && prev.active) {
          tabActiveState.set(msg.tabId, {
            ...prev,
            targetLang: msg.targetLang !== undefined ? msg.targetLang : prev.targetLang,
            displayMode: msg.displayMode !== undefined ? msg.displayMode : prev.displayMode,
          });
        }
        try {
          await chrome.tabs.sendMessage(msg.tabId, {
            type: "DORAEMON_UPDATE_OPTIONS",
            targetLang: msg.targetLang,
            displayMode: msg.displayMode,
          });
        } catch {
          // ignore if page isn't active
        }
      }
      const health = await checkBridgeHealth();
      sendResponse({ ok: true, health });
    })();
    return true;
  }

  if (msg.type === "CONTENT_GET_PREFS") {
    void getConfig().then((cfg) => sendResponse(cfg));
    return true;
  }

  if (msg.type === "CONTENT_GET_TAB_ACTIVE") {
    const tabId = sender?.tab?.id;
    const stateForTab = tabId ? tabActiveState.get(tabId) : null;
    sendResponse(stateForTab || { active: false });
    return false;
  }

  if (msg.type === "CONTENT_SYNC_TAB_STATE") {
    const tabId = sender?.tab?.id;
    if (tabId) {
      if (msg.active) {
        tabActiveState.set(tabId, {
          active: true,
          targetLang: msg.targetLang || "auto",
          displayMode: msg.displayMode === "replace" ? "replace" : "bilingual",
        });
      } else {
        tabActiveState.delete(tabId);
      }
      chrome.tabs
        .sendMessage(tabId, {
          type: "DORAEMON_SUBFRAME_SYNC",
          active: Boolean(msg.active),
          targetLang: msg.targetLang,
          displayMode: msg.displayMode,
        })
        .catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }

  return false;
});

chrome.tabs.onRemoved.addListener((tabId) => {
  tabActiveState.delete(tabId);
});

chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  if (changeInfo.status === "loading" && changeInfo.url) {
    tabActiveState.delete(tabId);
  }
});

chrome.commands.onCommand.addListener((command) => {
  if (command === "toggle-translate") {
    void triggerToggleOnActiveTab();
  }
});

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== KEEPALIVE_ALARM) return;
  if (sseConnected || sseController || reconnectTimer) return;
  if (Date.now() - lastSseAttemptAt < SSE_ALARM_MIN_INTERVAL_MS) return;
  void connectBridgeEvents();
});

function setupContextMenus() {
  if (!chrome.contextMenus) return;
  chrome.contextMenus.removeAll(() => {
    void chrome.runtime.lastError;
    chrome.contextMenus.create(
      {
        id: MENU_TRANSLATE_ZH,
        title: "翻译为中文",
        contexts: ["page", "frame", "selection", "link", "image"],
        documentUrlPatterns: ["http://*/*", "https://*/*"],
      },
      () => {
        void chrome.runtime.lastError;
      },
    );
  });
}

if (chrome.contextMenus) {
  chrome.contextMenus.onClicked.addListener((info, tab) => {
    if (info.menuItemId !== MENU_TRANSLATE_ZH) return;
    if (!tab || !tab.id || !/^https?:\/\//i.test(tab.url || "")) return;
    void triggerToggleOnActiveTab(tab.id, "zh-CN");
  });
}

function ensureKeepaliveAlarm(forceReset = false) {
  if (!chrome.alarms) return;
  if (forceReset) {
    chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 2 });
    return;
  }
  chrome.alarms.get(KEEPALIVE_ALARM, (existing) => {
    void chrome.runtime.lastError;
    if (!existing) {
      chrome.alarms.create(KEEPALIVE_ALARM, { periodInMinutes: 2 });
    }
  });
}

function boot(forceResetAlarm = false) {
  ensureKeepaliveAlarm(forceResetAlarm);
  void connectBridgeEvents();
}

chrome.runtime.onInstalled.addListener(() => {
  setupContextMenus();
  boot(true);
});
chrome.runtime.onStartup.addListener(() => {
  setupContextMenus();
  boot(true);
});
boot(false);
