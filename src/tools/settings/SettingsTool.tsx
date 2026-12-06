import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowRight,
  CheckCircle2,
  Copy,
  Download,
  ExternalLink,
  FolderOpen,
  Keyboard,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ToolIcon } from "@/components/ToolIcon";
import { Badge, Button, PermissionNotice, SectionCard, Toggle, ToolShell } from "@/components/ui";
import { AiSettingsSection } from "@/tools/settings/AiSettingsSection";
import { api, copyText, isTauri, pickSavePath, revealInFileManager } from "@/lib/tauri";
import { CATEGORY_LABELS, CATEGORY_ORDER, TOOL_REGISTRY } from "@/lib/toolRegistry";
import { useAppStore } from "@/store/useAppStore";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type PermissionKind,
  type ToolCategory,
} from "@/types/tools";

type SettingsTab =
  | "general"
  | "ai"
  | "menubar"
  | "shortcuts"
  | "clipboard"
  | "modules"
  | "permissions"
  | "backup";

const PERMISSION_KIND_SET = new Set<string>([
  "screen_recording",
  "accessibility",
  "input_monitoring",
  "notifications",
]);

function isDoubleTapShortcut(value: string): boolean {
  const parts = value.split("+").map((p) => p.trim().toLowerCase());
  return parts.length === 2 && parts[0].length > 0 && parts[0] === parts[1];
}

const SHORTCUT_ITEMS: Array<{ key: string; label: string; desc: string }> = [
  { key: "palette", label: "全局命令面板", desc: "呼出 / 隐藏悬浮 Spotlight 搜索框" },
  { key: "clipboard", label: "剪贴板悬浮窗", desc: "呼出 / 隐藏独立剪贴板历史小窗" },
  { key: "ai_analyze", label: "AI 划词分析", desc: "读取当前选中文本并呼出 AI 流式分析浮窗" },
  { key: "hidden_bar", label: "iBar 菜单栏收纳", desc: "展开 / 收起 macOS 菜单栏隐藏图标或悬浮副栏" },
  { key: "screenshot", label: "区域截图与标注", desc: "打开全屏截图遮罩并框选" },
  { key: "color_picker", label: "屏幕取色器", desc: "启动像素放大镜吸管取色" },
  { key: "ocr", label: "截图 OCR 识字", desc: "框选区域离线提取文字" },
  { key: "screen_translate", label: "整页截屏翻译", desc: "选窗、框选或空格全屏进行 AI 原位覆盖翻译" },
  { key: "pin_clipboard", label: "贴图剪贴板图片", desc: "将剪贴板图片置顶悬浮在屏幕" },
  { key: "win_left", label: "窗口左半屏", desc: "将当前活动窗口贴靠左半边" },
  { key: "win_right", label: "窗口右半屏", desc: "将当前活动窗口贴靠右半边" },
  { key: "win_max", label: "窗口最大化", desc: "将当前活动窗口铺满工作区" },
  { key: "win_center", label: "窗口居中", desc: "将当前活动窗口居中摆放" },
];

const CODE_KEY_MAP: Record<string, string> = {
  Space: "Space",
  Slash: "Slash",
  Comma: "Comma",
  Period: "Period",
  Minus: "Minus",
  Equal: "Equal",
  BracketLeft: "BracketLeft",
  BracketRight: "BracketRight",
  Backquote: "Backquote",
  Semicolon: "Semicolon",
  Quote: "Quote",
  Backslash: "Backslash",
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

const DOUBLE_TAP_HOLD_MS = 500;
const DOUBLE_TAP_GAP_MS = 450;

type TapRecordState =
  | { stage: "down1"; mod: string; downAt: number }
  | { stage: "up1"; mod: string; upAt: number }
  | { stage: "down2"; mod: string; downAt: number };

function soloModifierFromEvent(e: React.KeyboardEvent, isMac: boolean): string | null {
  if (e.code === "ControlLeft" || e.code === "ControlRight" || e.key === "Control") return "Ctrl";
  if (e.code === "ShiftLeft" || e.code === "ShiftRight" || e.key === "Shift") return "Shift";
  if (e.code === "AltLeft" || e.code === "AltRight" || e.key === "Alt") return "Alt";
  if (e.code === "MetaLeft" || e.code === "MetaRight" || e.key === "Meta") {
    return isMac ? "Cmd" : "Super";
  }
  return null;
}

function hasOtherModifier(e: React.KeyboardEvent, mod: string): boolean {
  if (mod === "Ctrl") return e.metaKey || e.altKey || e.shiftKey;
  if (mod === "Shift") return e.metaKey || e.ctrlKey || e.altKey;
  if (mod === "Alt") return e.metaKey || e.ctrlKey || e.shiftKey;
  return e.ctrlKey || e.altKey || e.shiftKey;
}

function eventToAccelerator(e: React.KeyboardEvent, isMac: boolean): string | null {
  if (["Control", "Shift", "Alt", "Meta"].includes(e.key)) return null;
  if (
    [
      "ControlLeft",
      "ControlRight",
      "ShiftLeft",
      "ShiftRight",
      "AltLeft",
      "AltRight",
      "MetaLeft",
      "MetaRight",
    ].includes(e.code)
  ) {
    return null;
  }

  const parts: string[] = [];
  if (e.metaKey) parts.push(isMac ? "Cmd" : "Super");
  if (e.ctrlKey) parts.push("Ctrl");
  if (e.altKey) parts.push("Alt");
  if (e.shiftKey) parts.push("Shift");
  if (parts.length === 0) return null;

  let normalized = CODE_KEY_MAP[e.code];
  if (!normalized) {
    if (/^Key[A-Z]$/.test(e.code)) {
      normalized = e.code.slice(3);
    } else if (/^Digit[0-9]$/.test(e.code)) {
      normalized = e.code.slice(5);
    } else if (/^F([1-9]|1[0-9]|2[0-4])$/.test(e.code)) {
      normalized = e.code;
    } else if (/^F\d{1,2}$/i.test(e.key)) {
      normalized = e.key.toUpperCase();
    } else if (e.key.length === 1 && /[a-zA-Z0-9]/.test(e.key)) {
      normalized = e.key.toUpperCase();
    } else {
      return null;
    }
  }
  parts.push(normalized);
  return parts.join("+");
}

interface MiniWindowProps {
  bg: string;
  sidebar: string;
  bar: string;
  card: string;
  dot: string;
}

const CINDY_LIGHT_MINI: MiniWindowProps = {
  bg: "#F2F2ED",
  sidebar: "#EAEAE4",
  bar: "#C9C9C2",
  card: "#FDFDF8",
  dot: "#B5B5AE",
};

const CINDY_DARK_MINI: MiniWindowProps = {
  bg: "#181818",
  sidebar: "#141414",
  bar: "#3A3A3A",
  card: "#1F1F1F",
  dot: "#4D4D4D",
};

function MiniWindow({ bg, sidebar, bar, card, dot }: MiniWindowProps) {
  return (
    <div className="flex h-full w-full" style={{ background: bg }}>
      <div className="flex w-[28%] flex-col gap-1 p-1.5" style={{ background: sidebar }}>
        <div className="flex gap-0.5">
          <span className="h-1 w-1 rounded-full" style={{ background: dot }} />
          <span className="h-1 w-1 rounded-full" style={{ background: dot }} />
          <span className="h-1 w-1 rounded-full" style={{ background: dot }} />
        </div>
        <div className="mt-0.5 h-1 w-4/5 rounded-xs" style={{ background: bar }} />
        <div className="h-1 w-3/5 rounded-xs" style={{ background: bar }} />
      </div>
      <div className="flex flex-1 flex-col justify-between p-1.5">
        <div className="space-y-1">
          <div className="h-1 w-3/4 rounded-xs" style={{ background: bar }} />
          <div className="h-1 w-1/2 rounded-xs" style={{ background: bar }} />
        </div>
        <div className="h-3 w-full rounded-[3px]" style={{ background: card }} />
      </div>
    </div>
  );
}

function ModeThumbnail({
  mode,
  isDark,
}: {
  mode: AppSettings["theme"];
  isDark: boolean;
}) {
  if (mode === "light") {
    return (
      <div className="h-[58px] w-[92px] overflow-hidden rounded-[9px] border border-black/10">
        <MiniWindow {...CINDY_LIGHT_MINI} />
      </div>
    );
  }
  if (mode === "dark") {
    return (
      <div className="h-[58px] w-[92px] overflow-hidden rounded-[9px] border border-white/10">
        <MiniWindow {...CINDY_DARK_MINI} />
      </div>
    );
  }
  return (
    <div
      className={`relative h-[58px] w-[92px] overflow-hidden rounded-[9px] border ${
        isDark ? "border-white/10" : "border-black/10"
      }`}
    >
      <div className="absolute inset-0">
        <MiniWindow {...CINDY_LIGHT_MINI} />
      </div>
      <div
        className="absolute inset-0"
        style={{ clipPath: "polygon(50% 0, 100% 0, 100% 100%, 50% 100%)" }}
      >
        <MiniWindow {...CINDY_DARK_MINI} />
      </div>
      <div
        className={`pointer-events-none absolute inset-y-0 left-1/2 w-px ${
          isDark ? "bg-white/15" : "bg-black/15"
        }`}
      />
    </div>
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
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setThemeWithTransition = useAppStore((s) => s.setThemeWithTransition);
  const performanceMode = useAppStore((s) => s.performanceMode);
  const setPerformanceMode = useAppStore((s) => s.setPerformanceMode);
  const shortcutWarnings = useAppStore((s) => s.shortcutWarnings);
  const platformInfo = useAppStore((s) => s.platformInfo);
  const refreshPlatformInfo = useAppStore((s) => s.refreshPlatformInfo);
  const toast = useAppStore((s) => s.toast);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);

  const [tab, setTab] = useState<SettingsTab>("general");
  const [focusedPerm, setFocusedPerm] = useState<PermissionKind | null>(null);

  const jumpToPermission = useCallback((kind?: PermissionKind) => {
    setTab("permissions");
    setFocusedPerm(kind ?? null);
  }, []);

  useEffect(() => {
    if (!handoff || handoff.target !== "settings") return;
    const item = consumeHandoff("settings");
    const target = item?.text;
    if (!target) return;
    if (target === "ai" || target === "menubar") {
      setTab(target);
    } else if (target === "permissions") {
      jumpToPermission();
    } else if (target.startsWith("permissions:")) {
      const kind = target.slice("permissions:".length);
      jumpToPermission(PERMISSION_KIND_SET.has(kind) ? (kind as PermissionKind) : undefined);
    }
  }, [handoff, consumeHandoff, jumpToPermission]);

  useEffect(() => {
    if (tab !== "permissions" || !focusedPerm) return;
    const raf = requestAnimationFrame(() => {
      document
        .querySelector<HTMLElement>(`[data-perm-kind="${focusedPerm}"]`)
        ?.scrollIntoView({ block: "nearest", behavior: "smooth" });
    });
    const timer = window.setTimeout(() => setFocusedPerm(null), 2600);
    return () => {
      cancelAnimationFrame(raf);
      window.clearTimeout(timer);
    };
  }, [tab, focusedPerm]);
  const [recordingKey, setRecordingKey] = useState<string | null>(null);
  const [pendingTapMod, setPendingTapMod] = useState<string | null>(null);
  const tapStateRef = useRef<TapRecordState | null>(null);
  const tapTimerRef = useRef<number | null>(null);

  const clearPendingTap = useCallback(() => {
    tapStateRef.current = null;
    setPendingTapMod(null);
    if (tapTimerRef.current !== null) {
      window.clearTimeout(tapTimerRef.current);
      tapTimerRef.current = null;
    }
  }, []);

  useEffect(() => clearPendingTap, [clearPendingTap]);
  const [newAppTag, setNewAppTag] = useState("");
  const [maxItemsDraft, setMaxItemsDraft] = useState(String(settings.clipboardMaxItems));
  const [pollMsDraft, setPollMsDraft] = useState(String(settings.clipboardPollMs));
  const [keepPinnedOnClear, setKeepPinnedOnClear] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const [notifStatus, setNotifStatus] = useState<string>("unknown");
  const [refreshingPerms, setRefreshingPerms] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);

  const isMac =
    platformInfo?.os === "macos" ||
    (typeof navigator !== "undefined" && navigator.platform.includes("Mac"));
  const isDark = resolvedTheme === "dark";

  useEffect(() => {
    setMaxItemsDraft(String(settings.clipboardMaxItems));
  }, [settings.clipboardMaxItems]);

  useEffect(() => {
    setPollMsDraft(String(settings.clipboardPollMs));
  }, [settings.clipboardPollMs]);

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

  useEffect(() => {
    if (tab !== "permissions") return;
    const syncQuietly = () => {
      void Promise.all([refreshPlatformInfo(), checkNotifPermission()]);
    };
    syncQuietly();
    window.addEventListener("focus", syncQuietly);
    return () => window.removeEventListener("focus", syncQuietly);
  }, [tab, refreshPlatformInfo, checkNotifPermission]);

  const handleRequestNotifPermission = async () => {
    try {
      if (isTauri()) {
        const mod = await import("@tauri-apps/plugin-notification");
        const granted = (await mod.requestPermission()) === "granted";
        setNotifStatus(granted ? "granted" : "denied");
        toast(granted ? "系统通知权限已开启" : "未获得通知权限，可在系统设置中手动开启", granted ? "success" : "info");
      } else if (typeof Notification !== "undefined") {
        const res = await Notification.requestPermission();
        setNotifStatus(res === "granted" ? "granted" : res === "denied" ? "denied" : "unknown");
      }
    } catch (e) {
      toast(`请求通知权限失败: ${String(e)}`, "error");
    }
  };

  const handleRefreshPerms = async () => {
    setRefreshingPerms(true);
    await Promise.all([refreshPlatformInfo(), checkNotifPermission()]);
    setRefreshingPerms(false);
    toast("权限状态已刷新", "info");
  };

  const commitMaxItems = () => {
    const parsed = Number(maxItemsDraft.trim());
    const clamped = Number.isFinite(parsed)
      ? Math.max(50, Math.min(5000, Math.round(parsed)))
      : settings.clipboardMaxItems;
    setMaxItemsDraft(String(clamped));
    if (clamped !== settings.clipboardMaxItems) {
      void updateSettings({ clipboardMaxItems: clamped });
    }
  };

  const commitPollMs = () => {
    const parsed = Number(pollMsDraft.trim());
    const clamped = Number.isFinite(parsed)
      ? Math.max(250, Math.min(10000, Math.round(parsed)))
      : settings.clipboardPollMs;
    setPollMsDraft(String(clamped));
    if (clamped !== settings.clipboardPollMs) {
      void updateSettings({ clipboardPollMs: clamped });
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
    const safeSettings: AppSettings = {
      ...settings,
      translator: { ...settings.translator, apiKey: "" },
    };
    return JSON.stringify(
      {
        exportedAt: new Date().toISOString(),
        settings: safeSettings,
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
      const defaultName = `doraemon-backup-${new Date().toISOString().slice(0, 10)}.json`;
      if (isTauri()) {
        const targetPath = await pickSavePath({
          title: "导出配置与数据备份",
          defaultPath: defaultName,
          filters: [{ name: "JSON 备份文件", extensions: ["json"] }],
        });
        if (!targetPath) return;
        await api.saveTextFile(targetPath, json);
        toast("备份 JSON 已保存", "success");
        return;
      }
      const blob = new Blob([json], { type: "application/json" });
      const url = URL.createObjectURL(blob);
      const a = document.createElement("a");
      a.href = url;
      a.download = defaultName;
      a.click();
      window.setTimeout(() => URL.revokeObjectURL(url), 1000);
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
        try {
          await api.importAppData(text);
        } catch (importErr) {
          const msg = importErr instanceof Error ? importErr.message : String(importErr);
          if (!msg.includes("AI_BASE_URL_CHANGED:")) {
            throw importErr;
          }
          const detail = msg.replace(/^.*AI_BASE_URL_CHANGED:\s*/, "");
          const confirmed = window.confirm(
            `${detail}\n\n确认允许修改 AI 接口地址并继续导入吗？`,
          );
          if (!confirmed) {
            toast("已取消导入（保留当前 AI 接口地址）", "info");
            return;
          }
          await api.importAppData(text, true);
        }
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

  const hasMissingPerm =
    isTauri() &&
    isMac &&
    (platformInfo?.permissions.screenRecording === "denied" ||
      platformInfo?.permissions.accessibility === "denied");

  const needsDoubleTapPerm =
    isTauri() &&
    isMac &&
    platformInfo?.permissions.accessibility === "denied" &&
    platformInfo?.permissions.inputMonitoring === "denied" &&
    Object.values(settings.shortcuts).some((v) => isDoubleTapShortcut(v));

  const hasShortcutPermWarning = shortcutWarnings.some((w) => w.includes("权限"));

  const TABS: Array<{ id: SettingsTab; label: string; warn?: boolean; warnTitle?: string }> = [
    { id: "general", label: "外观与常规" },
    { id: "ai", label: "AI 模型" },
    { id: "menubar", label: isMac ? "菜单栏" : "系统托盘" },
    {
      id: "shortcuts",
      label: "全局快捷键",
      warn: shortcutWarnings.length > 0,
      warnTitle: "存在快捷键冲突或注册警告",
    },
    { id: "clipboard", label: "剪贴板" },
    { id: "modules", label: `模块管理 (${enabledCount}/${TOOL_REGISTRY.length})` },
    {
      id: "permissions",
      label: "系统权限",
      warn: hasMissingPerm,
      warnTitle: "存在未授予的 macOS 系统权限",
    },
    { id: "backup", label: "数据与备份" },
  ];

  const themeOptions: Array<{
    value: AppSettings["theme"];
    label: string;
  }> = [
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
    { value: "system", label: "跟随系统" },
  ];

  return (
    <ToolShell
      title="偏好设置"
      description="主题外观、开机自启、全局快捷键、工具模块开关、macOS 权限与数据备份"
    >
      <div className="mx-auto flex max-w-4xl flex-col gap-4">
        {/* Segmented nav */}
        <div className="flex w-fit max-w-full flex-wrap items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-black/[0.035] p-1 dark:bg-white/[0.04]">
          {TABS.map((item) => (
            <button
              key={item.id}
              type="button"
              onClick={() => {
                setTab(item.id);
                setRecordingKey(null);
              }}
              className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full px-3.5 py-1.5 text-[12px] font-medium transition-colors ${
                tab === item.id
                  ? "bg-[var(--nav-active-bg)] text-[var(--text-primary)]"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <span>{item.label}</span>
              {item.warn && (
                <span
                  className="h-1.5 w-1.5 rounded-full bg-amber-500"
                  title={item.warnTitle}
                />
              )}
            </button>
          ))}
        </div>

        {/* AI Model & Selection */}
        {tab === "ai" && (
          <AiSettingsSection
            isMac={isMac}
            accessibilityStatus={platformInfo?.permissions.accessibility}
            onOpenAccessibility={() => jumpToPermission("accessibility")}
          />
        )}

        {/* Appearance & General (aligned with devoo Cindy AppearanceSettingsTab) */}
        {tab === "general" && (
          <div className="flex flex-col gap-6 py-1">
            <section className="flex flex-col gap-2.5">
              <div className="px-0.5">
                <h2 className="m-0 text-[15px] font-medium text-[var(--text-primary)]">主题</h2>
              </div>

              <div className="cindy-settings-card overflow-hidden rounded-xl border [box-shadow:var(--card-shadow)]">
                <div className="flex flex-col gap-3 px-4 py-4 sm:flex-row sm:items-center sm:justify-between">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[var(--text-primary)]">
                      显示模式
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                      切换浅色（暖象牙）、深色（中性炭黑）或跟随系统外观
                    </div>
                  </div>

                  <div
                    role="radiogroup"
                    aria-label="显示模式"
                    className="flex shrink-0 items-center gap-2.5"
                  >
                    {themeOptions.map((opt) => {
                      const active = settings.theme === opt.value;
                      return (
                        <button
                          key={opt.value}
                          type="button"
                          role="radio"
                          aria-checked={active}
                          onClick={(e) =>
                            void setThemeWithTransition(opt.value, {
                              clientX: e.clientX,
                              clientY: e.clientY,
                            })
                          }
                          className="group flex cursor-pointer flex-col items-center gap-1.5 rounded-xl text-left"
                        >
                          <div
                            className={`rounded-xl border-2 p-[2px] transition-colors ${
                              active
                                ? "border-[#417CDD]"
                                : isDark
                                  ? "border-transparent group-hover:border-white/20"
                                  : "border-transparent group-hover:border-black/15"
                            }`}
                          >
                            <ModeThumbnail mode={opt.value} isDark={isDark} />
                          </div>
                          <span
                            className={`text-[12px] transition-colors ${
                              active
                                ? "font-medium text-[var(--text-primary)]"
                                : "text-[var(--text-muted)] group-hover:text-[var(--text-secondary)]"
                            }`}
                          >
                            {opt.label}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>

                <div className="mx-4 h-px bg-[var(--border-subtle)]" />

                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[var(--text-primary)]">
                      低功耗性能模式
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                      关闭半透明毛玻璃、脉冲动效与主题扩散过渡动画，降低 GPU 负载与发热
                    </div>
                  </div>
                  <Toggle
                    label="低功耗性能模式"
                    checked={performanceMode}
                    onChange={setPerformanceMode}
                  />
                </div>
              </div>
            </section>

            <section className="flex flex-col gap-2.5">
              <div className="px-0.5">
                <h2 className="m-0 text-[15px] font-medium text-[var(--text-primary)]">常规行为</h2>
              </div>

              <div className="cindy-settings-card overflow-hidden rounded-xl border [box-shadow:var(--card-shadow)]">
                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[var(--text-primary)]">
                      开机自动启动
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                      登录系统后自动在后台启动 Doraemon 并保持快捷键与剪贴板监听可用
                    </div>
                  </div>
                  <Toggle
                    label="开机自动启动"
                    checked={settings.launchAtLogin}
                    onChange={(v) => void updateSettings({ launchAtLogin: v })}
                  />
                </div>

                <div className="mx-4 h-px bg-[var(--border-subtle)]" />

                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[var(--text-primary)]">
                      自动连接 VPN
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                      开启后尝试免密连接未连接的 VPN，并在启动时自动连接已启用跟随的隧道（需安装 macOS VPN 服务，可在 VPN 页面单独设置不跟随）
                    </div>
                  </div>
                  <Toggle
                    label="自动连接 VPN"
                    checked={settings.autoConnectVpn}
                    onChange={(v) => {
                      void (async () => {
                        await updateSettings({ autoConnectVpn: v });
                        if (v && isTauri()) {
                          try {
                            const errors = await api.vpnAction("connectAllSilent");
                            if (Array.isArray(errors) && errors.length > 0) {
                              useAppStore.getState().toast(`部分 VPN 自动连接失败：${errors[0]}`, "error");
                            }
                          } catch (e) {
                            useAppStore.getState().toast(`自动连接 VPN 失败：${String(e)}`, "error");
                          }
                        }
                      })();
                    }}
                  />
                </div>

                <div className="mx-4 h-px bg-[var(--border-subtle)]" />

                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[var(--text-primary)]">
                      关闭主窗口时最小化到托盘
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                      点击关闭按钮仅隐藏窗口，不退出应用进程
                    </div>
                  </div>
                  <Toggle
                    label="最小化到托盘"
                    checked={settings.minimizeToTray}
                    onChange={(v) => void updateSettings({ minimizeToTray: v })}
                  />
                </div>

                <div className="mx-4 h-px bg-[var(--border-subtle)]" />

                <div className="flex items-center justify-between gap-4 px-4 py-3.5">
                  <div className="min-w-0">
                    <div className="text-[13.5px] font-normal text-[var(--text-primary)]">
                      启动时隐藏主窗口
                    </div>
                    <div className="mt-0.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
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
            </section>
          </div>
        )}

        {/* App Menu Bar / Tray Settings (Doraemon own icon only) */}
        {tab === "menubar" && (
          <div className="space-y-4">
            <SectionCard
              title={isMac ? "本应用菜单栏与 Dock 显示" : "本应用系统托盘显示"}
              extra={
                isTauri() ? (
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={!settings.menubar.enabled}
                    onClick={() => void api.toggleMenubarWindow().catch(() => {})}
                  >
                    预览快捷面板
                  </Button>
                ) : null
              }
            >
              <div className="divide-y divide-[var(--border-subtle)]">
                <div className="flex items-center justify-between gap-4 py-3 first:pt-0">
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      {isMac ? "在顶部菜单栏显示本应用图标" : "在系统托盘显示本应用图标"}
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      {isMac
                        ? "关闭后会自动恢复 Dock 图标，避免应用无法唤起"
                        : "关闭后点击主窗口关闭按钮将直接退出应用"}
                    </div>
                  </div>
                  <Toggle
                    label="在顶部菜单栏显示本应用图标"
                    checked={settings.menubar.enabled}
                    onChange={(v) =>
                      void updateSettings({
                        menubar: {
                          ...settings.menubar,
                          enabled: v,
                          hideDockIcon: v ? settings.menubar.hideDockIcon : false,
                        },
                      })
                    }
                  />
                </div>

                {isMac && (
                  <div className="flex flex-wrap items-center justify-between gap-4 py-3">
                    <div>
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">
                        图标样式
                      </div>
                      <div className="text-[11.5px] text-[var(--text-muted)]">
                        单色模板图标会自动适配 macOS 浅色 / 深色菜单栏与壁纸
                      </div>
                    </div>
                    <div className="flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
                      {(
                        [
                          { value: "template", label: "单色模板（推荐）" },
                          { value: "color", label: "彩色图标" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            void updateSettings({
                              menubar: { ...settings.menubar, iconStyle: opt.value },
                            })
                          }
                          className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition ${
                            settings.menubar.iconStyle === opt.value
                              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-4 py-3">
                  <div>
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      左键点击菜单栏图标
                    </div>
                    <div className="text-[11.5px] text-[var(--text-muted)]">
                      右键始终可展开原生快捷菜单
                    </div>
                  </div>
                  <div className="flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
                    {(
                      [
                        { value: "popover", label: "快捷面板" },
                        { value: "menu", label: "原生菜单" },
                        { value: "main", label: "主窗口" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() =>
                          void updateSettings({
                            menubar: { ...settings.menubar, leftClickAction: opt.value },
                          })
                        }
                        className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition ${
                          settings.menubar.leftClickAction === opt.value
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                {isMac && (
                  <>
                    <div className="flex items-center justify-between gap-4 py-3">
                      <div>
                        <div className="text-[13px] font-medium text-[var(--text-primary)]">
                          隐藏 Dock 图标（纯菜单栏模式）
                        </div>
                        <div className="text-[11.5px] text-[var(--text-muted)]">
                          主窗口隐藏后仅驻留顶部菜单栏，不占用程序坞位置
                        </div>
                      </div>
                      <Toggle
                        label="隐藏 Dock 图标"
                        checked={settings.menubar.hideDockIcon}
                        onChange={(v) => {
                          if (v && !settings.menubar.enabled) {
                            toast("请先开启菜单栏图标", "info");
                            return;
                          }
                          void updateSettings({
                            menubar: { ...settings.menubar, hideDockIcon: v },
                          });
                        }}
                      />
                    </div>
                    {settings.menubar.hideDockIcon && (
                      <div className="flex items-center justify-between gap-4 py-3 last:pb-0">
                        <div>
                          <div className="text-[13px] font-medium text-[var(--text-primary)]">
                            打开主窗口时临时显示 Dock 图标
                          </div>
                          <div className="text-[11.5px] text-[var(--text-muted)]">
                            方便使用 ⌘Tab 切换主窗口，关闭主窗口后自动隐藏
                          </div>
                        </div>
                        <Toggle
                          label="打开主窗口时临时显示 Dock 图标"
                          checked={settings.menubar.showDockWhenMainOpen}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...settings.menubar, showDockWhenMainOpen: v },
                            })
                          }
                        />
                      </div>
                    )}
                  </>
                )}
              </div>
            </SectionCard>

            {isMac && (
              <SectionCard title="本应用菜单栏实时状态文字">
                <div className="divide-y divide-[var(--border-subtle)]">
                  <div className="flex flex-wrap items-center justify-between gap-4 py-3 first:pt-0">
                    <div>
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">
                        文字展示模式
                      </div>
                      <div className="text-[11.5px] text-[var(--text-muted)]">
                        在本应用图标右侧紧凑显示运行中的状态（空闲时自动隐藏）
                      </div>
                    </div>
                    <div className="flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
                      {(
                        [
                          { value: "compact", label: "紧凑状态" },
                          { value: "icon_only", label: "仅显示图标" },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.value}
                          type="button"
                          onClick={() =>
                            void updateSettings({
                              menubar: { ...settings.menubar, titleMode: opt.value },
                            })
                          }
                          className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition ${
                            settings.menubar.titleMode === opt.value
                              ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                              : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                          }`}
                        >
                          {opt.label}
                        </button>
                      ))}
                    </div>
                  </div>

                  {settings.menubar.titleMode === "compact" && (
                    <>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <span className="text-[12.5px] text-[var(--text-primary)]">
                          录屏进行中提示（REC）
                        </span>
                        <Toggle
                          label="显示录屏提示"
                          checked={settings.menubar.titleShowRecorder}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...settings.menubar, titleShowRecorder: v },
                            })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <span className="text-[12.5px] text-[var(--text-primary)]">
                          番茄钟实时倒计时（如 24:10）
                        </span>
                        <Toggle
                          label="显示番茄钟倒计时"
                          checked={settings.menubar.titleShowPomodoro}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...settings.menubar, titleShowPomodoro: v },
                            })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5">
                        <span className="text-[12.5px] text-[var(--text-primary)]">
                          文件同步徽章（↻ 同步中 / ! 冲突 / ⚠ 异常）
                        </span>
                        <Toggle
                          label="显示文件同步徽章"
                          checked={settings.menubar.titleShowSync}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...settings.menubar, titleShowSync: v },
                            })
                          }
                        />
                      </div>
                      <div className="flex items-center justify-between gap-4 py-2.5 last:pb-0">
                        <span className="text-[12.5px] text-[var(--text-primary)]">
                          防休眠常亮图标（☕）
                        </span>
                        <Toggle
                          label="显示防休眠图标"
                          checked={settings.menubar.titleShowKeepAwake}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...settings.menubar, titleShowKeepAwake: v },
                            })
                          }
                        />
                      </div>
                    </>
                  )}
                </div>
              </SectionCard>
            )}

            {isMac && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)] px-4 py-3 text-[12px] text-[var(--text-secondary)]">
                <span>如需查看、搜索和收纳系统顶部菜单栏的所有应用图标（iBar），请使用独立模块。</span>
                <Button size="xs" variant="secondary" onClick={() => setActiveTool("menubar")}>
                  打开菜单栏管理
                  <ArrowRight className="h-3 w-3" />
                </Button>
              </div>
            )}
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
                  clearPendingTap();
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
            {shortcutWarnings.length > 0 && (
              <div
                role="alert"
                className="mb-3.5 flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-800 dark:text-amber-200"
              >
                <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                <div className="min-w-0 space-y-1">
                  <div className="font-medium">部分全局快捷键注册失败或与其他应用冲突：</div>
                  <ul className="list-disc space-y-0.5 pl-4 text-[11.5px] opacity-90">
                    {shortcutWarnings.map((w, i) => (
                      <li key={`${i}-${w}`}>{w}</li>
                    ))}
                  </ul>
                </div>
              </div>
            )}

            {(needsDoubleTapPerm || hasShortcutPermWarning) && (
              <PermissionNotice
                kind="input_monitoring"
                when
                message="双击修饰键全局快捷键（如 Ctrl+Ctrl）需要 macOS「辅助功能」或「输入监控」权限。"
                className="mb-3.5"
              />
            )}

            <p className="mb-3 text-[12px] text-[var(--text-muted)]">
              点击右侧快捷键框后按下组合键（需包含 ⌘ / Ctrl / Alt / Shift 之一）或双击单个修饰键（如 Ctrl+Ctrl）即可录制；按 Backspace 清空，按 Esc 取消录制。
            </p>
            <div className="divide-y divide-[var(--border-subtle)]">
              {SHORTCUT_ITEMS.map((item) => {
                const value = settings.shortcuts[item.key] ?? "";
                const defaultVal = DEFAULT_SETTINGS.shortcuts[item.key] ?? "";
                const displayValue = value.replaceAll("CmdOrCtrl", "cmd/ctrl");
                const displayDefault = defaultVal.replaceAll("CmdOrCtrl", "cmd/ctrl");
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
                        onClick={() => {
                          clearPendingTap();
                          setRecordingKey(recording ? null : item.key);
                        }}
                        onBlur={() => {
                          if (recording) {
                            clearPendingTap();
                            setRecordingKey(null);
                          }
                        }}
                        onKeyDown={(e) => {
                          if (!recording) return;
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          e.preventDefault();
                          e.stopPropagation();
                          if (e.key === "Escape") {
                            clearPendingTap();
                            setRecordingKey(null);
                            return;
                          }
                          if (e.key === "Backspace") {
                            clearPendingTap();
                            const next = { ...settings.shortcuts, [item.key]: "" };
                            void updateSettings({ shortcuts: next });
                            setRecordingKey(null);
                            return;
                          }
                          const solo = soloModifierFromEvent(e, isMac);
                          if (solo) {
                            if (e.repeat) return;
                            if (hasOtherModifier(e, solo)) {
                              clearPendingTap();
                              return;
                            }
                            const now = Date.now();
                            const cur = tapStateRef.current;
                            if (tapTimerRef.current !== null) {
                              window.clearTimeout(tapTimerRef.current);
                              tapTimerRef.current = null;
                            }
                            if (
                              cur?.stage === "up1" &&
                              cur.mod === solo &&
                              now - cur.upAt <= DOUBLE_TAP_GAP_MS
                            ) {
                              tapStateRef.current = { stage: "down2", mod: solo, downAt: now };
                            } else {
                              tapStateRef.current = { stage: "down1", mod: solo, downAt: now };
                              setPendingTapMod(null);
                            }
                            return;
                          }
                          clearPendingTap();
                          const combo = eventToAccelerator(e, isMac);
                          if (!combo) return;
                          const next = { ...settings.shortcuts, [item.key]: combo };
                          void updateSettings({ shortcuts: next });
                          setRecordingKey(null);
                          toast(`已更新「${item.label}」为 ${combo}`, "success");
                        }}
                        onKeyUp={(e) => {
                          if (!recording) return;
                          const solo = soloModifierFromEvent(e, isMac);
                          if (!solo) return;
                          const cur = tapStateRef.current;
                          if (!cur || cur.mod !== solo) {
                            clearPendingTap();
                            return;
                          }
                          const now = Date.now();
                          if (cur.stage === "down1") {
                            if (
                              now - cur.downAt <= DOUBLE_TAP_HOLD_MS &&
                              !hasOtherModifier(e, solo)
                            ) {
                              tapStateRef.current = { stage: "up1", mod: solo, upAt: now };
                              setPendingTapMod(solo);
                              tapTimerRef.current = window.setTimeout(
                                clearPendingTap,
                                DOUBLE_TAP_GAP_MS,
                              );
                            } else {
                              clearPendingTap();
                            }
                          } else if (cur.stage === "down2") {
                            clearPendingTap();
                            if (
                              now - cur.downAt <= DOUBLE_TAP_HOLD_MS &&
                              !hasOtherModifier(e, solo)
                            ) {
                              const combo = `${solo}+${solo}`;
                              const next = { ...settings.shortcuts, [item.key]: combo };
                              void updateSettings({ shortcuts: next });
                              setRecordingKey(null);
                              toast(`已更新「${item.label}」为 ${combo}`, "success");
                            }
                          }
                        }}
                        className={`inline-flex min-w-[196px] cursor-pointer items-center justify-center gap-1.5 rounded-full border px-3.5 py-1.5 font-mono text-[11.5px] transition focus:outline-none ${
                          recording
                            ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)] ring-2 ring-[var(--accent)]/25"
                            : "border-[var(--border-color)] bg-[var(--cindy-surface-chip)] text-[var(--text-primary)] hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-hover)]"
                        }`}
                      >
                        <Keyboard className="h-3.5 w-3.5 opacity-60" />
                        <span>
                          {recording
                            ? pendingTapMod
                              ? `再按一次 ${pendingTapMod}…`
                              : "请按下组合键…"
                            : displayValue || "未绑定"}
                        </span>
                      </button>
                      {value !== defaultVal && (
                        <button
                          type="button"
                          title={`重置为 ${displayDefault}`}
                          onClick={() =>
                            void updateSettings({
                              shortcuts: { ...settings.shortcuts, [item.key]: defaultVal },
                            })
                          }
                          className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border border-[var(--border-color)] text-[var(--text-muted)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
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
                    value={maxItemsDraft}
                    onChange={(e) => setMaxItemsDraft(e.target.value)}
                    onBlur={commitMaxItems}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitMaxItems();
                        e.currentTarget.blur();
                      }
                    }}
                    className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[13px] text-[var(--text-primary)] tabular-nums"
                  />
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    范围 50–5000，失焦或按回车保存；超出上限时自动淘汰最旧的未置顶记录。
                  </p>
                </div>

                <div>
                  <label className="mb-1 block text-[12.5px] font-medium text-[var(--text-primary)]">
                    轮询间隔 (ms)
                  </label>
                  <input
                    type="number"
                    min={250}
                    max={10000}
                    step={50}
                    value={pollMsDraft}
                    onChange={(e) => setPollMsDraft(e.target.value)}
                    onBlur={commitPollMs}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        commitPollMs();
                        e.currentTarget.blur();
                      }
                    }}
                    className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[13px] text-[var(--text-primary)] tabular-nums"
                  />
                  <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                    范围 250–10000 ms，失焦或按回车保存；默认 600 ms 兼顾响应与低 CPU 占用。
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
                    className="inline-flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2.5 py-1 text-[12px] text-[var(--text-primary)]"
                  >
                    <span>{app}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveIgnoredApp(app)}
                      aria-label={`移除 ${app}`}
                      className="cursor-pointer rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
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
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key === "Enter") {
                      e.preventDefault();
                      handleAddIgnoredApp();
                    }
                  }}
                  placeholder="输入应用名称，例如 Enpass、Dashlane…"
                  className="min-w-0 flex-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 py-1.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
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
            <div className="flex items-center justify-between rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2.5 text-[12.5px] [box-shadow:var(--card-shadow)]">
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
                              ? "border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)]"
                              : "border-[var(--border-subtle)] bg-transparent opacity-55"
                          }`}
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <span className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]">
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
              <div className="space-y-1">
                {[
                  {
                    kind: "screen_recording" as PermissionKind,
                    title: "屏幕录制权限 (Screen Recording)",
                    desc: "用于捕获屏幕画面、像素颜色与菜单栏原生状态图标。",
                    modules: [
                      "截图与标注",
                      "屏幕取色器",
                      "OCR 文字识别",
                      "区域录屏 / GIF",
                      "二维码扫码",
                      "菜单栏管理 (iBar)",
                    ],
                    status: platformInfo?.permissions.screenRecording ?? "unknown",
                  },
                  {
                    kind: "accessibility" as PermissionKind,
                    title: "辅助功能权限 (Accessibility)",
                    desc: "用于调整其他应用窗口、剪贴板自动粘贴、AI 划词与转发菜单栏点击。",
                    modules: [
                      "窗口分屏管理",
                      "剪贴板自动粘贴",
                      "AI 划词分析",
                      "菜单栏管理 (iBar)",
                      "双击修饰键快捷键",
                    ],
                    status: platformInfo?.permissions.accessibility ?? "unknown",
                  },
                  {
                    kind: "input_monitoring" as PermissionKind,
                    title: "输入监控权限 (Input Monitoring)",
                    desc: "用于监听双击单个修饰键（如 Ctrl+Ctrl）快捷键；已授「辅助功能」时可替代。",
                    modules: ["全局快捷键（双击修饰键）"],
                    status: platformInfo?.permissions.inputMonitoring ?? "unknown",
                  },
                  {
                    kind: "notifications" as PermissionKind,
                    title: "系统通知权限 (Notifications)",
                    desc: "用于番茄钟倒计时结束、久坐喝水提醒与任务完成通知。",
                    modules: ["番茄钟 / 倒计时"],
                    status: notifStatus,
                  },
                ].map((row) => {
                  const highlighted = focusedPerm === row.kind;
                  const coveredByAx =
                    row.kind === "input_monitoring" &&
                    row.status === "denied" &&
                    platformInfo?.permissions.accessibility === "granted";
                  return (
                    <div
                      key={row.kind}
                      data-perm-kind={row.kind}
                      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3 py-3 transition-colors ${
                        highlighted
                          ? "border-[var(--accent)]/50 bg-[var(--accent-soft)]/60 ring-1 ring-[var(--accent)]/30"
                          : "border-transparent border-b-[var(--border-subtle)] last:border-b-transparent"
                      }`}
                    >
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="text-[13px] font-medium text-[var(--text-primary)]">
                            {row.title}
                          </span>
                          {coveredByAx ? (
                            <Badge tone="green">已由辅助功能覆盖</Badge>
                          ) : (
                            permBadge(row.status)
                          )}
                        </div>
                        <p className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">{row.desc}</p>
                        <div className="mt-1.5 flex flex-wrap gap-1">
                          {row.modules.map((mod) => (
                            <Badge key={mod} tone="neutral" className="text-[10px]">
                              {mod}
                            </Badge>
                          ))}
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1.5">
                        {row.kind === "notifications" &&
                          isTauri() &&
                          row.status !== "granted" && (
                            <Button
                              size="xs"
                              variant="primary"
                              onClick={() => void handleRequestNotifPermission()}
                            >
                              请求授权
                            </Button>
                          )}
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
                    </div>
                  );
                })}
              </div>
            </SectionCard>

            <SectionCard title="运行环境与原生引擎">
              <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">平台 / 架构</div>
                  <div className="mt-1 font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                    {platformInfo ? `${platformInfo.os} / ${platformInfo.arch}` : "—"}
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">
                    {platformInfo?.os === "windows"
                      ? "Windows.Media.Ocr"
                      : isMac
                        ? "Apple Vision OCR"
                        : "系统原生 OCR"}
                  </div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasSwift ? "green" : "neutral"}>
                      {platformInfo?.hasSwift ? (isMac ? "内置可用" : "可用") : "不可用"}
                    </Badge>
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Tesseract OCR</div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasTesseract ? "green" : "neutral"}>
                      {platformInfo?.hasTesseract ? "可用" : "未安装"}
                    </Badge>
                  </div>
                </div>
                <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--cindy-surface-hover-soft)] p-3">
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
                <span>
                  授权 macOS 屏幕录制 / 辅助功能 / 输入监控权限后，切回本页会自动刷新；若状态仍未更新请完全退出并重启应用。
                </span>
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
                <code className="min-w-0 flex-1 truncate rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11.5px] text-[var(--text-secondary)]">
                  {platformInfo?.dataDir || "—"}
                </code>
                <Button
                  variant="secondary"
                  disabled={!isTauri() || !platformInfo?.dataDir}
                  onClick={() => {
                    if (platformInfo?.dataDir) {
                      void revealInFileManager(platformInfo.dataDir).catch((e) => {
                        toast(`无法打开数据目录: ${String(e)}`, "error");
                      });
                    }
                  }}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  {isMac ? "在访达中显示" : "在文件管理器中显示"}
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
