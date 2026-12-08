import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AppWindow,
  ArrowRight,
  Check,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  SearchInput,
  SectionCard,
  SegmentedControl,
  SideDrawer,
  Toggle,
} from "@/components/ui";
import { AI_ENDPOINT_PRESETS, isLocalEndpointUrl } from "@/lib/aiPresets";
import { formatShortcutDisplay } from "@/lib/shortcut";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { AiKeyStatus, AiTestResult, SelectableAppInfo } from "@/types/tools";

export function AiSettingsSection({
  isMac,
  accessibilityStatus,
  onOpenAccessibility,
}: {
  isMac: boolean;
  accessibilityStatus?: string;
  onOpenAccessibility: () => void;
}) {
  const native = isTauri();
  const ai = useAppStore((s) => s.settings.ai);
  const translatorApiKey = useAppStore((s) => s.settings.translator.apiKey);
  const aiAnalyzeShortcut = useAppStore((s) => s.settings.shortcuts.ai_analyze);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const toast = useAppStore((s) => s.toast);

  const [baseUrl, setBaseUrl] = useState(ai.baseUrl);
  const [model, setModel] = useState(ai.model);
  const [minCharsDraft, setMinCharsDraft] = useState(() => String(ai.selectionMinChars));
  const minCharsTimerRef = useRef<number | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<AiKeyStatus>({
    hasKey: false,
    masked: "",
    storage: "local",
  });
  const [hasTranslatorOpenAiKey, setHasTranslatorOpenAiKey] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelList, setModelList] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [appInput, setAppInput] = useState("");
  const [appPickerOpen, setAppPickerOpen] = useState(false);
  const [appPickerQuery, setAppPickerQuery] = useState("");
  const [loadingApps, setLoadingApps] = useState(false);
  const [installedApps, setInstalledApps] = useState<SelectableAppInfo[]>([]);
  const [appIcons, setAppIcons] = useState<Record<string, string>>({});
  const mountedRef = useRef(true);
  const appsLoadSeqRef = useRef(0);
  const fetchedIconIdsRef = useRef<Set<string>>(new Set());

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (minCharsTimerRef.current !== null) {
        window.clearTimeout(minCharsTimerRef.current);
        minCharsTimerRef.current = null;
      }
    };
  }, []);

  useEffect(() => {
    setBaseUrl(ai.baseUrl);
    setModel(ai.model);
  }, [ai.baseUrl, ai.model]);

  useEffect(() => {
    setMinCharsDraft(String(ai.selectionMinChars));
  }, [ai.selectionMinChars]);

  const commitMinChars = useCallback(
    (raw: string) => {
      if (minCharsTimerRef.current !== null) {
        window.clearTimeout(minCharsTimerRef.current);
        minCharsTimerRef.current = null;
      }
      const parsed = Number(raw.trim());
      const currentAi = useAppStore.getState().settings.ai;
      const clamped = Number.isFinite(parsed)
        ? Math.max(1, Math.min(50, Math.round(parsed)))
        : currentAi.selectionMinChars;
      setMinCharsDraft(String(clamped));
      if (clamped !== currentAi.selectionMinChars) {
        void updateSettings({
          ai: {
            ...currentAi,
            selectionMinChars: clamped,
          },
        });
      }
    },
    [updateSettings],
  );

  const refreshKeyStatus = useCallback(async () => {
    if (!native) return;
    try {
      const [st, trSt] = await Promise.all([
        api.getAiKeyStatus(),
        api.getTranslatorApiKeyStatus("openai").catch(() => null),
      ]);
      setKeyStatus(st);
      setHasTranslatorOpenAiKey(Boolean(trSt?.hasKey));
    } catch {
      // Keep default status on preview/error.
    }
  }, [native]);

  useEffect(() => {
    void refreshKeyStatus();
  }, [refreshKeyStatus]);

  const saveEndpointConfig = async (nextUrl = baseUrl, nextModel = model) => {
    const cleanUrl = nextUrl.trim() || "https://api.openai.com/v1";
    const cleanModel = nextModel.trim() || "gpt-4o-mini";
    const pendingKey = apiKeyDraft.trim();
    let effectiveHasKey = keyStatus.hasKey;

    if (native && pendingKey) {
      setSavingKey(true);
      try {
        const st = await api.saveAiApiKey(pendingKey);
        setKeyStatus(st);
        setApiKeyDraft("");
        setShowKey(false);
        effectiveHasKey = st.hasKey;
      } catch (err) {
        toast(`保存 API Key 失败: ${String(err)}`, "error");
        return;
      } finally {
        setSavingKey(false);
      }
    }

    const currentTranslator = useAppStore.getState().settings.translator;
    const autoBindTranslator =
      currentTranslator.provider === "mymemory" &&
      (effectiveHasKey || isLocalEndpointUrl(cleanUrl));
    const ok = await updateSettings({
      ai: {
        ...ai,
        baseUrl: cleanUrl,
        model: cleanModel,
      },
      ...(autoBindTranslator
        ? { translator: { ...currentTranslator, provider: "ai", apiKey: "" } }
        : {}),
    });
    if (ok) {
      toast(
        autoBindTranslator
          ? "已保存 AI 配置，快捷翻译已自动切换为全局 AI"
          : pendingKey
            ? "已保存 AI 接口、模型与密钥配置"
            : "已保存 AI 接口配置",
        "success",
      );
    }
  };

  const handleSaveApiKey = async () => {
    if (!native) {
      toast("API Key 安全存储需在桌面端使用", "info");
      return;
    }
    const trimmed = apiKeyDraft.trim();
    if (!trimmed) {
      toast("请输入新的 API Key，或点击「清除」移除现有密钥", "info");
      return;
    }
    setSavingKey(true);
    try {
      const st = await api.saveAiApiKey(trimmed);
      setKeyStatus(st);
      setApiKeyDraft("");
      setShowKey(false);
      // Persist any edited Base URL / Model at the same time and auto-link default MyMemory translator.
      const cleanUrl = baseUrl.trim() || "https://api.openai.com/v1";
      const cleanModel = model.trim() || "gpt-4o-mini";
      const needEndpointSave = cleanUrl !== ai.baseUrl || cleanModel !== ai.model;
      const currentTranslator = useAppStore.getState().settings.translator;
      const autoBindTranslator = currentTranslator.provider === "mymemory";
      if (needEndpointSave || autoBindTranslator) {
        await updateSettings({
          ...(needEndpointSave ? { ai: { ...ai, baseUrl: cleanUrl, model: cleanModel } } : {}),
          ...(autoBindTranslator
            ? { translator: { ...currentTranslator, provider: "ai", apiKey: "" } }
            : {}),
        });
      }
      toast(
        autoBindTranslator
          ? st.storage === "keychain"
            ? "API Key 已加密存入钥匙串，快捷翻译已自动启用全局 AI"
            : "API Key 已保存，快捷翻译已自动启用全局 AI"
          : st.storage === "keychain"
            ? "API Key 已加密存入 macOS 钥匙串"
            : "API Key 已保存到本地独立配置",
        "success",
      );
    } catch (err) {
      toast(`保存 API Key 失败: ${String(err)}`, "error");
    } finally {
      setSavingKey(false);
    }
  };

  const handleClearApiKey = async () => {
    if (!native) return;
    setSavingKey(true);
    try {
      const st = await api.saveAiApiKey("");
      setKeyStatus(st);
      setApiKeyDraft("");
      toast("已清除保存的 API Key", "info");
    } catch (err) {
      toast(`清除失败: ${String(err)}`, "error");
    } finally {
      setSavingKey(false);
    }
  };

  const handleImportFromTranslator = async () => {
    const tr = useAppStore.getState().settings.translator;
    const isOpenAiLike = tr.provider === "openai" || tr.provider === "ollama";
    const importedUrl = isOpenAiLike
      ? (tr.apiUrl || "https://api.openai.com/v1")
          .trim()
          .replace(/\/chat\/completions\/?$/i, "")
      : ai.baseUrl || "https://api.openai.com/v1";
    const importedModel = isOpenAiLike
      ? tr.model?.trim() || "gpt-4o-mini"
      : ai.model || "gpt-4o-mini";
    setBaseUrl(importedUrl);
    setModel(importedModel);
    const ok = await updateSettings({
      ai: {
        ...ai,
        baseUrl: importedUrl,
        model: importedModel,
      },
    });
    if (!ok) return;
    if (native && hasTranslatorOpenAiKey) {
      try {
        const st = await api.importAiKeyFromTranslator();
        setKeyStatus(st);
      } catch (err) {
        toast(`导入翻译 OpenAI API Key 失败: ${String(err)}`, "error");
        return;
      }
    }
    toast("已从翻译工具导入 OpenAI 配置", "success");
  };

  const handleFetchModels = async () => {
    if (!native) {
      toast("拉取模型列表需在桌面端使用", "info");
      return;
    }
    setFetchingModels(true);
    try {
      const ids = await api.fetchAiModels(
        baseUrl.trim(),
        apiKeyDraft.trim() || undefined,
      );
      setModelList(ids);
      if (ids.length === 0) {
        toast("接口返回了空的模型列表", "info");
      } else {
        toast(`已拉取 ${ids.length} 个可用模型`, "success");
      }
    } catch (err) {
      toast(`拉取模型失败: ${String(err)}`, "error");
    } finally {
      setFetchingModels(false);
    }
  };

  const handleTestConnection = async () => {
    if (!native) {
      toast("测试连接需在桌面端使用", "info");
      return;
    }
    setTesting(true);
    setTestResult(null);
    try {
      const res = await api.testAiConnection({
        baseUrl: baseUrl.trim(),
        model: model.trim(),
        apiKeyOverride: apiKeyDraft.trim() || undefined,
      });
      setTestResult(res);
      if (res.ok) {
        toast(`连接成功 (${res.latencyMs} ms)`, "success");
      } else {
        toast(res.error || "连接失败", "error");
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setTestResult({ ok: false, latencyMs: 0, reply: "", error: msg });
      toast(msg, "error");
    } finally {
      setTesting(false);
    }
  };

  const handleOpenDemoPopup = async (demoMode: "bar" | "panel") => {
    if (!native) {
      toast("悬浮划词窗需在桌面端打开（可直接访问 ?window=ai-popup 预览）", "info");
      return;
    }
    try {
      await api.openAiPopupWithText({
        text: "Doraemon 划词分析支持解释、翻译、总结、润色、代码分析与多轮流式追问，兼容所有 OpenAI-compatible 接口。",
        mode: demoMode,
        sourceApp: "示例测试",
      });
    } catch (err) {
      toast(`打开浮窗失败: ${String(err)}`, "error");
    }
  };

  const selectionAppMode: "blacklist" | "whitelist" =
    ai.selectionAppMode === "whitelist" ? "whitelist" : "blacklist";
  const activeAppList =
    selectionAppMode === "whitelist"
      ? ai.selectionAllowedApps ?? []
      : ai.selectionIgnoredApps ?? [];

  const updateActiveAppList = useCallback(
    async (nextList: string[]) => {
      await updateSettings({
        ai:
          selectionAppMode === "whitelist"
            ? { ...ai, selectionAllowedApps: nextList }
            : { ...ai, selectionIgnoredApps: nextList },
      });
    },
    [ai, selectionAppMode, updateSettings],
  );

  const loadSelectableApps = useCallback(async () => {
    if (!native) return;
    const seq = ++appsLoadSeqRef.current;
    setLoadingApps(true);
    try {
      const apps = await api.listSelectableApps();
      if (!mountedRef.current || seq !== appsLoadSeqRef.current) return;
      setInstalledApps(apps);
    } catch (err) {
      if (!mountedRef.current || seq !== appsLoadSeqRef.current) return;
      toast(`读取本机应用列表失败: ${String(err)}`, "error");
    } finally {
      if (mountedRef.current && seq === appsLoadSeqRef.current) {
        setLoadingApps(false);
      }
    }
  }, [native, toast]);

  useEffect(() => {
    if (appPickerOpen && native && installedApps.length === 0 && !loadingApps) {
      void loadSelectableApps();
    }
  }, [appPickerOpen, installedApps.length, loadSelectableApps, loadingApps, native]);

  const appByEntryKey = useMemo(() => {
    const map = new Map<string, SelectableAppInfo>();
    for (const item of installedApps) {
      if (item.bundleId) map.set(item.bundleId.toLowerCase(), item);
      if (item.name) map.set(item.name.toLowerCase(), item);
    }
    return map;
  }, [installedApps]);

  const activeAppSet = useMemo(() => {
    const set = new Set<string>();
    for (const entry of activeAppList) {
      const norm = entry.trim().toLowerCase();
      if (norm) set.add(norm);
    }
    return set;
  }, [activeAppList]);

  const isAppSelected = useCallback(
    (app: SelectableAppInfo) => {
      const bundleLow = app.bundleId.trim().toLowerCase();
      if (bundleLow && activeAppSet.has(bundleLow)) return true;
      const nameLow = app.name.trim().toLowerCase();
      return Boolean(nameLow && activeAppSet.has(nameLow));
    },
    [activeAppSet],
  );

  const handleToggleSelectableApp = async (app: SelectableAppInfo) => {
    const nameLow = app.name.trim().toLowerCase();
    const bundleLow = app.bundleId.trim().toLowerCase();
    const exists = isAppSelected(app);
    if (exists) {
      const next = activeAppList.filter((entry) => {
        const t = entry.trim().toLowerCase();
        return !(
          (bundleLow && t === bundleLow) ||
          (nameLow && t === nameLow)
        );
      });
      await updateActiveAppList(next);
    } else {
      const value = app.bundleId.trim() || app.name.trim();
      if (!value) return;
      await updateActiveAppList([...activeAppList, value]);
    }
  };

  const handleAddCustomApp = async () => {
    const clean = appInput.trim();
    if (!clean) return;
    if (activeAppSet.has(clean.toLowerCase())) {
      setAppInput("");
      return;
    }
    await updateActiveAppList([...activeAppList, clean]);
    setAppInput("");
  };

  const handleRemoveAppEntry = async (target: string) => {
    await updateActiveAppList(activeAppList.filter((a) => a !== target));
  };

  const filteredSelectableApps = useMemo(() => {
    const q = appPickerQuery.trim().toLowerCase();
    if (!q) return installedApps;
    return installedApps.filter(
      (a) =>
        a.name.toLowerCase().includes(q) || a.bundleId.toLowerCase().includes(q),
    );
  }, [appPickerQuery, installedApps]);

  // Lazily load app icons prioritized by current search filter while picker is open; cancel on close/unmount.
  useEffect(() => {
    if (!appPickerOpen || !native || !isMac || filteredSelectableApps.length === 0) return;
    let cancelled = false;
    const missing: string[] = [];
    const seen = new Set<string>();
    for (const app of filteredSelectableApps) {
      const bid = app.bundleId;
      if (!bid || seen.has(bid) || fetchedIconIdsRef.current.has(bid)) continue;
      seen.add(bid);
      missing.push(bid);
      if (missing.length >= 256) break;
    }
    if (missing.length === 0) return;

    void (async () => {
      for (let i = 0; i < missing.length; i += 32) {
        if (cancelled) return;
        const chunk = missing.slice(i, i + 32);
        const icons = await api.getClipboardAppIcons(chunk).catch(() => ({}));
        if (cancelled) return;
        for (const bid of chunk) fetchedIconIdsRef.current.add(bid);
        if (icons && typeof icons === "object" && Object.keys(icons).length > 0) {
          setAppIcons((prev) => ({ ...prev, ...icons }));
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [appPickerOpen, filteredSelectableApps, isMac, native]);

  const endpointDirty = baseUrl.trim() !== ai.baseUrl || model.trim() !== ai.model;
  const hasTranslatorOpenAi = native
    ? hasTranslatorOpenAiKey
    : Boolean(translatorApiKey?.trim());
  const isLocal = isLocalEndpointUrl(baseUrl);
  const shortcutText = formatShortcutDisplay(
    aiAnalyzeShortcut || "CmdOrCtrl+Shift+E",
    isMac,
  );

  return (
    <div className="space-y-4">
      <SectionCard
        title="全局 AI 接口配置（OpenAI 兼容）"
        extra={
          <div className="flex items-center gap-1.5">
            {hasTranslatorOpenAi && (
              <Button size="xs" variant="ghost" onClick={() => void handleImportFromTranslator()}>
                从独立翻译导入
              </Button>
            )}
            <Button
              size="xs"
              variant="secondary"
              disabled={testing}
              onClick={() => void handleTestConnection()}
            >
              {testing ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <Sparkles className="h-3.5 w-3.5" />
              )}
              测试连接
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          <p className="text-[12px] leading-relaxed text-[var(--text-muted)]">
            此处配置为全局 AI 模型，统一供 <strong className="text-[var(--text-primary)]">AI 划词分析</strong>、
            <strong className="text-[var(--text-primary)]">浏览器扩展网页翻译</strong> 与{" "}
            <strong className="text-[var(--text-primary)]">快捷翻译（全局 AI 模式）</strong> 共用，无需重复配置。
          </p>
          {/* Quick endpoint presets */}
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11.5px] text-[var(--text-muted)]">快捷预设:</span>
            {AI_ENDPOINT_PRESETS.map((preset) => {
              const active =
                baseUrl.trim().replace(/\/+$/, "").toLowerCase() ===
                preset.baseUrl.toLowerCase();
              return (
                <button
                  key={preset.label}
                  type="button"
                  title={preset.hint}
                  onClick={() => {
                    setBaseUrl(preset.baseUrl);
                    setModel(preset.defaultModel);
                    setModelList([]);
                    setTestResult(null);
                  }}
                  className={`inline-flex h-7 cursor-pointer items-center rounded-full border px-3 text-[11.5px] font-medium transition-colors ${
                    active
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          {/* Base URL */}
          <div className="space-y-1.5">
            <label className="block text-[12.5px] font-medium text-[var(--text-primary)]">
              Base URL
            </label>
            <input
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
              支持填写{" "}
              <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                .../v1
              </code>{" "}
              或完整{" "}
              <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                .../v1/chat/completions
              </code>
              ，后端会自动规范化；本机{" "}
              <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                127.0.0.1 / localhost
              </code>
              （如 Ollama 或本地代理）允许留空 API Key。
            </p>
          </div>

          {/* Model */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[12.5px] font-medium text-[var(--text-primary)]">
                模型名称 (Model)
              </label>
              <Button
                size="xs"
                variant="ghost"
                disabled={fetchingModels}
                onClick={() => void handleFetchModels()}
              >
                {fetchingModels ? (
                  <Loader2 className="h-3 w-3 animate-spin" />
                ) : (
                  <RefreshCw className="h-3 w-3" />
                )}
                拉取模型列表
              </Button>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <input
                type="text"
                value={model}
                onChange={(e) => setModel(e.target.value)}
                placeholder="gpt-4o-mini"
                className="h-8 min-w-[200px] flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
              {modelList.length > 0 && (
                <select
                  value={modelList.includes(model) ? model : ""}
                  onChange={(e) => {
                    if (e.target.value) setModel(e.target.value);
                  }}
                  className="h-8 max-w-[240px] rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 font-mono text-[12px] text-[var(--text-primary)]"
                >
                  <option value="">选择已拉取模型 ({modelList.length})</option>
                  {modelList.map((id) => (
                    <option key={id} value={id}>
                      {id}
                    </option>
                  ))}
                </select>
              )}
              <Button
                size="sm"
                variant={endpointDirty ? "primary" : "secondary"}
                onClick={() => void saveEndpointConfig()}
              >
                保存地址与模型
              </Button>
            </div>
          </div>

          {/* API Key stored independently in Keychain */}
          <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  API Key
                </span>
                {keyStatus.hasKey ? (
                  <Badge tone="green" className="gap-1">
                    <ShieldCheck className="h-3 w-3" />
                    已配置 ({keyStatus.masked})
                  </Badge>
                ) : isLocal ? (
                  <Badge tone="blue">本地接口可留空</Badge>
                ) : (
                  <Badge tone="amber">未配置</Badge>
                )}
              </div>
              <Badge tone="neutral">
                {keyStatus.storage === "keychain" ? "macOS 钥匙串加密" : "独立本地存储"}
              </Badge>
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="relative min-w-[220px] flex-1">
                <input
                  type={showKey ? "text" : "password"}
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  placeholder={keyStatus.hasKey ? "输入新密钥以覆盖现有 Key…" : "sk-..."}
                  autoComplete="off"
                  spellCheck={false}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 pr-9 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  className="absolute top-1/2 right-1.5 inline-flex h-6 w-6 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              <Button
                size="sm"
                variant="primary"
                disabled={savingKey || !apiKeyDraft.trim()}
                onClick={() => void handleSaveApiKey()}
              >
                {savingKey ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "保存密钥"}
              </Button>
              {keyStatus.hasKey && (
                <Button
                  size="sm"
                  variant="ghost"
                  disabled={savingKey}
                  onClick={() => void handleClearApiKey()}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  清除
                </Button>
              )}
            </div>
            <p className="text-[11px] leading-relaxed text-[var(--text-muted)]">
              API Key 与常规配置完全隔离，不会写入明文设置 JSON，也不会随「数据与备份」导出。
            </p>
          </div>

          {/* Connection test feedback */}
          {testResult && (
            <AlertBanner tone={testResult.ok ? "success" : "error"}>
              <div className="min-w-0 break-all">
                {testResult.ok ? (
                  <span>
                    连接正常 · 耗时 <strong className="font-mono">{testResult.latencyMs} ms</strong>
                    {testResult.reply ? ` · 返回「${testResult.reply}」` : ""}
                  </span>
                ) : (
                  <span>{testResult.error || "连接失败"}</span>
                )}
              </div>
            </AlertBanner>
          )}
        </div>
      </SectionCard>

      <SectionCard
        title="划词唤起与防误触"
        extra={
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="secondary" onClick={() => void handleOpenDemoPopup("bar")}>
              预览迷你浮条
            </Button>
            <Button size="xs" variant="secondary" onClick={() => void handleOpenDemoPopup("panel")}>
              预览分析面板
            </Button>
          </div>
        }
      >
        <div className="space-y-4">
          {isMac && accessibilityStatus === "denied" && (
            <AlertBanner
              tone="warning"
              action={
                <Button size="xs" variant="secondary" onClick={onOpenAccessibility}>
                  前往权限设置
                  <ArrowRight className="h-3 w-3" />
                </Button>
              }
            >
              macOS 全局划词取词与自动粘贴需要「辅助功能」权限
            </AlertBanner>
          )}

          <div className="divide-y divide-[var(--border-subtle)]">
            <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">
                  鼠标划词松手自动弹出迷你浮条
                </div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  在其他应用中拖选文本或双击/三击选词后，在光标上方弹出不抢焦点的快捷浮条；点击空白/滚动/打字自动收起。全局快捷键当前为{" "}
                  <kbd className="rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    {shortcutText}
                  </kbd>
                  （可在「全局快捷键」标签修改）。
                </div>
              </div>
              <Toggle
                label="鼠标划词自动弹出迷你浮条"
                checked={ai.selectionEnabled}
                onChange={(checked) =>
                  void updateSettings({ ai: { ...ai, selectionEnabled: checked } })
                }
              />
            </div>

            <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">
                  AX 不可用时启用静默 ⌘C 取词回退
                </div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  兼容 Chrome / VS Code / Electron 等未暴露 Accessibility 选中文本的应用；自动快照并还原原剪贴板，且不会污染剪贴板历史，自动跳过密码框、浏览器地址栏/工具栏、表单输入框与窗口拖拽。
                </div>
              </div>
              <Toggle
                label="启用静默 Cmd+C 取词回退"
                checked={ai.selectionUseCmdCFallback}
                onChange={(checked) =>
                  void updateSettings({ ai: { ...ai, selectionUseCmdCFallback: checked } })
                }
              />
            </div>

            <div className="flex flex-wrap items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">
                  自动弹出最小字符数
                </div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  选中文本去除首尾空白后少于该字数时，不自动弹出迷你浮条（快捷键唤起不受限制）。
                </div>
              </div>
              <input
                type="number"
                min={1}
                max={50}
                value={minCharsDraft}
                onChange={(e) => {
                  const raw = e.target.value;
                  setMinCharsDraft(raw);
                  if (minCharsTimerRef.current !== null) {
                    window.clearTimeout(minCharsTimerRef.current);
                  }
                  minCharsTimerRef.current = window.setTimeout(() => {
                    commitMinChars(raw);
                  }, 400);
                }}
                onBlur={() => commitMinChars(minCharsDraft)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitMinChars(minCharsDraft);
                    e.currentTarget.blur();
                  }
                }}
                className="h-8 w-20 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 text-center font-mono text-[12px] text-[var(--text-primary)] tabular-nums"
              />
            </div>

            {/* Selection App Scope Rules (Blacklist / Whitelist + Native App Picker) */}
            <div className="space-y-3 py-3.5 first:pt-0 last:pb-0">
              <div className="flex flex-wrap items-start justify-between gap-2.5">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    划词生效应用规则
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                    可切换「全部生效并排除指定应用（黑名单）」或「仅在指定应用生效（白名单）」，支持直接勾选本机运行中/已安装应用。
                  </div>
                </div>
                <SegmentedControl
                  size="sm"
                  ariaLabel="划词生效应用规则"
                  value={selectionAppMode}
                  onChange={(mode) =>
                    void updateSettings({
                      ai: { ...ai, selectionAppMode: mode },
                    })
                  }
                  options={[
                    { value: "blacklist", label: "排除指定应用" },
                    { value: "whitelist", label: "仅指定应用生效" },
                  ]}
                />
              </div>

              {selectionAppMode === "whitelist" && activeAppList.length === 0 && (
                <AlertBanner tone="warning">
                  当前白名单为空，鼠标划词不会在任何应用中自动弹出浮条；请从下方选择或手动添加需要启用的应用。
                </AlertBanner>
              )}

              <div className="space-y-1.5">
                <div className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                  {selectionAppMode === "whitelist"
                    ? `已启用划词的应用 (${activeAppList.length})`
                    : `已忽略的应用（不自动弹出，${activeAppList.length}）`}
                </div>
                {activeAppList.length === 0 ? (
                  <div className="rounded-lg border border-dashed border-[var(--border-color)] bg-[var(--bg-subtle)]/50 px-3 py-2.5 text-[11.5px] text-[var(--text-muted)]">
                    {selectionAppMode === "whitelist"
                      ? "尚未添加生效应用"
                      : "当前未忽略任何应用"}
                  </div>
                ) : (
                  <div className="flex flex-wrap items-center gap-1.5">
                    {activeAppList.map((entry) => {
                      const matched = appByEntryKey.get(entry.toLowerCase());
                      const iconSrc = matched?.bundleId
                        ? appIcons[matched.bundleId]
                        : appIcons[entry];
                      const label = matched?.name || entry;
                      const showSub = matched?.bundleId && matched.name !== entry;
                      return (
                        <span
                          key={entry}
                          title={matched?.bundleId ? `${matched.name} (${matched.bundleId})` : entry}
                          className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 text-[11.5px] text-[var(--text-secondary)]"
                        >
                          {iconSrc ? (
                            <img src={iconSrc} alt="" className="h-3.5 w-3.5 shrink-0 rounded-sm" />
                          ) : (
                            <AppWindow className="h-3 w-3 shrink-0 opacity-60" />
                          )}
                          <span className="max-w-[160px] truncate text-[var(--text-primary)]">
                            {label}
                          </span>
                          {showSub && (
                            <span className="max-w-[120px] truncate font-mono text-[10px] opacity-60">
                              {matched.bundleId}
                            </span>
                          )}
                          <button
                            type="button"
                            aria-label={`移除 ${label}`}
                            onClick={() => void handleRemoveAppEntry(entry)}
                            className="inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                          >
                            <X className="h-3 w-3" />
                          </button>
                        </span>
                      );
                    })}
                  </div>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {native && isMac && (
                  <Button
                    size="sm"
                    variant={appPickerOpen ? "primary" : "secondary"}
                    onClick={() => setAppPickerOpen((v) => !v)}
                  >
                    <AppWindow className="h-3.5 w-3.5" />
                    从本机应用选择
                  </Button>
                )}
                <input
                  type="text"
                  value={appInput}
                  onChange={(e) => setAppInput(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      void handleAddCustomApp();
                    }
                  }}
                  placeholder={
                    selectionAppMode === "whitelist"
                      ? "手动输入应用名或 Bundle ID，如 Chrome、Safari"
                      : "手动输入应用名或 Bundle ID，如 Figma"
                  }
                  className="h-8 min-w-[200px] max-w-sm flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <Button size="sm" variant="secondary" onClick={() => void handleAddCustomApp()}>
                  <Plus className="h-3.5 w-3.5" />
                  添加
                </Button>
              </div>

              <SideDrawer
                open={appPickerOpen && native && isMac}
                onClose={() => setAppPickerOpen(false)}
                title="从本机应用选择"
                description={
                  selectionAppMode === "whitelist"
                    ? "勾选允许触发 AI 划词浮窗的 macOS 应用"
                    : "勾选忽略 AI 划词浮窗的 macOS 应用"
                }
                icon={<AppWindow className="h-4 w-4" />}
                width="md"
                headerExtra={
                  <Button
                    size="xs"
                    variant="ghost"
                    disabled={loadingApps}
                    onClick={() => void loadSelectableApps()}
                  >
                    {loadingApps ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3 w-3" />
                    )}
                    刷新
                  </Button>
                }
                footer={
                  <Button size="sm" variant="primary" onClick={() => setAppPickerOpen(false)}>
                    完成
                  </Button>
                }
              >
                {appPickerOpen && native && isMac && (
                  <div className="space-y-3">
                    <SearchInput
                      value={appPickerQuery}
                      onChange={setAppPickerQuery}
                      placeholder="搜索本机已安装或运行中的应用…"
                      ariaLabel="搜索本机已安装或运行中的应用"
                    />

                    {loadingApps && installedApps.length === 0 ? (
                      <div className="flex items-center justify-center gap-2 py-12 text-[12px] text-[var(--text-muted)]">
                        <Loader2 className="h-4 w-4 animate-spin" />
                        正在读取本机应用列表…
                      </div>
                    ) : filteredSelectableApps.length === 0 ? (
                      <div className="py-10 text-center text-[12px] text-[var(--text-muted)]">
                        未找到匹配的应用
                      </div>
                    ) : (
                      <div className="space-y-1.5">
                        {filteredSelectableApps.map((app) => {
                          const selected = isAppSelected(app);
                          const iconSrc = app.bundleId ? appIcons[app.bundleId] : undefined;
                          return (
                            <button
                              key={`${app.bundleId || app.name}`}
                              type="button"
                              onClick={() => void handleToggleSelectableApp(app)}
                              className={`flex w-full cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition-colors ${
                                selected
                                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                                  : "border-[var(--border-color)] bg-[var(--bg-subtle)]/50 hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                              }`}
                            >
                              <div className="flex min-w-0 items-center gap-2.5">
                                {iconSrc ? (
                                  <img
                                    src={iconSrc}
                                    alt=""
                                    className="h-6 w-6 shrink-0 rounded-md"
                                  />
                                ) : (
                                  <div className="flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-muted)]">
                                    <AppWindow className="h-3.5 w-3.5" />
                                  </div>
                                )}
                                <div className="min-w-0">
                                  <div className="flex items-center gap-1.5">
                                    <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                      {app.name}
                                    </span>
                                    {app.running && (
                                      <span
                                        title="当前运行中"
                                        className="inline-block h-1.5 w-1.5 shrink-0 rounded-full bg-emerald-500"
                                      />
                                    )}
                                  </div>
                                  {app.bundleId && (
                                    <div className="truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                                      {app.bundleId}
                                    </div>
                                  )}
                                </div>
                              </div>
                              <span
                                className={`flex h-4 w-4 shrink-0 items-center justify-center rounded-[5px] border transition-colors ${
                                  selected
                                    ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                                    : "border-[var(--border-color)] bg-[var(--bg-surface)]"
                                }`}
                              >
                                {selected && <Check className="h-3 w-3" />}
                              </span>
                            </button>
                          );
                        })}
                      </div>
                    )}
                  </div>
                )}
              </SideDrawer>
            </div>
          </div>
        </div>
      </SectionCard>
    </div>
  );
}
