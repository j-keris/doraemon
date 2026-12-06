import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  ArrowLeftRight,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Eraser,
  Eye,
  EyeOff,
  History,
  KeyRound,
  Languages,
  Loader2,
  Settings2,
  ShieldCheck,
  StickyNote,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  SectionCard,
  ToolShell,
  formatRelativeTime,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type {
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
    id: "mymemory",
    name: "MyMemory",
    hint: "默认免费、零配置（适合日常短句翻译）",
    defaultUrl: "https://api.mymemory.translated.net/get",
    defaultModel: "",
  },
  {
    id: "openai",
    name: "OpenAI 兼容",
    hint: "支持 OpenAI / DeepSeek 等 Chat Completions 接口",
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

// shortcut: browser preview only invokes MyMemory GET directly; authenticated providers run through Tauri backend to avoid CORS.
async function translateInBrowserPreview(
  text: string,
  sourceLang: string,
  targetLang: string,
  config: TranslatorConfig,
): Promise<TranslateResult> {
  if (config.provider !== "mymemory") {
    throw new Error(
      `浏览器预览模式仅支持 MyMemory 免费接口；"${config.provider}" 请在桌面端（pnpm tauri dev）中调用以避免 CORS 限制。`,
    );
  }
  const src = sourceLang === "auto" ? "en" : toMyMemoryLang(sourceLang);
  const effectiveSrc =
    sourceLang === "auto" && /[\u4e00-\u9fff]/.test(text) ? "zh-CN" : src;
  const started = performance.now();
  const url = new URL("https://api.mymemory.translated.net/get");
  url.searchParams.set("q", text);
  url.searchParams.set("langpair", `${effectiveSrc}|${toMyMemoryLang(targetLang)}`);
  const res = await fetch(url.toString());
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
  const settings = useAppStore((s) => s.settings);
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

  const [configOpen, setConfigOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<TranslationHistoryItem[]>([]);

  const [draftConfig, setDraftConfig] = useState<TranslatorConfig>(() => ({
    ...settings.translator,
    apiKey: "",
  }));
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<TranslatorApiKeyStatus>(() => ({
    provider: settings.translator.provider || "mymemory",
    hasKey: false,
    masked: "",
    storage: "local",
    configuredProviders: [],
  }));

  useEffect(() => {
    setDraftConfig({ ...settings.translator, apiKey: "" });
  }, [settings.translator]);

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
      setLoading(true);
      setError(null);
      try {
        const requestConfig: TranslatorConfig = {
          ...draftConfig,
          // Never pass a key for MyMemory or reuse a previous provider's key.
          apiKey: draftConfig.provider === "mymemory" ? "" : apiKeyDraft.trim(),
        };
        const res = isTauri()
          ? await api.translateText({
              text,
              sourceLang: src,
              targetLang: tgt,
              config: requestConfig,
            })
          : await translateInBrowserPreview(text, src, tgt, requestConfig);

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
    const resolvedSrc = sourceLang === "auto" ? result?.detectedLang || "" : sourceLang;
    if (!resolvedSrc || resolvedSrc === "auto") {
      toast("自动检测模式下请先指定源语言或先翻译一次", "info");
      return;
    }
    const prevTarget = targetLang;
    setSourceLang(prevTarget);
    setTargetLang(
      TARGET_LANGUAGES.some((l) => l.code === resolvedSrc) ? resolvedSrc : "en",
    );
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
    setDraftConfig((prev) => ({
      ...prev,
      provider: providerId,
      apiKey: "",
      apiUrl: meta ? meta.defaultUrl : prev.apiUrl,
      model: meta && meta.defaultModel ? meta.defaultModel : "",
    }));
  };

  const handleSaveApiKey = async () => {
    const provider = draftConfig.provider;
    if (provider === "mymemory") return;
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
      toast(
        status.storage === "keychain"
          ? `${currentProvider.name} API Key 已保存到 macOS 钥匙串`
          : `${currentProvider.name} API Key 已保存到独立本地存储`,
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
    if (provider === "mymemory" || !isTauri()) return;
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
    if (isTauri() && draftConfig.provider !== "mymemory" && apiKeyDraft.trim()) {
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
        setSavingKey(false);
        return;
      } finally {
        setSavingKey(false);
      }
    }
    // Never persist apiKey into app_settings or localStorage.
    await updateSettings({ translator: { ...draftConfig, apiKey: "" } });
    if (isTauri()) {
      void refreshKeyStatus(draftConfig.provider);
    }
    toast("翻译引擎配置已保存", "success");
    setConfigOpen(false);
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

  return (
    <ToolShell
      title="快捷翻译"
      description="支持免费 MyMemory、OpenAI / DeepSeek / Ollama、DeepL 与 LibreTranslate"
      actions={
        <>
          <Badge tone="blue">{currentProvider.name}</Badge>
          {isTauri() && (
            <Button
              variant="secondary"
              onClick={() =>
                void api.quickScreenTranslate().catch((e) => {
                  toast(`打开整页翻译失败: ${String(e)}`, "error");
                })
              }
            >
              <Languages className="h-3.5 w-3.5" />
              整页截屏翻译
            </Button>
          )}
          <Button
            variant={configOpen ? "primary" : "secondary"}
            onClick={() => setConfigOpen((v) => !v)}
          >
            <Settings2 className="h-3.5 w-3.5" />
            引擎配置
            {configOpen ? (
              <ChevronUp className="h-3.5 w-3.5" />
            ) : (
              <ChevronDown className="h-3.5 w-3.5" />
            )}
          </Button>
          <Button
            variant={historyOpen ? "primary" : "secondary"}
            onClick={() => setHistoryOpen((v) => !v)}
          >
            <History className="h-3.5 w-3.5" />
            历史 ({history.length})
          </Button>
        </>
      }
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        {/* Inline Provider Config Drawer */}
        {configOpen && (
          <SectionCard
            title="翻译引擎配置"
            extra={
              <Button size="xs" variant="primary" onClick={() => void handleSaveConfig()}>
                保存配置
              </Button>
            }
          >
            <div className="grid grid-cols-2 gap-2 sm:grid-cols-5">
              {PROVIDERS.map((p) => {
                const hasStoredKey =
                  p.id !== "mymemory" && keyStatus.configuredProviders.includes(p.id);
                return (
                  <button
                    key={p.id}
                    type="button"
                    onClick={() => handleProviderChange(p.id)}
                    className={`rounded-xl border p-2.5 text-left transition ${
                      draftConfig.provider === p.id
                        ? "border-[var(--accent)] bg-[var(--accent)]/8"
                        : "border-[var(--border-color)] hover:bg-[var(--bg-subtle)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-1 text-[12.5px] font-semibold text-[var(--text-primary)]">
                      <span className="truncate">{p.name}</span>
                      {hasStoredKey && (
                        <span
                          title="已配置独立 API Key"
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

            {draftConfig.provider === "mymemory" ? (
              <p className="mt-3 text-[12px] text-[var(--text-muted)]">
                MyMemory 为免费公共翻译接口，无需 API Key 即可直接使用。若需更高质量的长文或代码注释翻译，建议切换至 OpenAI 兼容或 DeepL。
              </p>
            ) : (
              <div className="mt-4 space-y-3">
                {draftConfig.provider === "openai" && (
                  <div className="flex flex-wrap items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>快速填充预设：</span>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftConfig((c) => ({
                          ...c,
                          apiUrl: "https://api.openai.com/v1/chat/completions",
                          model: "gpt-4o-mini",
                        }))
                      }
                      className="rounded-md border border-[var(--border-color)] px-2 py-0.5 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    >
                      OpenAI
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        setDraftConfig((c) => ({
                          ...c,
                          apiUrl: "https://api.deepseek.com/v1/chat/completions",
                          model: "deepseek-chat",
                        }))
                      }
                      className="rounded-md border border-[var(--border-color)] px-2 py-0.5 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    >
                      DeepSeek
                    </button>
                    <button
                      type="button"
                      onClick={() => handleProviderChange("ollama")}
                      className="rounded-md border border-[var(--border-color)] px-2 py-0.5 hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                    >
                      切换至本地 Ollama
                    </button>
                  </div>
                )}

                <div className="grid gap-3 sm:grid-cols-2">
                  <label className="block text-[12px]">
                    <span className="mb-1 block text-[var(--text-secondary)]">API 地址 (URL)</span>
                    <input
                      type="url"
                      value={draftConfig.apiUrl}
                      onChange={(e) =>
                        setDraftConfig((c) => ({ ...c, apiUrl: e.target.value }))
                      }
                      placeholder={currentProvider.defaultUrl}
                      className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                    />
                  </label>
                  {(draftConfig.provider === "openai" || draftConfig.provider === "ollama") && (
                    <label className="block text-[12px]">
                      <span className="mb-1 block text-[var(--text-secondary)]">模型名称 (Model)</span>
                      <input
                        type="text"
                        value={draftConfig.model}
                        onChange={(e) =>
                          setDraftConfig((c) => ({ ...c, model: e.target.value }))
                        }
                        placeholder={currentProvider.defaultModel || "gpt-4o-mini"}
                        className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                    </label>
                  )}
                </div>

                {/* Per-provider API Key stored securely (never written to app_settings or localStorage) */}
                <div className="space-y-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/50 p-3">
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
                        className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1.5 pr-9 font-mono text-[12px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <button
                        type="button"
                        onClick={() => setShowKey((v) => !v)}
                        aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                        className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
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
                          size="xs"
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
                            size="xs"
                            variant="ghost"
                            disabled={savingKey}
                            onClick={() => void handleDeleteApiKey()}
                            className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
                          >
                            <Trash2 className="h-3.5 w-3.5" />
                            清除
                          </Button>
                        )}
                      </>
                    )}
                  </div>
                  <p className="text-[11px] text-[var(--text-muted)]">
                    各翻译引擎密钥相互独立存储，切换引擎不会串用，且不会写入 localStorage 或备份 JSON。
                  </p>
                </div>
              </div>
            )}
          </SectionCard>
        )}

        {/* Language bar */}
        <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2.5">
          <div className="flex items-center gap-2">
            <select
              value={sourceLang}
              onChange={(e) => setSourceLang(e.target.value)}
              aria-label="源语言"
              className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
            >
              {LANGUAGES.map((l) => (
                <option key={l.code} value={l.code}>
                  {l.label}
                </option>
              ))}
            </select>

            <Button
              size="xs"
              variant="ghost"
              title="互换源语言与目标语言"
              onClick={handleSwap}
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
            </Button>

            <select
              value={targetLang}
              onChange={(e) => setTargetLang(e.target.value)}
              aria-label="目标语言"
              className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[12.5px] font-medium text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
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
              <kbd className="ml-1 rounded bg-white/20 px-1 py-0.2 text-[10px]">⌘↵</kbd>
            </Button>
          </div>
        </div>

        {/* Dual Translation Panes */}
        <div className="grid gap-4 md:grid-cols-2">
          <div className="flex min-h-[260px] flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between border-b border-[var(--border-color)] px-4 py-2 text-[11.5px] text-[var(--text-muted)]">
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
              className="flex-1 resize-none bg-transparent p-4 text-[14px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
          </div>

          <div className="flex min-h-[260px] flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
            <div className="flex items-center justify-between gap-2 border-b border-[var(--border-color)] px-4 py-2">
              <div className="flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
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

            <div className="flex-1 overflow-y-auto p-4">
              {loading ? (
                <div className="flex h-full items-center justify-center gap-2 text-[13px] text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  正在调用 {currentProvider.name} 翻译...
                </div>
              ) : error ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 p-3.5 text-[12.5px] text-rose-700 dark:text-rose-300">
                  <div className="font-medium">翻译失败</div>
                  <p className="mt-1 break-words opacity-90">{error}</p>
                </div>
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

        {/* History Drawer */}
        {historyOpen && (
          <SectionCard
            title={`最近翻译历史 (${history.length})`}
            extra={
              history.length > 0 && (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => void handleClearHistory()}
                  className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  清空历史
                </Button>
              )
            }
          >
            {history.length === 0 ? (
              <p className="py-6 text-center text-[12px] text-[var(--text-muted)]">
                暂无翻译记录
              </p>
            ) : (
              <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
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
                    }}
                    className="cursor-pointer rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/50 p-3 transition hover:border-[var(--accent)]/50 hover:bg-[var(--bg-subtle)]"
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
            )}
          </SectionCard>
        )}
      </div>
    </ToolShell>
  );
}
