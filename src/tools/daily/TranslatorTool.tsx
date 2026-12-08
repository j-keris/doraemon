import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ArrowRight,
  ClipboardPaste,
  Download,
  Eraser,
  Eye,
  EyeOff,
  FolderOpen,
  Globe,
  History,
  KeyRound,
  Languages,
  Loader2,
  RefreshCw,
  Settings2,
  ShieldCheck,
  Sparkles,
  StickyNote,
  Trash2,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  CopyButton,
  EmptyState,
  SideDrawer,
  ToolShell,
  formatRelativeTime,
} from "@/components/ui";
import { isLocalEndpointUrl } from "@/lib/aiPresets";
import { api, isTauri, pickFiles, revealInFileManager } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type {
  AiKeyStatus,
  TranslateBridgeStatus,
  TranslateResult,
  TranslationHistoryItem,
  TranslatorApiKeyStatus,
  TranslatorConfig,
} from "@/types/tools";

const LANGUAGES = [
  { code: "auto", label: "自动检测" },
  { code: "zh-CN", label: "简体中文" },
  { code: "zh-TW", label: "繁體中文" },
  { code: "en", label: "English" },
  { code: "ja", label: "日本語" },
  { code: "ko", label: "한국어" },
  { code: "fr", label: "Français" },
  { code: "de", label: "Deutsch" },
  { code: "es", label: "Español" },
  { code: "ru", label: "Русский" },
] as const;

const TARGET_LANGUAGES = LANGUAGES.filter((l) => l.code !== "auto");

const PROVIDERS = [
  {
    id: "ai",
    name: "全局 AI 模型",
    hint: "直接复用「偏好设置 → AI 模型」的接口、模型与密钥",
    defaultUrl: "",
    defaultModel: "",
  },
  {
    id: "mymemory",
    name: "MyMemory",
    hint: "默认免费、零配置（适合日常短句翻译）",
    defaultUrl: "https://api.mymemory.translated.net/get",
    defaultModel: "",
  },
  {
    id: "openai",
    name: "OpenAI 兼容（独立）",
    hint: "单独配置 OpenAI / DeepSeek 等翻译接口与密钥",
    defaultUrl: "https://api.openai.com/v1/chat/completions",
    defaultModel: "gpt-4o-mini",
  },
  {
    id: "ollama",
    name: "Ollama 本地",
    hint: "本地 Ollama OpenAI 兼容端点（默认无需 API Key）",
    defaultUrl: "http://127.0.0.1:11434/v1/chat/completions",
    defaultModel: "qwen2.5:7b",
  },
  {
    id: "deepl",
    name: "DeepL",
    hint: "DeepL API Free (api-free.deepl.com) 或 Pro 端点",
    defaultUrl: "https://api-free.deepl.com/v2/translate",
    defaultModel: "",
  },
  {
    id: "libretranslate",
    name: "LibreTranslate",
    hint: "自建或公共 LibreTranslate 服务端点",
    defaultUrl: "https://libretranslate.com/translate",
    defaultModel: "",
  },
] as const;

const LOCAL_HISTORY_KEY = "doraemon.translation_history.v1";

function langLabel(code: string): string {
  return LANGUAGES.find((l) => l.code.toLowerCase() === code.toLowerCase())?.label ?? code;
}

function loadLocalHistory(): TranslationHistoryItem[] {
  try {
    const raw = localStorage.getItem(LOCAL_HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as TranslationHistoryItem[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function saveLocalHistory(items: TranslationHistoryItem[]): void {
  try {
    localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(items.slice(0, 50)));
  } catch {
    // ignore storage quota errors
  }
}

function toMyMemoryLang(code: string): string {
  if (code === "auto") return "autodetect";
  return code;
}

const BROWSER_PREVIEW_TIMEOUT_MS = 15_000;

// shortcut: browser preview only invokes MyMemory GET directly; authenticated providers run through Tauri backend to avoid CORS.
async function translateInBrowserPreview(
  text: string,
  sourceLang: string,
  targetLang: string,
  config: TranslatorConfig,
  externalSignal?: AbortSignal,
): Promise<TranslateResult> {
  if (config.provider !== "mymemory") {
    throw new Error(
      `浏览器预览模式仅支持 MyMemory 免费接口；"${config.provider}" 请在桌面端（pnpm tauri dev）中调用以避免 CORS 限制。`,
    );
  }
  const src = sourceLang === "auto" ? "en" : toMyMemoryLang(sourceLang);
  let effectiveSrc =
    sourceLang === "auto" && /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : src;
  const effectiveDst = toMyMemoryLang(targetLang);
  if (sourceLang === "auto" && effectiveSrc.toLowerCase() === effectiveDst.toLowerCase()) {
    effectiveSrc = effectiveDst.toLowerCase().startsWith("zh") ? "en" : "zh-CN";
  }
  const started = performance.now();
  const url = new URL("https://api.mymemory.translated.net/get");
  url.searchParams.set("q", text);
  url.searchParams.set("langpair", `${effectiveSrc}|${effectiveDst}`);

  const controller = new AbortController();
  let timedOut = false;
  const timeoutId = window.setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, BROWSER_PREVIEW_TIMEOUT_MS);
  const onExternalAbort = () => controller.abort();
  if (externalSignal) {
    if (externalSignal.aborted) {
      window.clearTimeout(timeoutId);
      controller.abort();
    } else {
      externalSignal.addEventListener("abort", onExternalAbort, { once: true });
    }
  }

  let res: Response;
  try {
    res = await fetch(url.toString(), { signal: controller.signal });
  } catch (err) {
    if (timedOut) {
      throw new Error("MyMemory 翻译请求超时（15 秒），请稍后重试");
    }
    throw err;
  } finally {
    window.clearTimeout(timeoutId);
    externalSignal?.removeEventListener("abort", onExternalAbort);
  }

  if (!res.ok) {
    throw new Error(`MyMemory 请求失败 (HTTP ${res.status})`);
  }
  const data = (await res.json()) as {
    responseStatus?: number;
    responseDetails?: string;
    responseData?: { translatedText?: string; match?: number };
  };
  if (data.responseStatus && data.responseStatus !== 200) {
    throw new Error(data.responseDetails || `MyMemory 返回错误码 ${data.responseStatus}`);
  }
  const translatedText = data.responseData?.translatedText?.trim();
  if (!translatedText) {
    throw new Error("未返回有效译文");
  }
  return {
    translatedText,
    detectedLang: sourceLang === "auto" ? effectiveSrc : undefined,
    provider: "mymemory",
    durationMs: Math.round(performance.now() - started),
  };
}

export default function TranslatorTool() {
  const translatorSettings = useAppStore((s) => s.settings.translator);
  const aiBaseUrl = useAppStore((s) => s.settings.ai.baseUrl);
  const aiModel = useAppStore((s) => s.settings.ai.model);
  const screenTranslateShortcut = useAppStore((s) => s.settings.shortcuts.screen_translate);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const toast = useAppStore((s) => s.toast);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const sendHandoff = useAppStore((s) => s.sendHandoff);

  const [sourceLang, setSourceLang] = useState("auto");
  const [targetLang, setTargetLang] = useState("zh-CN");
  const [sourceText, setSourceText] = useState("");
  const [result, setResult] = useState<TranslateResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const translateSeqRef = useRef(0);
  const previewAbortRef = useRef<AbortController | null>(null);

  useEffect(() => {
    return () => {
      previewAbortRef.current?.abort();
      previewAbortRef.current = null;
    };
  }, []);

  const [configOpen, setConfigOpen] = useState(false);
  const [extensionOpen, setExtensionOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<TranslationHistoryItem[]>([]);
  const [bridgeStatus, setBridgeStatus] = useState<TranslateBridgeStatus | null>(null);
  const [exportingExt, setExportingExt] = useState(false);

  const refreshBridgeStatus = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const st = await api.getTranslateBridgeStatus();
      setBridgeStatus(st);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshBridgeStatus();
  }, [refreshBridgeStatus]);

  const handleExportChromeExtension = async () => {
    if (!isTauri()) return;
    const picked = await pickFiles({
      directory: true,
      title: "选择保存 Doraemon 浏览器扩展的目录",
      defaultPath: bridgeStatus?.defaultDownloadDir || undefined,
    });
    if (!picked || picked.length === 0) return;
    setExportingExt(true);
    try {
      const dir = await api.exportChromeExtension({
        targetDir: picked[0],
        reveal: true,
      });
      await refreshBridgeStatus();
      toast(`已下载扩展到：${dir}`, "success");
    } catch (e) {
      toast(`导出扩展失败: ${String(e)}`, "error");
    } finally {
      setExportingExt(false);
    }
  };

  const handleOpenExportedExtensionDir = async () => {
    if (!isTauri() || !bridgeStatus?.extensionDir) return;
    try {
      await revealInFileManager(bridgeStatus.extensionDir);
    } catch (e) {
      toast(`打开目录失败: ${String(e)}`, "error");
    }
  };

  const handleClearTranslateCache = async () => {
    if (!isTauri()) return;
    try {
      await api.clearTranslationCache();
      await refreshBridgeStatus();
      toast("已清空本地整页翻译缓存", "success");
    } catch (e) {
      toast(`清空缓存失败: ${String(e)}`, "error");
    }
  };

  const [draftConfig, setDraftConfig] = useState<TranslatorConfig>(() => ({
    ...translatorSettings,
    apiKey: "",
  }));
  const [configDirty, setConfigDirty] = useState(false);
  const configDirtyRef = useRef(false);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [savingConfig, setSavingConfig] = useState(false);
  const [aiKeyStatus, setAiKeyStatus] = useState<AiKeyStatus>({
    hasKey: false,
    masked: "",
    storage: "local",
  });
  const [keyStatus, setKeyStatus] = useState<TranslatorApiKeyStatus>(() => ({
    provider: translatorSettings.provider || "mymemory",
    hasKey: false,
    masked: "",
    storage: "local",
    configuredProviders: [],
  }));

  useEffect(() => {
    configDirtyRef.current = configDirty;
  }, [configDirty]);

  // Sync from persisted store ONLY when actual translator values change and user has no unsaved drawer edits.
  // Prevents background `doraemon://settings-changed` events (e.g. iBar 5s auto-collapse) from wiping drafts.
  useEffect(() => {
    if (configDirtyRef.current) return;
    setDraftConfig({
      provider: translatorSettings.provider,
      apiUrl: translatorSettings.apiUrl,
      apiKey: "",
      model: translatorSettings.model,
    });
  }, [
    translatorSettings.provider,
    translatorSettings.apiUrl,
    translatorSettings.model,
  ]);

  const refreshAiKeyStatus = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const st = await api.getAiKeyStatus();
      setAiKeyStatus(st);
    } catch {
      // ignore
    }
  }, []);

  useEffect(() => {
    void refreshAiKeyStatus();
  }, [refreshAiKeyStatus, aiBaseUrl, aiModel]);

  useEffect(() => {
    if (configOpen) {
      void refreshAiKeyStatus();
    }
  }, [configOpen, refreshAiKeyStatus]);

  const refreshKeyStatus = useCallback(async (provider: string) => {
    const normalized = provider || "mymemory";
    if (!isTauri()) {
      setKeyStatus({
        provider: normalized,
        hasKey: false,
        masked: "",
        storage: "local",
        configuredProviders: [],
      });
      return;
    }
    try {
      const status = await api.getTranslatorApiKeyStatus(normalized);
      setKeyStatus(status);
    } catch {
      setKeyStatus((prev) => ({
        provider: normalized,
        hasKey: false,
        masked: "",
        storage: prev.storage,
        configuredProviders: prev.configuredProviders,
      }));
    }
  }, []);

  useEffect(() => {
    let cancelled = false;
    const provider = draftConfig.provider || "mymemory";
    if (!isTauri()) {
      setKeyStatus({
        provider,
        hasKey: false,
        masked: "",
        storage: "local",
        configuredProviders: [],
      });
      return;
    }
    void api
      .getTranslatorApiKeyStatus(provider)
      .then((status) => {
        if (!cancelled) setKeyStatus(status);
      })
      .catch(() => {
        if (!cancelled) {
          setKeyStatus((prev) => ({
            provider,
            hasKey: false,
            masked: "",
            storage: prev.storage,
            configuredProviders: prev.configuredProviders,
          }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [draftConfig.provider]);

  const loadHistory = useCallback(async () => {
    try {
      if (isTauri()) {
        setHistory(await api.listTranslationHistory(50));
      } else {
        setHistory(loadLocalHistory());
      }
    } catch {
      // ignore initial history load error
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const runTranslate = useCallback(
    async (textOverride?: string, srcOverride?: string, tgtOverride?: string) => {
      const text = (textOverride ?? sourceText).trim();
      const src = srcOverride ?? sourceLang;
      const tgt = tgtOverride ?? targetLang;
      if (!text) {
        toast("请输入需要翻译的文本", "info");
        return;
      }

      const seq = ++translateSeqRef.current;
      previewAbortRef.current?.abort();
      const abortCtrl = isTauri() ? null : new AbortController();
      previewAbortRef.current = abortCtrl;
      setLoading(true);
      setError(null);
      try {
        const requestConfig: TranslatorConfig = {
          ...draftConfig,
          // Never pass a key for MyMemory / global AI or reuse a previous provider's key.
          apiKey:
            draftConfig.provider === "mymemory" || draftConfig.provider === "ai"
              ? ""
              : apiKeyDraft.trim(),
        };
        const res = isTauri()
          ? await api.translateText({
              text,
              sourceLang: src,
              targetLang: tgt,
              config: requestConfig,
            })
          : await translateInBrowserPreview(text, src, tgt, requestConfig, abortCtrl?.signal);

        if (seq !== translateSeqRef.current) return;
        setResult(res);
        if (isTauri()) {
          void loadHistory();
        } else {
          const entry: TranslationHistoryItem = {
            id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            sourceLang: res.detectedLang || src,
            targetLang: tgt,
            sourceText: text,
            translatedText: res.translatedText,
            provider: res.provider,
            createdAt: Date.now(),
          };
          setHistory((prev) => {
            const next = [entry, ...prev].slice(0, 50);
            saveLocalHistory(next);
            return next;
          });
        }
      } catch (e) {
        if (seq !== translateSeqRef.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === translateSeqRef.current) {
          setLoading(false);
        }
      }
    },
    [apiKeyDraft, draftConfig, loadHistory, sourceLang, sourceText, targetLang, toast],
  );

  // Consume handoff text -> populate & auto translate
  useEffect(() => {
    if (handoff?.target !== "translator") return;
    const item = consumeHandoff("translator");
    if (!item?.text) return;
    const incoming = item.text;
    const looksChinese = /[\u4e00-\u9fff]/.test(incoming);
    const nextTarget = looksChinese ? "en" : "zh-CN";
    setSourceLang("auto");
    setTargetLang(nextTarget);
    setSourceText(incoming);
    void runTranslate(incoming, "auto", nextTarget);
  }, [handoff, consumeHandoff, runTranslate]);

  const handleSwap = () => {
    const rawResolved = sourceLang === "auto" ? result?.detectedLang || "" : sourceLang;
    if (!rawResolved || rawResolved === "auto") {
      toast("自动检测模式下请先指定源语言或先翻译一次", "info");
      return;
    }
    const low = rawResolved.trim().toLowerCase();
    const normalizedSrc =
      low === "zh" || low === "zh-hans"
        ? "zh-CN"
        : low === "zh-hant"
          ? "zh-TW"
          : TARGET_LANGUAGES.find((l) => l.code.toLowerCase() === low)?.code ?? "";
    const prevTarget = targetLang;
    const nextTarget =
      normalizedSrc && normalizedSrc !== prevTarget
        ? normalizedSrc
        : prevTarget.startsWith("zh")
          ? "en"
          : "zh-CN";
    setSourceLang(prevTarget);
    setTargetLang(nextTarget);
    if (result?.translatedText) {
      setSourceText(result.translatedText);
      setResult(null);
    }
  };

  const handlePaste = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text) {
        toast("剪贴板为空", "info");
        return;
      }
      setSourceText(text);
    } catch {
      toast("无法读取剪贴板，请直接使用 Cmd/Ctrl+V 粘贴", "error");
    }
  };

  const handleClear = () => {
    setSourceText("");
    setResult(null);
    setError(null);
  };

  const handleProviderChange = (providerId: string) => {
    const meta = PROVIDERS.find((p) => p.id === providerId);
    // Clear key input immediately so a previous provider's secret can never carry over.
    setApiKeyDraft("");
    setShowKey(false);
    setConfigDirty(true);
    configDirtyRef.current = true;
    const matchesSaved = translatorSettings.provider === providerId;
    setDraftConfig((prev) => ({
      ...prev,
      provider: providerId,
      apiKey: "",
      apiUrl: matchesSaved
        ? translatorSettings.apiUrl
        : meta
          ? meta.defaultUrl
          : prev.apiUrl,
      model: matchesSaved
        ? translatorSettings.model
        : meta && meta.defaultModel
          ? meta.defaultModel
          : "",
    }));
  };

  const handleSaveApiKey = async () => {
    const provider = draftConfig.provider;
    if (provider === "mymemory" || provider === "ai") return;
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) {
      toast("请输入要保存的 API Key", "info");
      return;
    }
    if (!isTauri()) {
      toast("安全存储 API Key 仅在桌面端可用；浏览器预览仅保留当前内存草稿", "info");
      return;
    }
    setSavingKey(true);
    try {
      const status = await api.saveTranslatorApiKey(provider, trimmed);
      setKeyStatus(status);
      setApiKeyDraft("");
      setShowKey(false);
      const meta = PROVIDERS.find((p) => p.id === draftConfig.provider);
      const normalizedDraft: TranslatorConfig = {
        ...draftConfig,
        apiKey: "",
        apiUrl:
          draftConfig.provider === "ai" || draftConfig.provider === "mymemory"
            ? draftConfig.apiUrl.trim()
            : draftConfig.apiUrl.trim() || meta?.defaultUrl || "",
        model:
          draftConfig.provider === "openai" || draftConfig.provider === "ollama"
            ? draftConfig.model.trim() || meta?.defaultModel || ""
            : draftConfig.model.trim(),
      };
      // Persist the selected engine, URL, and model together so clicking "保存密钥" never loses engine settings.
      const savedOk = await updateSettings({
        translator: normalizedDraft,
      });
      if (savedOk) {
        setDraftConfig(normalizedDraft);
        setConfigDirty(false);
        configDirtyRef.current = false;
      }
      toast(
        status.storage === "keychain"
          ? `${currentProvider.name} 密钥与引擎配置已保存`
          : `${currentProvider.name} 密钥与引擎配置已保存`,
        "success",
      );
    } catch (e) {
      toast(`保存 API Key 失败: ${String(e)}`, "error");
    } finally {
      setSavingKey(false);
    }
  };

  const handleDeleteApiKey = async () => {
    const provider = draftConfig.provider;
    if (provider === "mymemory" || provider === "ai" || !isTauri()) return;
    setSavingKey(true);
    try {
      const status = await api.deleteTranslatorApiKey(provider);
      setKeyStatus(status);
      setApiKeyDraft("");
      setShowKey(false);
      toast(`已清除 ${currentProvider.name} 的 API Key`, "info");
    } catch (e) {
      toast(`清除 API Key 失败: ${String(e)}`, "error");
    } finally {
      setSavingKey(false);
    }
  };

  const handleSaveConfig = async () => {
    setSavingConfig(true);
    try {
      if (
        isTauri() &&
        draftConfig.provider !== "mymemory" &&
        draftConfig.provider !== "ai" &&
        apiKeyDraft.trim()
      ) {
        setSavingKey(true);
        try {
          const status = await api.saveTranslatorApiKey(
            draftConfig.provider,
            apiKeyDraft.trim(),
          );
          setKeyStatus(status);
          setApiKeyDraft("");
          setShowKey(false);
        } catch (e) {
          toast(`保存 API Key 失败: ${String(e)}`, "error");
          return;
        } finally {
          setSavingKey(false);
        }
      }
      const meta = PROVIDERS.find((p) => p.id === draftConfig.provider);
      const normalizedDraft: TranslatorConfig = {
        ...draftConfig,
        apiKey: "",
        apiUrl:
          draftConfig.provider === "ai" || draftConfig.provider === "mymemory"
            ? draftConfig.apiUrl.trim()
            : draftConfig.apiUrl.trim() || meta?.defaultUrl || "",
        model:
          draftConfig.provider === "openai" || draftConfig.provider === "ollama"
            ? draftConfig.model.trim() || meta?.defaultModel || ""
            : draftConfig.model.trim(),
      };
      // Never persist apiKey into app_settings or localStorage.
      const ok = await updateSettings({ translator: normalizedDraft });
      if (!ok) return;
      setDraftConfig(normalizedDraft);
      setConfigDirty(false);
      configDirtyRef.current = false;
      if (isTauri()) {
        void refreshKeyStatus(draftConfig.provider);
      }
      toast("翻译引擎配置已保存", "success");
      setConfigOpen(false);
    } finally {
      setSavingConfig(false);
    }
  };

  const handleSwitchToGlobalAi = async () => {
    const nextCfg: TranslatorConfig = {
      ...translatorSettings,
      provider: "ai",
      apiKey: "",
    };
    const ok = await updateSettings({ translator: nextCfg });
    if (ok) {
      setConfigDirty(false);
      configDirtyRef.current = false;
      setDraftConfig(nextCfg);
      toast(`已切换为全局 AI 模型 (${aiModel})`, "success");
    }
  };

  const handleClearHistory = async () => {
    try {
      if (isTauri()) {
        await api.clearTranslationHistory();
      } else {
        saveLocalHistory([]);
      }
      setHistory([]);
      toast("已清空翻译历史", "success");
    } catch (e) {
      toast(`清空失败: ${String(e)}`, "error");
    }
  };

  const currentProvider =
    PROVIDERS.find((p) => p.id === draftConfig.provider) ?? PROVIDERS[0];
  const globalAiReady =
    aiKeyStatus.hasKey || isLocalEndpointUrl(aiBaseUrl || "");
  const providerBadgeText =
    draftConfig.provider === "ai"
      ? `全局 AI · ${aiModel || "未配置模型"}`
      : currentProvider.name;

  return (
    <ToolShell
      title="快捷翻译"
      description="支持直接复用全局 AI 模型，或切换 MyMemory、独立 OpenAI / Ollama、DeepL 与 LibreTranslate"
      fullHeight
      actions={
        <>
          <Badge tone="blue">{providerBadgeText}</Badge>
          {isTauri() && (
            <Button
              size="sm"
              variant={extensionOpen ? "primary" : "secondary"}
              onClick={() => {
                const next = !extensionOpen;
                setExtensionOpen(next);
                if (next) {
                  setConfigOpen(false);
                  setHistoryOpen(false);
                  void refreshBridgeStatus();
                }
              }}
            >
              <Globe className="h-3.5 w-3.5" />
              浏览器扩展
              <span
                className={`h-1.5 w-1.5 rounded-full ${
                  bridgeStatus && bridgeStatus.connectedClients > 0
                    ? "bg-emerald-500"
                    : "bg-[var(--text-muted)]/60"
                }`}
              />
            </Button>
          )}
          <Button
            size="sm"
            variant={configOpen ? "primary" : "secondary"}
            onClick={() => {
              const next = !configOpen;
              setConfigOpen(next);
              if (next) {
                setExtensionOpen(false);
                setHistoryOpen(false);
              }
            }}
          >
            <Settings2 className="h-3.5 w-3.5" />
            引擎配置
            {configDirty && <span className="h-1.5 w-1.5 rounded-full bg-amber-500" />}
          </Button>
          <Button
            size="sm"
            variant={historyOpen ? "primary" : "secondary"}
            onClick={() => {
              const next = !historyOpen;
              setHistoryOpen(next);
              if (next) {
                setExtensionOpen(false);
                setConfigOpen(false);
              }
            }}
          >
            <History className="h-3.5 w-3.5" />
            历史 ({history.length})
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3.5">
        {isTauri() &&
          !configOpen &&
          translatorSettings.provider === "mymemory" &&
          globalAiReady && (
            <AlertBanner
              tone="info"
              className="shrink-0"
              action={
                <Button size="xs" variant="primary" onClick={() => void handleSwitchToGlobalAi()}>
                  一键切换为全局 AI
                </Button>
              }
            >
              检测到已配置全局 AI 模型（
              <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11px]">
                {aiModel || "gpt-4o-mini"}
              </code>
              ），可直接复用而无需在翻译里重复配置。
            </AlertBanner>
          )}

        {/* Chrome / Chromium Immersive Translation Extension Drawer */}
        <SideDrawer
          open={isTauri() && extensionOpen}
          onClose={() => setExtensionOpen(false)}
          title="Chrome / Chromium 扩展联动"
          description="网页 DOM 原位沉浸式翻译，共享全局 AI 与本地缓存"
          icon={<Globe className="h-4 w-4" />}
          width="lg"
          headerExtra={
            <div className="flex items-center gap-1.5">
              {bridgeStatus && bridgeStatus.connectedClients > 0 ? (
                <Badge tone="green">
                  已连接 {bridgeStatus.lastBrowser || "浏览器"}
                </Badge>
              ) : bridgeStatus?.running ? (
                <Badge tone="blue">127.0.0.1:{bridgeStatus.port}</Badge>
              ) : (
                <Badge tone="neutral">桥接启动中</Badge>
              )}
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void refreshBridgeStatus()}
                title="刷新连接状态"
              >
                <RefreshCw className="h-3 w-3" />
              </Button>
            </div>
          }
        >
          {isTauri() && extensionOpen && (
            <div className="space-y-4 text-[12px]">
              <p className="leading-relaxed text-[var(--text-secondary)]">
                在 Chrome / Arc / Edge / Brave 中安装配套扩展后，按全局{" "}
                <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                  {screenTranslateShortcut || "⌘⌥T"}
                </kbd>{" "}
                将直接对当前网页做 <strong className="text-[var(--text-primary)]">DOM 原位双语 / 替换翻译</strong>
                （0 截屏、可自由滚动与点击、滚动懒加载、共享全局 AI 模型与本地 SQLite 缓存）。
              </p>

              <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                <div className="min-w-0 space-y-1">
                  <div className="font-medium text-[var(--text-primary)]">
                    内置最新版扩展（自动写入本机配对 Token，升级软件后自动同步更新）
                  </div>
                  <div
                    className="truncate font-mono text-[11px] text-[var(--text-muted)]"
                    title={bridgeStatus?.extensionDir || ""}
                  >
                    {bridgeStatus?.extensionExported
                      ? `当前已导出目录：${bridgeStatus.extensionDir}`
                      : `推荐保存到：${bridgeStatus?.extensionDir || "下载/doraemon-translate"}`}
                  </div>
                </div>
                <div className="flex flex-wrap items-center gap-1.5">
                  {bridgeStatus?.extensionExported && (
                    <>
                      <CopyButton text={bridgeStatus.extensionDir} label="复制路径" size="xs" />
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => void handleOpenExportedExtensionDir()}
                      >
                        <FolderOpen className="h-3.5 w-3.5" />
                        打开目录
                      </Button>
                    </>
                  )}
                  <Button
                    size="xs"
                    variant="primary"
                    disabled={exportingExt}
                    onClick={() => void handleExportChromeExtension()}
                  >
                    {exportingExt ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    {bridgeStatus?.extensionExported ? "更改目录 / 重新下载" : "下载扩展到指定目录"}
                  </Button>
                </div>
              </div>

              <div className="space-y-2">
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="font-medium text-[var(--text-primary)]">1. 选择目录下载</div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    点击上方按钮选一个方便找到的目录（如「下载」），自动生成{" "}
                    <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      doraemon-translate
                    </code>{" "}
                    文件夹
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="font-medium text-[var(--text-primary)]">2. 加载已解压扩展</div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    打开{" "}
                    <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      chrome://extensions
                    </code>{" "}
                    开启开发者模式，点击「加载已解压的扩展程序」选中该文件夹
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="font-medium text-[var(--text-primary)]">3. 右键 / 快捷键翻译</div>
                  <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                    网页右键点「翻译为中文」或按{" "}
                    <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-primary)]">
                      ⌘⌥T
                    </kbd>{" "}
                    即刻翻译；日后升级软件会自动同步该目录
                  </div>
                </div>
              </div>

              <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] pt-3 text-[11.5px] text-[var(--text-muted)]">
                <span>
                  共享本地段落译文缓存：
                  <strong className="font-mono text-[var(--text-primary)]">
                    {" "}
                    {bridgeStatus?.cacheEntries ?? 0}{" "}
                  </strong>
                  条（供浏览器扩展复用，减少重复请求）
                </span>
                <Button
                  size="xs"
                  variant="ghost"
                  disabled={!bridgeStatus || bridgeStatus.cacheEntries === 0}
                  onClick={() => void handleClearTranslateCache()}
                >
                  <Trash2 className="h-3 w-3" />
                  清空译文缓存
                </Button>
              </div>
            </div>
          )}
        </SideDrawer>

        {/* Provider Config Side Drawer */}
        <SideDrawer
          open={configOpen}
          onClose={() => setConfigOpen(false)}
          title="翻译引擎配置"
          description="选择默认翻译引擎并独立管理各引擎接口与密钥"
          icon={<Settings2 className="h-4 w-4" />}
          width="lg"
          headerExtra={configDirty ? <Badge tone="amber">未保存</Badge> : undefined}
          footer={
            <>
              <Button
                size="sm"
                variant="ghost"
                onClick={() => {
                  setConfigDirty(false);
                  configDirtyRef.current = false;
                  setApiKeyDraft("");
                  setDraftConfig({ ...translatorSettings, apiKey: "" });
                  setConfigOpen(false);
                }}
              >
                取消
              </Button>
              <Button
                size="sm"
                variant="primary"
                disabled={savingConfig || savingKey}
                onClick={() => void handleSaveConfig()}
              >
                {savingConfig ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : null}
                保存并应用配置
              </Button>
            </>
          }
        >
          {configOpen && (
            <>
              <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
                {PROVIDERS.map((p) => {
                  const hasStoredKey =
                    p.id === "ai"
                      ? globalAiReady
                      : p.id !== "mymemory" && keyStatus.configuredProviders.includes(p.id);
                  return (
                    <button
                      key={p.id}
                      type="button"
                      onClick={() => handleProviderChange(p.id)}
                      className={`cursor-pointer rounded-lg border p-2.5 text-left transition ${
                        draftConfig.provider === p.id
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-color)] bg-[var(--bg-surface)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                      }`}
                    >
                      <div className="flex items-center justify-between gap-1 text-[12px] font-semibold text-[var(--text-primary)]">
                        <span className="truncate">{p.name}</span>
                        {hasStoredKey && (
                          <span
                            title={p.id === "ai" ? "全局 AI 已就绪" : "已配置独立 API Key"}
                            className="h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
                          />
                        )}
                      </div>
                      <div className="mt-0.5 line-clamp-2 text-[11px] text-[var(--text-muted)]">
                        {p.hint}
                      </div>
                    </button>
                  );
                })}
              </div>

              {draftConfig.provider === "ai" ? (
                <div className="mt-4 flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                  <div className="min-w-0 space-y-1 text-[12px]">
                    <div className="flex flex-wrap items-center gap-2 font-medium text-[var(--text-primary)]">
                      <Sparkles className="h-3.5 w-3.5 text-[var(--accent)]" />
                      <span>当前复用的全局 AI 模型</span>
                      {globalAiReady ? (
                        <Badge tone="green">
                          {aiKeyStatus.hasKey
                            ? `密钥已配置 (${aiKeyStatus.masked})`
                            : "本地端点可免 Key"}
                        </Badge>
                      ) : (
                        <Badge tone="amber">尚未配置 API Key</Badge>
                      )}
                    </div>
                    <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-[11.5px] text-[var(--text-muted)]">
                      <span>
                        接口：<code className="font-mono text-[var(--text-secondary)]">{aiBaseUrl}</code>
                      </span>
                      <span>
                        模型：<code className="font-mono text-[var(--text-secondary)]">{aiModel || "未填写"}</code>
                      </span>
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => sendHandoff({ target: "settings", text: "ai" })}
                  >
                    前往 AI 模型设置
                    <ArrowRight className="h-3 w-3" />
                  </Button>
                </div>
              ) : draftConfig.provider === "mymemory" ? (
                <p className="mt-3 text-[12px] text-[var(--text-muted)]">
                  MyMemory 为免费公共翻译接口，无需 API Key 即可直接使用。若已配置全局 AI，推荐切换至「全局 AI 模型」获得更高质量的翻译效果。
                </p>
              ) : (
                <div className="mt-4 space-y-3">
                  {draftConfig.provider === "openai" && (
                    <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                      <span>快速填充预设：</span>
                      <button
                        type="button"
                        onClick={() => {
                          setConfigDirty(true);
                          configDirtyRef.current = true;
                          setDraftConfig((c) => ({
                            ...c,
                            apiUrl: "https://api.openai.com/v1/chat/completions",
                            model: "gpt-4o-mini",
                          }));
                        }}
                        className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        OpenAI
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          setConfigDirty(true);
                          configDirtyRef.current = true;
                          setDraftConfig((c) => ({
                            ...c,
                            apiUrl: "https://api.deepseek.com/v1/chat/completions",
                            model: "deepseek-chat",
                          }));
                        }}
                        className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        DeepSeek
                      </button>
                      <button
                        type="button"
                        onClick={() => handleProviderChange("ollama")}
                        className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                      >
                        切换至本地 Ollama
                      </button>
                    </div>
                  )}

                  <div className="grid gap-3 sm:grid-cols-2">
                    <label className="block text-[12px]">
                      <span className="mb-1 block font-medium text-[var(--text-secondary)]">API 地址 (URL)</span>
                      <input
                        type="url"
                        value={draftConfig.apiUrl}
                        onChange={(e) => {
                          setConfigDirty(true);
                          configDirtyRef.current = true;
                          setDraftConfig((c) => ({ ...c, apiUrl: e.target.value }));
                        }}
                        placeholder={currentProvider.defaultUrl}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
                      />
                    </label>
                    {(draftConfig.provider === "openai" || draftConfig.provider === "ollama") && (
                      <label className="block text-[12px]">
                        <span className="mb-1 block font-medium text-[var(--text-secondary)]">模型名称 (Model)</span>
                        <input
                          type="text"
                          value={draftConfig.model}
                          onChange={(e) => {
                            setConfigDirty(true);
                            configDirtyRef.current = true;
                            setDraftConfig((c) => ({ ...c, model: e.target.value }));
                          }}
                          placeholder={currentProvider.defaultModel || "gpt-4o-mini"}
                          className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
                        />
                      </label>
                    )}
                  </div>

                  {/* Per-provider API Key stored securely (never written to app_settings or localStorage) */}
                  <div className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex flex-wrap items-center gap-2">
                        <KeyRound className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                        <span className="text-[12px] font-medium text-[var(--text-primary)]">
                          {currentProvider.name} API Key
                        </span>
                        {isTauri() ? (
                          keyStatus.provider === draftConfig.provider && keyStatus.hasKey ? (
                            <Badge tone="green" className="gap-1">
                              <ShieldCheck className="h-3 w-3" />
                              已配置 ({keyStatus.masked})
                            </Badge>
                          ) : draftConfig.provider === "ollama" ||
                            draftConfig.provider === "libretranslate" ? (
                            <Badge tone="blue">本地/公共端点可留空</Badge>
                          ) : (
                            <Badge tone="amber">未配置</Badge>
                          )
                        ) : (
                          <Badge tone="neutral">仅内存草稿（预览模式）</Badge>
                        )}
                      </div>
                      <Badge tone="neutral">
                        {!isTauri()
                          ? "桌面端支持安全存储"
                          : keyStatus.storage === "keychain"
                            ? "macOS 钥匙串加密"
                            : "独立本地存储"}
                      </Badge>
                    </div>

                    <div className="mt-2 flex flex-wrap items-center gap-2">
                      <div className="relative min-w-[200px] flex-1">
                        <input
                          type={showKey ? "text" : "password"}
                          value={apiKeyDraft}
                          onChange={(e) => setApiKeyDraft(e.target.value)}
                          placeholder={
                            keyStatus.provider === draftConfig.provider && keyStatus.hasKey
                              ? "输入新密钥以覆盖当前引擎 Key…"
                              : draftConfig.provider === "deepl"
                                ? "xxxxxxxx-xxxx-...:fx"
                                : "sk-..."
                          }
                          autoComplete="off"
                          spellCheck={false}
                          className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 pr-9 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
                        />
                        <button
                          type="button"
                          onClick={() => setShowKey((v) => !v)}
                          aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                          className="absolute top-1/2 right-1.5 inline-flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          {showKey ? (
                            <EyeOff className="h-3.5 w-3.5" />
                          ) : (
                            <Eye className="h-3.5 w-3.5" />
                          )}
                        </button>
                      </div>
                      {isTauri() && (
                        <>
                          <Button
                            size="sm"
                            variant="primary"
                            disabled={savingKey || !apiKeyDraft.trim()}
                            onClick={() => void handleSaveApiKey()}
                          >
                            {savingKey ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              "保存密钥"
                            )}
                          </Button>
                          {keyStatus.provider === draftConfig.provider && keyStatus.hasKey && (
                            <Button
                              size="sm"
                              variant="ghost"
                              disabled={savingKey}
                              onClick={() => void handleDeleteApiKey()}
                              className="text-rose-600 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                              清除
                            </Button>
                          )}
                        </>
                      )}
                    </div>
                    <p className="text-[11px] text-[var(--text-muted)]">
                      各独立翻译引擎密钥相互隔离存储，点击「保存密钥」会同时保存当前引擎与地址配置；如希望直接复用全局 AI，上方选择「全局 AI 模型」即可。
                    </p>
                  </div>
                </div>
              )}
            </>
          )}
        </SideDrawer>

        {/* Language bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2.5 [box-shadow:var(--card-shadow)]">
          <div className="flex items-center gap-2">
            <select
              value={sourceLang}
              onChange={(e) => setSourceLang(e.target.value)}
              aria-label="源语言"
              className="h-8 min-w-[128px] rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-3 pr-8 text-[12.5px] font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
            >
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>

            <Button
              size="sm"
              variant="ghost"
              title="互换源语言与目标语言"
              onClick={handleSwap}
              className="w-8 px-0"
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
            </Button>

            <select
              value={targetLang}
              onChange={(e) => setTargetLang(e.target.value)}
              aria-label="目标语言"
              className="h-8 min-w-[128px] rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-3 pr-8 text-[12.5px] font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
            >
              {TARGET_LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>
          </div>

          <div className="flex items-center gap-2">
            <Button size="sm" variant="secondary" onClick={() => void handlePaste()}>
              <ClipboardPaste className="h-3.5 w-3.5" />
              粘贴
            </Button>
            <Button
              size="sm"
              variant="ghost"
              onClick={handleClear}
              disabled={!sourceText && !result}
            >
              <Eraser className="h-3.5 w-3.5" />
              清空
            </Button>
            <Button
              size="sm"
              variant="primary"
              disabled={loading || !sourceText.trim()}
              onClick={() => void runTranslate()}
            >
              {loading ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Languages className="h-3.5 w-3.5" />
              )}
              翻译
              <kbd className="ml-0.5 rounded-[5px] bg-white/18 px-1.5 py-0.5 font-mono text-[10px] leading-none">
                ⌘↵
              </kbd>
            </Button>
          </div>
        </div>

        {/* Dual Translation Panes */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 sm:grid-cols-2">
          <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
            <div className="flex min-h-[40px] shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-4 py-2 text-[11.5px] font-medium text-[var(--text-muted)]">
              <span>原文 ({langLabel(sourceLang)})</span>
              <span className="tabular-nums">{sourceText.length} 字符</span>
            </div>
            <textarea
              value={sourceText}
              onChange={(e) => setSourceText(e.target.value)}
              onKeyDown={(e) => {
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                  e.preventDefault();
                  void runTranslate();
                }
              }}
              placeholder="输入或粘贴要翻译的文本，按 Cmd/Ctrl + Enter 立即翻译..."
              className="min-h-0 flex-1 resize-none bg-transparent p-4 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
          </div>

          <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
            <div className="flex min-h-[40px] shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-4 py-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] font-medium text-[var(--text-muted)]">
                <span>译文 ({langLabel(targetLang)})</span>
                {result?.detectedLang && sourceLang === "auto" && (
                  <Badge tone="neutral">检测: {langLabel(result.detectedLang)}</Badge>
                )}
                {result && (
                  <>
                    <Badge tone="blue">{result.provider}</Badge>
                    <Badge tone="green">{result.durationMs} ms</Badge>
                  </>
                )}
              </div>
              <div className="flex items-center gap-1.5">
                {result?.translatedText && (
                  <Button
                    size="xs"
                    variant="ghost"
                    title="发送到桌面便签"
                    onClick={() =>
                      sendHandoff({
                        target: "sticky-notes",
                        text: `${sourceText.trim()}\n\n---\n\n${result.translatedText}`,
                      })
                    }
                  >
                    <StickyNote className="h-3.5 w-3.5" />
                  </Button>
                )}
                <CopyButton text={result?.translatedText ?? ""} size="xs" />
              </div>
            </div>

            <div className="min-h-0 flex-1 overflow-y-auto p-4">
              {loading ? (
                <div className="flex h-full items-center justify-center gap-2 text-[13px] text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  正在调用 {currentProvider.name} 翻译...
                </div>
              ) : error ? (
                <AlertBanner tone="error" title="翻译失败">
                  <span className="break-words">{error}</span>
                </AlertBanner>
              ) : result ? (
                <p className="whitespace-pre-wrap text-[14px] leading-relaxed text-[var(--text-primary)] select-text">
                  {result.translatedText}
                </p>
              ) : (
                <div className="flex h-full items-center justify-center text-[12.5px] text-[var(--text-muted)]">
                  译文将显示在这里
                </div>
              )}
            </div>
          </div>
        </div>

        {/* History Side Drawer */}
        <SideDrawer
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          title={`最近翻译历史 (${history.length})`}
          description="点击任意记录可快速回填到翻译框"
          icon={<History className="h-4 w-4" />}
          width="md"
          headerExtra={
            history.length > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => void handleClearHistory()}
                className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空
              </Button>
            ) : undefined
          }
        >
          {historyOpen &&
            (history.length === 0 ? (
              <EmptyState
                compact
                icon={<History className="h-5 w-5" />}
                title="暂无翻译记录"
                description="完成翻译后将自动记录在这里，方便随时回填"
              />
            ) : (
              <div className="space-y-2">
                {history.map((item) => (
                  <div
                    key={item.id}
                    onClick={() => {
                      setSourceLang(
                        LANGUAGES.some((l) => l.code === item.sourceLang)
                          ? item.sourceLang
                          : "auto",
                      );
                      setTargetLang(
                        TARGET_LANGUAGES.some((l) => l.code === item.targetLang)
                          ? item.targetLang
                          : "zh-CN",
                      );
                      setSourceText(item.sourceText);
                      setResult({
                        translatedText: item.translatedText,
                        provider: item.provider,
                        durationMs: 0,
                      });
                      setError(null);
                      setHistoryOpen(false);
                    }}
                    className="cursor-pointer rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface)]"
                  >
                    <div className="flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                      <div className="flex items-center gap-1.5">
                        <span>
                          {langLabel(item.sourceLang)} → {langLabel(item.targetLang)}
                        </span>
                        <Badge tone="neutral">{item.provider}</Badge>
                      </div>
                      <div className="flex items-center gap-2">
                        <span>{formatRelativeTime(item.createdAt)}</span>
                        <span onClick={(e) => e.stopPropagation()}>
                          <CopyButton text={item.translatedText} size="xs" />
                        </span>
                      </div>
                    </div>
                    <p className="mt-1.5 line-clamp-2 text-[12px] text-[var(--text-secondary)]">
                      {item.sourceText}
                    </p>
                    <p className="mt-1 line-clamp-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                      {item.translatedText}
                    </p>
                  </div>
                ))}
              </div>
            ))}
        </SideDrawer>
      </div>
    </ToolShell>
  );
}
