import React, { useCallback, useEffect, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  Eye,
  EyeOff,
  KeyRound,
  Loader2,
  Plus,
  RefreshCw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { Badge, Button, SectionCard } from "@/components/ui";
import { AI_ENDPOINT_PRESETS } from "@/lib/aiPresets";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { AiKeyStatus, AiTestResult } from "@/types/tools";

function AiToggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors ${
        checked ? "bg-[var(--accent)]" : "bg-black/15 dark:bg-white/18"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  );
}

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
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const toast = useAppStore((s) => s.toast);

  const ai = settings.ai;
  const [baseUrl, setBaseUrl] = useState(ai.baseUrl);
  const [model, setModel] = useState(ai.model);
  const [apiKeyDraft, setApiKeyDraft] = useState("");
  const [showKey, setShowKey] = useState(false);
  const [keyStatus, setKeyStatus] = useState<AiKeyStatus>({
    hasKey: false,
    masked: "",
    storage: isMac ? "keychain" : "local",
  });
  const [hasTranslatorOpenAiKey, setHasTranslatorOpenAiKey] = useState(false);
  const [savingKey, setSavingKey] = useState(false);
  const [fetchingModels, setFetchingModels] = useState(false);
  const [modelList, setModelList] = useState<string[]>([]);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<AiTestResult | null>(null);
  const [ignoredInput, setIgnoredInput] = useState("");

  useEffect(() => {
    setBaseUrl(ai.baseUrl);
    setModel(ai.model);
  }, [ai.baseUrl, ai.model]);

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
    await updateSettings({
      ai: {
        ...ai,
        baseUrl: cleanUrl,
        model: cleanModel,
      },
    });
    toast("已保存 AI 接口配置", "success");
  };

  const handleSaveApiKey = async () => {
    if (!native) {
      toast("API Key 钥匙串存储需在桌面端使用", "info");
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
      toast(
        st.storage === "keychain"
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
    const tr = settings.translator;
    const importedUrl = (tr.apiUrl || "https://api.openai.com/v1")
      .trim()
      .replace(/\/chat\/completions\/?$/i, "");
    const importedModel = tr.model?.trim() || "gpt-4o-mini";
    setBaseUrl(importedUrl);
    setModel(importedModel);
    await updateSettings({
      ai: {
        ...ai,
        baseUrl: importedUrl,
        model: importedModel,
      },
    });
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

  const handleAddIgnoredApp = async () => {
    const clean = ignoredInput.trim();
    if (!clean) return;
    if (ai.selectionIgnoredApps.some((a) => a.toLowerCase() === clean.toLowerCase())) {
      setIgnoredInput("");
      return;
    }
    await updateSettings({
      ai: {
        ...ai,
        selectionIgnoredApps: [...ai.selectionIgnoredApps, clean],
      },
    });
    setIgnoredInput("");
  };

  const handleRemoveIgnoredApp = async (target: string) => {
    await updateSettings({
      ai: {
        ...ai,
        selectionIgnoredApps: ai.selectionIgnoredApps.filter((a) => a !== target),
      },
    });
  };

  const endpointDirty = baseUrl.trim() !== ai.baseUrl || model.trim() !== ai.model;
  const hasTranslatorOpenAi = native
    ? hasTranslatorOpenAiKey
    : Boolean(settings.translator.apiKey?.trim());
  const isLocal =
    /^https?:\/\/(127\.0\.0\.1|localhost|\[::1\])(?::\d+)?/i.test(baseUrl.trim());
  const shortcutText = settings.shortcuts.ai_analyze || "CmdOrCtrl+Shift+E";

  return (
    <div className="space-y-4">
      <SectionCard
        title="OpenAI 兼容接口（极简配置）"
        extra={
          <div className="flex items-center gap-1.5">
            {hasTranslatorOpenAi && (
              <Button size="xs" variant="ghost" onClick={() => void handleImportFromTranslator()}>
                从翻译设置导入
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
                  className={`cursor-pointer rounded-full border px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--cindy-border-strong)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          {/* Base URL */}
          <div className="space-y-1.5">
            <label className="block text-[12px] font-medium text-[var(--text-primary)]">
              Base URL
            </label>
            <input
              type="url"
              value={baseUrl}
              onChange={(e) => setBaseUrl(e.target.value)}
              placeholder="https://api.openai.com/v1"
              className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[12px] text-[var(--text-primary)]"
            />
            <p className="text-[11px] text-[var(--text-muted)]">
              支持填写 <code className="font-mono">.../v1</code> 或完整{" "}
              <code className="font-mono">.../v1/chat/completions</code>，后端会自动规范化；本机{" "}
              <code className="font-mono">127.0.0.1 / localhost</code>（如 Ollama 或本地代理）允许留空 API Key。
            </p>
          </div>

          {/* Model */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between gap-2">
              <label className="text-[12px] font-medium text-[var(--text-primary)]">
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
                className="min-w-[200px] flex-1 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[12px] text-[var(--text-primary)]"
              />
              {modelList.length > 0 && (
                <select
                  value={modelList.includes(model) ? model : ""}
                  onChange={(e) => {
                    if (e.target.value) setModel(e.target.value);
                  }}
                  className="max-w-[240px] rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-2 font-mono text-[12px] text-[var(--text-primary)]"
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
                variant={endpointDirty ? "primary" : "secondary"}
                onClick={() => void saveEndpointConfig()}
              >
                保存地址与模型
              </Button>
            </div>
          </div>

          {/* API Key stored independently in Keychain */}
          <div className="space-y-1.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)] p-3.5">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <KeyRound className="h-3.5 w-3.5 text-[var(--text-secondary)]" />
                <span className="text-[12px] font-medium text-[var(--text-primary)]">API Key</span>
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

            <div className="mt-2 flex flex-wrap items-center gap-2">
              <div className="relative min-w-[220px] flex-1">
                <input
                  type={showKey ? "text" : "password"}
                  value={apiKeyDraft}
                  onChange={(e) => setApiKeyDraft(e.target.value)}
                  placeholder={keyStatus.hasKey ? "输入新密钥以覆盖现有 Key…" : "sk-..."}
                  autoComplete="off"
                  spellCheck={false}
                  className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-2 pr-9 font-mono text-[12px] text-[var(--text-primary)]"
                />
                <button
                  type="button"
                  onClick={() => setShowKey((v) => !v)}
                  aria-label={showKey ? "隐藏 API Key" : "显示 API Key"}
                  className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  {showKey ? <EyeOff className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
                </button>
              </div>
              <Button
                variant="primary"
                disabled={savingKey || !apiKeyDraft.trim()}
                onClick={() => void handleSaveApiKey()}
              >
                {savingKey ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : "保存密钥"}
              </Button>
              {keyStatus.hasKey && (
                <Button
                  variant="ghost"
                  disabled={savingKey}
                  onClick={() => void handleClearApiKey()}
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  清除
                </Button>
              )}
            </div>
            <p className="text-[11px] text-[var(--text-muted)]">
              API Key 与常规配置完全隔离，不会写入明文设置 JSON，也不会随「数据与备份」导出。
            </p>
          </div>

          {/* Connection test feedback */}
          {testResult && (
            <div
              className={`flex items-start gap-2 rounded-xl border px-3.5 py-2.5 text-[12px] ${
                testResult.ok
                  ? "border-emerald-500/30 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300"
                  : "border-rose-500/30 bg-rose-500/10 text-rose-700 dark:text-rose-300"
              }`}
            >
              {testResult.ok ? (
                <CheckCircle2 className="mt-0.5 h-4 w-4 shrink-0" />
              ) : (
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
              )}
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
            </div>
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
            <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-800 dark:text-amber-300">
              <span className="flex items-center gap-2">
                <ShieldAlert className="h-4 w-4 shrink-0" />
                macOS 全局划词取词与自动粘贴需要「辅助功能」权限
              </span>
              <Button size="xs" variant="secondary" onClick={onOpenAccessibility}>
                前往权限设置
                <ArrowRight className="h-3 w-3" />
              </Button>
            </div>
          )}

          <div className="flex items-center justify-between gap-4">
            <div>
              <div className="text-[13px] font-medium text-[var(--text-primary)]">
                鼠标划词松手自动弹出迷你浮条
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                在其他应用中拖选文本或双击/三击选词后，在光标上方弹出不抢焦点的快捷浮条；点击空白/滚动/打字自动收起。全局快捷键当前为{" "}
                <code className="font-mono text-[var(--text-secondary)]">{shortcutText}</code>（可在「全局快捷键」标签修改）。
              </div>
            </div>
            <AiToggle
              label="鼠标划词自动弹出迷你浮条"
              checked={ai.selectionEnabled}
              onChange={(checked) =>
                void updateSettings({ ai: { ...ai, selectionEnabled: checked } })
              }
            />
          </div>

          <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3.5">
            <div>
              <div className="text-[13px] font-medium text-[var(--text-primary)]">
                AX 不可用时启用静默 ⌘C 取词回退
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                兼容 Chrome / VS Code / Electron 等未暴露 Accessibility 选中文本的应用；自动快照并还原原剪贴板，且不会污染剪贴板历史，自动跳过密码框与窗口拖拽。
              </div>
            </div>
            <AiToggle
              label="启用静默 Cmd+C 取词回退"
              checked={ai.selectionUseCmdCFallback}
              onChange={(checked) =>
                void updateSettings({ ai: { ...ai, selectionUseCmdCFallback: checked } })
              }
            />
          </div>

          <div className="flex flex-wrap items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3.5">
            <div>
              <div className="text-[13px] font-medium text-[var(--text-primary)]">
                自动弹出最小字符数
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                选中文本去除首尾空白后少于该字数时，不自动弹出迷你浮条（快捷键唤起不受限制）。
              </div>
            </div>
            <input
              type="number"
              min={1}
              max={50}
              value={ai.selectionMinChars}
              onChange={(e) => {
                const v = Number(e.target.value);
                if (Number.isFinite(v)) {
                  void updateSettings({
                    ai: {
                      ...ai,
                      selectionMinChars: Math.max(1, Math.min(50, Math.round(v))),
                    },
                  });
                }
              }}
              className="w-20 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 text-center font-mono text-[12px] text-[var(--text-primary)]"
            />
          </div>

          {/* Ignored apps */}
          <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3.5">
            <div>
              <div className="text-[13px] font-medium text-[var(--text-primary)]">
                忽略应用（不自动弹出浮条）
              </div>
              <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                默认屏蔽常见密码管理器；也可按需加入 Figma、Photoshop、游戏等频繁拖拽画布的应用名或 Bundle ID。
              </div>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {ai.selectionIgnoredApps.map((appName) => (
                <span
                  key={appName}
                  className="inline-flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11.5px] text-[var(--text-secondary)]"
                >
                  <span>{appName}</span>
                  <button
                    type="button"
                    aria-label={`移除 ${appName}`}
                    onClick={() => void handleRemoveIgnoredApp(appName)}
                    className="cursor-pointer opacity-60 hover:opacity-100"
                  >
                    <X className="h-3 w-3" />
                  </button>
                </span>
              ))}
            </div>
            <div className="flex items-center gap-2">
              <input
                type="text"
                value={ignoredInput}
                onChange={(e) => setIgnoredInput(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    void handleAddIgnoredApp();
                  }
                }}
                placeholder="输入应用名或 Bundle ID，如 Figma"
                className="max-w-xs flex-1 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[12px] text-[var(--text-primary)]"
              />
              <Button size="sm" variant="secondary" onClick={() => void handleAddIgnoredApp()}>
                <Plus className="h-3.5 w-3.5" />
                添加
              </Button>
            </div>
          </div>
        </div>
      </SectionCard>
    </div>
  );
}
