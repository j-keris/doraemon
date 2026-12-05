import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Keyboard,
  Monitor,
  Moon,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sun,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ToolIcon } from "@/components/ToolIcon";
import { Badge, Button, SectionCard, ToolShell } from "@/components/ui";
import { api, copyText, isTauri, revealInFileManager } from "@/lib/tauri";
import { CATEGORY_LABELS, CATEGORY_ORDER, TOOL_REGISTRY } from "@/lib/toolRegistry";
import { useAppStore } from "@/store/useAppStore";
import { DEFAULT_SETTINGS, type AppSettings, type ToolCategory } from "@/types/tools";

type SettingsTab = "general" | "shortcuts" | "clipboard" | "modules" | "permissions" | "backup";

const SHORTCUT_ITEMS: Array<{ key: string; label: string; desc: string }> = [
  { key: "palette", label: "全局命令面板", desc: "呼出 / 隐藏悬浮 Spotlight 搜索框" },
  { key: "screenshot", label: "区域截图与标注", desc: "打开全屏截图遮罩并框选" },
  { key: "color_picker", label: "屏幕取色器", desc: "启动像素放大镜吸管取色" },
  { key: "ocr", label: "截图 OCR 识字", desc: "框选区域离线提取文字" },
  { key: "pin_clipboard", label: "贴图剪贴板图片", desc: "将剪贴板图片置顶悬浮在屏幕" },
  { key: "win_left", label: "窗口左半屏", desc: "将当前活动窗口贴靠左半边" },
  { key: "win_right", label: "窗口右半屏", desc: "将当前活动窗口贴靠右半边" },
  { key: "win_max", label: "窗口最大化", desc: "将当前活动窗口铺满工作区" },
  { key: "win_center", label: "窗口居中", desc: "将当前活动窗口居中摆放" },
];

const SPECIAL_KEY_MAP: Record<string, string> = {
  " ": "Space",
  ArrowUp: "Up",
  ArrowDown: "Down",
  ArrowLeft: "Left",
  ArrowRight: "Right",
  Enter: "Enter",
  Tab: "Tab",
  Home: "Home",
  End: "End",
  PageUp: "PageUp",
  PageDown: "PageDown",
  Delete: "Delete",
  Insert: "Insert",
};

function eventToAccelerator(e: React.KeyboardEvent): string | null {
  const key = e.key;
  if (["Control", "Shift", "Alt", "Meta"].includes(key)) return null;
  const parts: string[] = [];
  if (e.metaKey) parts.push("CmdOrCtrl");
  if (e.ctrlKey && !e.metaKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;

  let normalized = SPECIAL_KEY_MAP[key];
  if (!normalized) {
    if (/^F\d{1,2}$/i.test(key)) normalized = key.toUpperCase();
    else if (key.length === 1 && /[a-zA-Z0-9]/.test(key)) normalized = key.toUpperCase();
    else if (e.code.startsWith("Key")) normalized = e.code.slice(3).toUpperCase();
    else if (e.code.startsWith("Digit")) normalized = e.code.slice(5);
    else normalized = key;
  }
  parts.push(normalized);
  return parts.join("+");
}

function Toggle({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors ${
        checked ? "bg-[var(--accent)]" : "bg-zinc-300 dark:bg-zinc-600"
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

function permBadge(status: string) {
  switch (status) {
    case "granted":
      return (
        <Badge tone="green" className="gap-1">
          <CheckCircle2 className="h-3 w-3" />
          已授权
        </Badge>
      );
    case "denied":
      return (
        <Badge tone="red" className="gap-1">
          <ShieldAlert className="h-3 w-3" />
          未授权
        </Badge>
      );
    case "not_required":
      return <Badge tone="neutral">无需授权</Badge>;
    default:
      return <Badge tone="amber">待确认</Badge>;
  }
}

export default function SettingsTool() {
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const platformInfo = useAppStore((s) => s.platformInfo);
  const refreshPlatformInfo = useAppStore((s) => s.refreshPlatformInfo);
  const toast = useAppStore((s) => s.toast);

  const [tab, setTab] = useState<SettingsTab>("general");
  const [recordingKey, setRecordingKey] = useState<string | null>(null);
  const [newAppTag, setNewAppTag] = useState("");
  const [keepPinnedOnClear, setKeepPinnedOnClear] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const [notifStatus, setNotifStatus] = useState<string>("unknown");
  const [refreshingPerms, setRefreshingPerms] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const checkNotifPermission = useCallback(async () => {
    try {
      if (isTauri()) {
        const mod = await import("@tauri-apps/plugin-notification");
        const granted = await mod.isPermissionGranted();
        setNotifStatus(granted ? "granted" : "unknown");
      } else if (typeof Notification !== "undefined") {
        setNotifStatus(
          Notification.permission === "granted"
            ? "granted"
            : Notification.permission === "denied"
              ? "denied"
              : "unknown",
        );
      } else {
        setNotifStatus("not_required");
      }
    } catch {
      setNotifStatus("unknown");
    }
  }, []);

  useEffect(() => {
    void checkNotifPermission();
  }, [checkNotifPermission]);

  const handleRefreshPerms = async () => {
    setRefreshingPerms(true);
    await Promise.all([refreshPlatformInfo(), checkNotifPermission()]);
    setRefreshingPerms(false);
    toast("权限状态已刷新", "info");
  };

  const handleToggleLaunchAtLogin = async (next: boolean) => {
    await updateSettings({ launchAtLogin: next });
    if (isTauri()) {
      try {
        const autostart = await import("@tauri-apps/plugin-autostart");
        if (next) await autostart.enable();
        else await autostart.disable();
      } catch {
        // backend save_settings may also manage autostart; keep graceful
      }
    }
  };

  const handleAddIgnoredApp = () => {
    const trimmed = newAppTag.trim();
    if (!trimmed) return;
    if (settings.clipboardIgnoredApps.includes(trimmed)) {
      toast("该应用已在忽略列表中", "info");
      return;
    }
    void updateSettings({
      clipboardIgnoredApps: [...settings.clipboardIgnoredApps, trimmed],
    });
    setNewAppTag("");
  };

  const handleRemoveIgnoredApp = (app: string) => {
    void updateSettings({
      clipboardIgnoredApps: settings.clipboardIgnoredApps.filter((a) => a !== app),
    });
  };

  const disabledSet = useMemo(() => new Set(settings.disabledTools), [settings.disabledTools]);
  const enabledCount = TOOL_REGISTRY.length - disabledSet.size;

  const toggleToolEnabled = (toolId: string) => {
    const next = new Set(settings.disabledTools);
    if (next.has(toolId)) next.delete(toolId);
    else next.add(toolId);
    void updateSettings({ disabledTools: Array.from(next) });
  };

  const setCategoryEnabled = (cat: ToolCategory, enabled: boolean) => {
    const catIds = TOOL_REGISTRY.filter((t) => t.category === cat).map((t) => t.id);
    const next = new Set(settings.disabledTools);
    for (const id of catIds) {
      if (enabled) next.delete(id);
      else next.add(id);
    }
    void updateSettings({ disabledTools: Array.from(next) });
  };

  const buildBackupJson = async (): Promise<string> => {
    if (isTauri()) return api.exportAppData();
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        settings,
        snippets: JSON.parse(localStorage.getItem("doraemon.snippets.v1") || "[]"),
        stickyNotes: JSON.parse(localStorage.getItem("doraemon.sticky_notes.v1") || "[]"),
      },
      null,
      2,
    );
  };

  const handleExport = async () => {
    try {
      const json = await buildBackupJson();
      // shortcut: uses Blob download because tauri.ts does not expose a save_text_file IPC yet; upgrade when adding native text-file save command
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = `doraemon-backup-${new Date().toISOString().slice(0, 10)}.json`;
      a.click();
      URL.revokeObjectURL(url);
      toast("备份 JSON 已下载", "success");
    } catch (e) {
      toast(`导出失败: ${String(e)}`, "error");
    }
  };

  const handleCopyBackup = async () => {
    try {
      const json = await buildBackupJson();
      await copyText(json);
      toast("备份 JSON 已复制到剪贴板", "success");
    } catch (e) {
      toast(`复制备份失败: ${String(e)}`, "error");
    }
  };

  const handleImportFile = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const text = await file.text();
      const parsed = JSON.parse(text);
      if (isTauri()) {
        await api.importAppData(text);
        await useAppStore.getState().loadBootstrap();
      } else {
        if (parsed.settings) await updateSettings(parsed.settings);
        if (Array.isArray(parsed.snippets)) {
          localStorage.setItem("doraemon.snippets.v1", JSON.stringify(parsed.snippets));
        }
        if (Array.isArray(parsed.stickyNotes)) {
          localStorage.setItem("doraemon.sticky_notes.v1", JSON.stringify(parsed.stickyNotes));
        }
      }
      toast("数据导入成功", "success");
    } catch (err) {
      toast(`导入失败（请确认 JSON 格式有效）: ${String(err)}`, "error");
    }
  };

  const handleClearClipboard = async () => {
    try {
      if (isTauri()) {
        const removed = await api.clearClipboardHistory(keepPinnedOnClear);
        toast(`已清空 ${removed} 条剪贴板记录`, "success");
      } else {
        toast("浏览器预览模式已重置剪贴板演示记录", "info");
      }
    } catch (e) {
      toast(`清空失败: ${String(e)}`, "error");
    } finally {
      setConfirmClear(false);
    }
  };

  const TABS: Array<{ id: SettingsTab; label: string }> = [
    { id: "general", label: "外观与常规" },
    { id: "shortcuts", label: "全局快捷键" },
    { id: "clipboard", label: "剪贴板" },
    { id: "modules", label: `模块管理 (${enabledCount}/${TOOL_REGISTRY.length})` },
    { id: "permissions", label: "系统权限" },
    { id: "backup", label: "数据与备份" },
  ];

  const themeOptions: Array<{
    value: AppSettings["theme"];
    label: string;
    desc: string;
    icon: React.ComponentType<{ className?: string }>;
  }> = [
    { value: "system", label: "跟随系统", desc: "自动适配 macOS 外观", icon: Monitor },
    { value: "light", label: "浅色模式", desc: "清爽明亮日间配色", icon: Sun },
    { value: "dark", label: "深色模式", desc: "柔和低眩光夜间配色", icon: Moon },
  ];

  return (
    <ToolShell
      title="偏好设置"
      description="主题外观、开机自启、全局快捷键、工具模块开关、macOS 权限与数据备份"
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        {/* Segmented pill nav */}
        <div className="flex flex-wrap items-center gap-1 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-1">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setTab(item.id);
                setRecordingKey(null);
              }}
              className={`rounded-lg px-3 py-1.5 text-[12px] font-medium transition-colors ${
                tab === item.id
                  ? "bg-[var(--accent)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
              }`}
            >
              {item.label}
            </button>
          ))}
        </div>

        {/* Appearance & General */}
        {tab === "general" && (
          <div className="space-y-4">
            <SectionCard title="外观主题">
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
                {themeOptions.map((opt) => {
                  const Icon = opt.icon;
                  const active = settings.theme === opt.value;
                  return (
                    <button
                      key={opt.value}
                      type="button"
                      onClick={() => void updateSettings({ theme: opt.value })}
                      className={`flex flex-col items-start gap-2 rounded-xl border p-3.5 text-left transition ${
                        active
                          ? "border-[var(--accent)] bg-[var(--accent)]/6 ring-1 ring-[var(--accent)]/30"
                          : "border-[var(--border-color)] bg-[var(--bg-subtle)]/40 hover:bg-[var(--bg-subtle)]"
                      }`}
                    >
                      <span
                        className={`inline-flex h-8 w-8 items-center justify-center rounded-lg ${
                          active
                            ? "bg-[var(--accent)] text-white"
                            : "bg-[var(--bg-surface)] text-[var(--text-secondary)] ring-1 ring-[var(--border-color)]"
                        }`}
                      >
                        <Icon className="h-4 w-4" />
                      </span>
                      <div>
                        <div className="text-[13px] font-medium text-[var(--text-primary)]">
                          {opt.label}
                        </div>
                        <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
                          {opt.desc}
                        </div>
                      </div>
                    </button>
                  );
                })}
              </div>
            </SectionCard>

            <SectionCard title="常规行为">
              <div className="divide-y divide-[var(--border-color)]">
                <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      开机自动启动
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      登录系统后自动在后台启动 Doraemon 并保持快捷键与剪贴板监听可用
                    </div>
                  </div>
                  <Toggle
                    label="开机自动启动"
                    checked={settings.launchAtLogin}
                    onChange={(v) => void handleToggleLaunchAtLogin(v)}
                  />
                </div>
                <div className="flex items-center justify-between gap-4 py-3">
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      关闭主窗口时最小化到托盘
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      点击关闭按钮仅隐藏窗口，不退出应用进程
                    </div>
                  </div>
                  <Toggle
                    label="最小化到托盘"
                    checked={settings.minimizeToTray}
                    onChange={(v) => void updateSettings({ minimizeToTray: v })}
                  />
                </div>
                <div className="flex items-center justify-between gap-4 py-3 last:pb-0">
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      启动时隐藏主窗口
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      静默驻留在菜单栏 / 系统托盘，按快捷键随时呼出
                    </div>
                  </div>
                  <Toggle
                    label="启动时隐藏主窗口"
                    checked={settings.startMinimized}
                    onChange={(v) => void updateSettings({ startMinimized: v })}
                  />
                </div>
              </div>
            </SectionCard>
          </div>
        )}

        {/* Global Shortcuts */}
        {tab === "shortcuts" && (
          <SectionCard
            title="全局快捷键"
            extra={
              <Button
                size="xs"
                variant="secondary"
                onClick={() => {
                  setRecordingKey(null);
                  void updateSettings({ shortcuts: { ...DEFAULT_SETTINGS.shortcuts } });
                  toast("已恢复全部默认快捷键", "success");
                }}
              >
                <RotateCcw className="h-3 w-3" />
                恢复全部默认
              </Button>
            }
          >
            <p className="mb-3 text-[12px] text-[var(--text-muted)]">
              点击右侧快捷键框后按下组合键（需包含 ⌘ / Ctrl / Alt / Shift 之一）即可录制；按 Backspace 清空，按 Esc 取消录制。
            </p>
            <div className="divide-y divide-[var(--border-color)]">
              {SHORTCUT_ITEMS.map((item) => {
                const value = settings.shortcuts[item.key] ?? "";
                const defaultVal = DEFAULT_SETTINGS.shortcuts[item.key] ?? "";
                const recording = recordingKey === item.key;
                return (
                  <div
                    key={item.key}
                    className="flex flex-wrap items-center justify-between gap-3 py-2.5 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">
                        {item.label}
                      </div>
                      <div className="text-[11.5px] text-[var(--text-muted)]">{item.desc}</div>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => setRecordingKey(recording ? null : item.key)}
                        onBlur={() => {
                          if (recording) setRecordingKey(null);
                        }}
                        onKeyDown={(e) => {
                          if (!recording) return;
                          e.preventDefault();
                          e.stopPropagation();
                          if (e.key === "Escape") {
                            setRecordingKey(null);
                            return;
                          }
                          if (e.key === "Backspace") {
                            const next = { ...settings.shortcuts, [item.key]: "" };
                            void updateSettings({ shortcuts: next });
                            setRecordingKey(null);
                            return;
                          }
                          const combo = eventToAccelerator(e);
                          if (!combo) return;
                          const next = { ...settings.shortcuts, [item.key]: combo };
                          void updateSettings({ shortcuts: next });
                          setRecordingKey(null);
                          toast(`已更新「${item.label}」为 ${combo}`, "success");
                        }}
                        className={`inline-flex min-w-[190px] items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 font-mono text-[11.5px] transition focus:outline-none ${
                          recording
                            ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)] ring-2 ring-[var(--accent)]/25"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:border-[var(--accent)]/50"
                        }`}
                      >
                        <Keyboard className="h-3.5 w-3.5 opacity-60" />
                        <span>{recording ? "请按下组合键…" : value || "未绑定"}</span>
                      </button>
                      {value !== defaultVal && (
                        <button
                          type="button"
                          title={`重置为 ${defaultVal}`}
                          onClick={() =>
                            void updateSettings({
                              shortcuts: { ...settings.shortcuts, [item.key]: defaultVal },
                            })
                          }
                          className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-[var(--border-color)] text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                        >
                          <RotateCcw className="h-3 w-3" />
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </SectionCard>
        )}

        {/* Clipboard Settings */}
        {tab === "clipboard" && (
          <div className="space-y-4">
            <SectionCard title="剪贴板监听参数">
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[12.5px] font-medium text-[var(--text-primary)]">
                    最大保留条数
                  </label>
                  <input
                    type="number"
                    min={50}
                    max={5000}
                    step={50}
                    value={settings.clipboardMaxItems}
                    onChange={(e) => {
                      const v = Math.max(50, Math.min(5000, Number(e.target.value) || 500));
                      void updateSettings({ clipboardMaxItems: v });
                    }}
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    超出上限时自动淘汰最旧的未置顶记录（推荐 300–1000）。
                  </p>
                </div>

                <div>
                  <label className="mb-1 block text-[12.5px] font-medium text-[var(--text-primary)]">
                    轮询间隔 (ms)
                  </label>
                  <input
                    type="number"
                    min={200}
                    max={5000}
                    step={100}
                    value={settings.clipboardPollMs}
                    onChange={(e) => {
                      const v = Math.max(200, Math.min(5000, Number(e.target.value) || 600));
                      void updateSettings({ clipboardPollMs: v });
                    }}
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[13px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    间隔越短响应越快，默认 600ms 兼顾即时性与极低 CPU 占用。
                  </p>
                </div>
              </div>
            </SectionCard>

            <SectionCard
              title="隐私忽略应用列表"
              extra={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() =>
                    void updateSettings({
                      clipboardIgnoredApps: [...DEFAULT_SETTINGS.clipboardIgnoredApps],
                    })
                  }
                >
                  <RotateCcw className="h-3 w-3" />
                  恢复默认
                </Button>
              }
            >
              <p className="mb-3 text-[12px] text-[var(--text-muted)]">
                当以下应用位于前台时，复制的敏感内容（如密码、密钥）不会被写入剪贴板历史。
              </p>
              <div className="mb-3 flex flex-wrap gap-1.5">
                {settings.clipboardIgnoredApps.map((app) => (
                  <span
                    key={app}
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[12px] text-[var(--text-primary)]"
                  >
                    <span>{app}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveIgnoredApp(app)}
                      aria-label={`移除 ${app}`}
                      className="rounded-full p-0.5 text-[var(--text-muted)] hover:bg-black/10 hover:text-[var(--text-primary)] dark:hover:bg-white/15"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {settings.clipboardIgnoredApps.length === 0 && (
                  <span className="text-[12px] text-[var(--text-muted)]">暂无忽略应用</span>
                )}
              </div>
              <div className="flex gap-2">
                <input
                  type="text"
                  value={newAppTag}
                  onChange={(e) => setNewAppTag(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddIgnoredApp();
                    }
                  }}
                  placeholder="输入应用名称，例如 Enpass、Dashlane…"
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
                <Button variant="secondary" onClick={handleAddIgnoredApp}>
                  <Plus className="h-3.5 w-3.5" />
                  添加
                </Button>
              </div>
            </SectionCard>
          </div>
        )}

        {/* Module Manager (all 29 tools) */}
        {tab === "modules" && (
          <div className="space-y-4">
            <div className="flex items-center justify-between rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2.5 text-[12.5px]">
              <span className="text-[var(--text-secondary)]">
                已启用 <strong className="text-[var(--text-primary)]">{enabledCount}</strong> /{" "}
                {TOOL_REGISTRY.length} 个工具模块（隐藏的模块不会出现在侧边栏与命令面板中）
              </span>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => void updateSettings({ disabledTools: [] })}
                >
                  全部启用
                </Button>
              </div>
            </div>

            {CATEGORY_ORDER.map((cat) => {
              const tools = TOOL_REGISTRY.filter((t) => t.category === cat);
              const catEnabled = tools.filter((t) => !disabledSet.has(t.id)).length;
              return (
                <SectionCard
                  key={cat}
                  title={`${CATEGORY_LABELS[cat].label} (${catEnabled}/${tools.length})`}
                  extra={
                    <>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setCategoryEnabled(cat, true)}
                      >
                        全开
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setCategoryEnabled(cat, false)}
                      >
                        全关
                      </Button>
                    </>
                  }
                >
                  <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                    {tools.map((tool) => {
                      const enabled = !disabledSet.has(tool.id);
                      return (
                        <div
                          key={tool.id}
                          className={`flex items-center justify-between gap-3 rounded-xl border px-3 py-2.5 transition ${
                            enabled
                              ? "border-[var(--border-color)] bg-[var(--bg-subtle)]/35"
                              : "border-[var(--border-color)]/60 bg-transparent opacity-60"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                              <ToolIcon name={tool.icon} className="h-4 w-4" />
                            </span>
                            <div className="min-w-0">
                              <div className="flex items-center gap-1.5">
                                <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                  {tool.name}
                                </span>
                                <span className="font-mono text-[10px] text-[var(--text-muted)]">
                                  #{tool.number}
                                </span>
                              </div>
                              <div className="truncate text-[11px] text-[var(--text-muted)]">
                                {tool.enName}
                              </div>
                            </div>
                          </div>
                          <Toggle
                            label={`切换 ${tool.name}`}
                            checked={enabled}
                            onChange={() => toggleToolEnabled(tool.id)}
                          />
                        </div>
                      );
                    })}
                  </div>
                </SectionCard>
              );
            })}
          </div>
        )}

        {/* macOS Permissions & Platform Info */}
        {tab === "permissions" && (
          <div className="space-y-4">
            <SectionCard
              title="macOS 系统权限"
              extra={
                <Button size="xs" variant="secondary" onClick={() => void handleRefreshPerms()}>
                  <RefreshCw className={`h-3 w-3 ${refreshingPerms ? "animate-spin" : ""}`} />
                  刷新状态
                </Button>
              }
            >
              <div className="divide-y divide-[var(--border-color)]">
                {[
                  {
                    kind: "screen_recording" as const,
                    title: "屏幕录制权限 (Screen Recording)",
                    desc: "用于区域截图、屏幕放大镜取色、OCR 识字与区域录屏。",
                    status: platformInfo?.permissions.screenRecording ?? "unknown",
                  },
                  {
                    kind: "accessibility" as const,
                    title: "辅助功能权限 (Accessibility)",
                    desc: "用于窗口分屏管理（调整其他应用窗口位置与尺寸）。",
                    status: platformInfo?.permissions.accessibility ?? "unknown",
                  },
                  {
                    kind: "notifications" as const,
                    title: "系统通知权限 (Notifications)",
                    desc: "用于番茄钟倒计时结束、久坐喝水提醒与任务完成通知。",
                    status: notifStatus,
                  },
                ].map((row) => (
                  <div
                    key={row.kind}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="text-[13px] font-medium text-[var(--text-primary)]">
                          {row.title}
                        </span>
                        {permBadge(row.status)}
                      </div>
                      <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">{row.desc}</p>
                    </div>
                    <Button
                      size="xs"
                      variant="secondary"
                      disabled={!isTauri()}
                      onClick={() =>
                        void api.openPermissionSettings(row.kind).catch((e) => {
                          toast(`无法打开系统设置: ${String(e)}`, "error");
                        })
                      }
                    >
                      <ExternalLink className="h-3 w-3" />
                      打开系统设置
                    </Button>
                  </div>
                ))}
              </div>
            </SectionCard>

            <SectionCard title="运行环境与原生引擎">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/40 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">平台 / 架构</div>
                  <div className="mt-1 font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                    {platformInfo ? `${platformInfo.os} / ${platformInfo.arch}` : "—"}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/40 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Apple Swift / Vision</div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasSwift ? "green" : "neutral"}>
                      {platformInfo?.hasSwift ? "可用" : "未检测到"}
                    </Badge>
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/40 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Tesseract OCR</div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasTesseract ? "green" : "neutral"}>
                      {platformInfo?.hasTesseract ? "可用" : "未安装"}
                    </Badge>
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/40 p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">FFmpeg 录屏</div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasFfmpeg ? "green" : "neutral"}>
                      {platformInfo?.hasFfmpeg ? "可用" : "未安装"}
                    </Badge>
                  </div>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                <span>授权 macOS 屏幕录制权限后，若状态未更新请完全退出并重启应用。</span>
              </div>
            </SectionCard>
          </div>
        )}

        {/* Data & Backup */}
        {tab === "backup" && (
          <div className="space-y-4">
            <SectionCard title="配置与数据备份">
              <p className="mb-3 text-[12px] text-[var(--text-muted)]">
                导出或恢复偏好设置、文本片段、悬浮便签、颜色历史、Hosts 方案等本地 SQLite 数据（不含大体积剪贴板图片文件）。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button variant="primary" onClick={() => void handleExport()}>
                  <Download className="h-3.5 w-3.5" />
                  导出 JSON 备份
                </Button>
                <Button variant="secondary" onClick={() => void handleCopyBackup()}>
                  <Copy className="h-3.5 w-3.5" />
                  复制备份 JSON
                </Button>
                <Button variant="secondary" onClick={() => importInputRef.current?.click()}>
                  <Upload className="h-3.5 w-3.5" />
                  导入 JSON 备份
                </Button>
                <input
                  ref={importInputRef}
                  type="file"
                  accept="application/json,.json"
                  onChange={(e) => void handleImportFile(e)}
                  className="hidden"
                />
              </div>
            </SectionCard>

            <SectionCard title="数据存储目录">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <code className="min-w-0 flex-1 truncate rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
                  {platformInfo?.dataDir || "—"}
                </code>
                <Button
                  variant="secondary"
                  disabled={!isTauri() || !platformInfo?.dataDir}
                  onClick={() => {
                    if (platformInfo?.dataDir) {
                      void revealInFileManager(platformInfo.dataDir);
                    }
                  }}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  在访达中显示
                </Button>
              </div>
            </SectionCard>

            <SectionCard title="危险操作">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    清空剪贴板历史
                  </div>
                  <label className="mt-1 inline-flex cursor-pointer items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                    <input
                      type="checkbox"
                      checked={keepPinnedOnClear}
                      onChange={(e) => setKeepPinnedOnClear(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    <span>保留已置顶的重要记录</span>
                  </label>
                </div>
                {confirmClear ? (
                  <div className="flex items-center gap-2">
                    <Button size="xs" variant="secondary" onClick={() => setConfirmClear(false)}>
                      取消
                    </Button>
                    <Button size="xs" variant="danger" onClick={() => void handleClearClipboard()}>
                      确认清空
                    </Button>
                  </div>
                ) : (
                  <Button variant="danger" onClick={() => setConfirmClear(true)}>
                    <Trash2 className="h-3.5 w-3.5" />
                    清空历史
                  </Button>
                )}
              </div>
            </SectionCard>
          </div>
        )}
      </div>
    </ToolShell>
  );
}
