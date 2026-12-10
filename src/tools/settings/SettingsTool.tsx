import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowRight,
  CheckCircle2,
  ClipboardList,
  Copy,
  Database,
  Download,
  ExternalLink,
  FolderOpen,
  KeyRound,
  Keyboard,
  LayoutGrid,
  Palette,
  PanelTop,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import { ToolIcon } from "@/components/ToolIcon";
import { TrayStatusIcon, type TrayVisualStateId } from "@/components/TrayStatusIcon";
import {
  AlertBanner,
  Badge,
  Button,
  CopyButton,
  PermissionNotice,
  SectionCard,
  SegmentedControl,
  Toggle,
  ToolShell,
} from "@/components/ui";
import { AiSettingsSection } from "@/tools/settings/AiSettingsSection";
import {
  formatShortcutDisplay,
  formatShortcutToken,
  isDoubleTapShortcut,
  shortcutKeyTokens,
} from "@/lib/shortcut";
import { api, copyText, isTauri, pickSavePath, revealInFileManager } from "@/lib/tauri";
import { CATEGORY_LABELS, CATEGORY_ORDER, TOOL_REGISTRY } from "@/lib/toolRegistry";
import { useAppStore } from "@/store/useAppStore";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type PermissionKind,
  type SigningCertStatus,
  type ToolCategory,
} from "@/types/tools";
import signingCertUrl from "../../../docs/DevDeck-Code-Signing.cer?url";

const DEFAULT_SIGNING_CERT: SigningCertStatus = {
  name: "DevDeck Code Signing",
  sha1: "C94602CFC24D7184971E86F563F701F9145435DF",
  validFrom: "2026-12-03",
  validUntil: "2036-11-30",
  status: "unknown",
};

const XATTR_CLEAR_CMD = "xattr -cr /Applications/Doraemon.app";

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

const SHORTCUT_ITEMS: Array<{ key: string; label: string; desc: string }> = [
  { key: "palette", label: "全局命令面板", desc: "呼出 / 隐藏悬浮 Spotlight 搜索框" },
  { key: "clipboard", label: "剪贴板悬浮窗", desc: "呼出 / 隐藏独立剪贴板历史小窗" },
  { key: "ai_analyze", label: "AI 划词分析", desc: "读取当前选中文本并呼出 AI 流式分析浮窗" },
  { key: "hidden_bar", label: "iBar 菜单栏收纳", desc: "展开 / 收起 macOS 菜单栏隐藏图标或悬浮副栏" },
  { key: "screenshot", label: "区域截图与标注", desc: "打开全屏截图遮罩并框选" },
  { key: "color_picker", label: "屏幕取色器", desc: "启动像素放大镜吸管取色" },
  { key: "ocr", label: "截图 OCR 识字", desc: "框选区域离线提取文字" },
  { key: "screen_translate", label: "网页整页翻译（浏览器扩展）", desc: "在已连接 Doraemon 扩展的 Chrome / Edge / Arc 等浏览器中切换当前网页沉浸式翻译" },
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

function soloModifierFromEvent(
  e: Pick<KeyboardEvent, "code" | "key">,
  isMac: boolean,
): string | null {
  if (e.code === "ControlLeft" || e.code === "ControlRight" || e.key === "Control") return "Ctrl";
  if (e.code === "ShiftLeft" || e.code === "ShiftRight" || e.key === "Shift") return "Shift";
  if (e.code === "AltLeft" || e.code === "AltRight" || e.key === "Alt") return "Alt";
  if (e.code === "MetaLeft" || e.code === "MetaRight" || e.key === "Meta") {
    return isMac ? "Cmd" : "Super";
  }
  return null;
}

function hasOtherModifier(
  e: Pick<KeyboardEvent, "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  mod: string,
): boolean {
  if (mod === "Ctrl") return e.metaKey || e.altKey || e.shiftKey;
  if (mod === "Shift") return e.metaKey || e.ctrlKey || e.altKey;
  if (mod === "Alt") return e.metaKey || e.ctrlKey || e.shiftKey;
  return e.ctrlKey || e.altKey || e.shiftKey;
}

function eventToAccelerator(
  e: Pick<KeyboardEvent, "key" | "code" | "metaKey" | "ctrlKey" | "altKey" | "shiftKey">,
  isMac: boolean,
): string | null {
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

const LIGHT_THEME_MINI: MiniWindowProps = {
  bg: "#F2F2ED",
  sidebar: "#EAEAE4",
  bar: "#C9C9C2",
  card: "#FDFDF8",
  dot: "#B5B5AE",
};

const DARK_THEME_MINI: MiniWindowProps = {
  bg: "#181818",
  sidebar: "#141414",
  bar: "#3A3A3A",
  card: "#242424",
  dot: "#4F4F4F",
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

function ModeThumbnail({ mode }: { mode: AppSettings["theme"] }) {
  if (mode === "light") {
    return (
      <div className="h-[58px] w-[92px] overflow-hidden rounded-[9px] border border-black/10">
        <MiniWindow {...LIGHT_THEME_MINI} />
      </div>
    );
  }
  if (mode === "dark") {
    return (
      <div className="h-[58px] w-[92px] overflow-hidden rounded-[9px] border border-white/12">
        <MiniWindow {...DARK_THEME_MINI} />
      </div>
    );
  }
  return (
    <div className="relative h-[58px] w-[92px] overflow-hidden rounded-[9px] border border-[var(--border-color)]">
      <div className="absolute inset-0">
        <MiniWindow {...LIGHT_THEME_MINI} />
      </div>
      <div
        className="absolute inset-0"
        style={{ clipPath: "polygon(50% 0, 100% 0, 100% 100%, 50% 100%)" }}
      >
        <MiniWindow {...DARK_THEME_MINI} />
      </div>
      <div className="pointer-events-none absolute inset-y-0 left-1/2 w-px bg-[var(--border-strong)]" />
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

function certStatusBadge(status: string) {
  switch (status) {
    case "trusted":
      return (
        <Badge tone="green" className="gap-1">
          <CheckCircle2 className="h-3 w-3" />
          本机已信任
        </Badge>
      );
    case "installed_untrusted":
      return (
        <Badge tone="amber" className="gap-1">
          <ShieldAlert className="h-3 w-3" />
          已导入 · 待设信任
        </Badge>
      );
    case "not_installed":
      return (
        <Badge tone="red" className="gap-1">
          <ShieldAlert className="h-3 w-3" />
          本机未导入
        </Badge>
      );
    case "not_required":
      return <Badge tone="neutral">无需证书</Badge>;
    default:
      return <Badge tone="neutral">待检测</Badge>;
  }
}

export default function SettingsTool() {
  const theme = useAppStore((s) => s.settings.theme);
  const launchAtLogin = useAppStore((s) => s.settings.launchAtLogin);
  const autoConnectVpn = useAppStore((s) => s.settings.autoConnectVpn);
  const minimizeToTray = useAppStore((s) => s.settings.minimizeToTray);
  const startMinimized = useAppStore((s) => s.settings.startMinimized);
  const menubar = useAppStore((s) => s.settings.menubar);
  const shortcuts = useAppStore((s) => s.settings.shortcuts);
  const clipboardMaxItems = useAppStore((s) => s.settings.clipboardMaxItems);
  const clipboardPollMs = useAppStore((s) => s.settings.clipboardPollMs);
  const clipboardIgnoredApps = useAppStore((s) => s.settings.clipboardIgnoredApps);
  const disabledTools = useAppStore((s) => s.settings.disabledTools);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const setThemeWithTransition = useAppStore((s) => s.setThemeWithTransition);
  const performanceMode = useAppStore((s) => s.performanceMode);
  const setPerformanceMode = useAppStore((s) => s.setPerformanceMode);
  const shortcutWarnings = useAppStore((s) => s.shortcutWarnings);
  const platformInfo = useAppStore((s) => s.platformInfo);
  const refreshSettings = useAppStore((s) => s.refreshSettings);
  const refreshPlatformInfo = useAppStore((s) => s.refreshPlatformInfo);
  const toast = useAppStore((s) => s.toast);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);

  const [tab, setTab] = useState<SettingsTab>("general");
  const [focusedPerm, setFocusedPerm] = useState<PermissionKind | null>(null);
  const [previewTrayState, setPreviewTrayState] = useState<TrayVisualStateId>("recording");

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

  const isMac =
    platformInfo?.os === "macos" ||
    (typeof navigator !== "undefined" && navigator.platform.includes("Mac"));

  useEffect(() => {
    if (tab !== "shortcuts" && recordingKey !== null) {
      clearPendingTap();
      setRecordingKey(null);
    }
  }, [tab, recordingKey, clearPendingTap]);

  // Listen on window in capture phase: macOS WKWebView does not focus <button> on click by default.
  useEffect(() => {
    if (!recordingKey) return;
    const activeItem = SHORTCUT_ITEMS.find((i) => i.key === recordingKey);
    if (!activeItem) return;

    const finishCombo = (combo: string) => {
      const next = { ...shortcuts, [activeItem.key]: combo };
      void updateSettings({ shortcuts: next });
      setRecordingKey(null);
      toast(`已更新「${activeItem.label}」为 ${formatShortcutDisplay(combo, isMac)}`, "success");
    };

    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      e.preventDefault();
      e.stopPropagation();
      if (e.key === "Escape") {
        clearPendingTap();
        setRecordingKey(null);
        return;
      }
      if (e.key === "Backspace") {
        clearPendingTap();
        void updateSettings({ shortcuts: { ...shortcuts, [activeItem.key]: "" } });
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
      if (combo) finishCombo(combo);
    };

    const onKeyUp = (e: KeyboardEvent) => {
      const solo = soloModifierFromEvent(e, isMac);
      if (!solo) return;
      e.preventDefault();
      e.stopPropagation();
      const cur = tapStateRef.current;
      if (!cur || cur.mod !== solo) {
        clearPendingTap();
        return;
      }
      const now = Date.now();
      if (cur.stage === "down1") {
        if (now - cur.downAt <= DOUBLE_TAP_HOLD_MS && !hasOtherModifier(e, solo)) {
          tapStateRef.current = { stage: "up1", mod: solo, upAt: now };
          setPendingTapMod(solo);
          tapTimerRef.current = window.setTimeout(clearPendingTap, DOUBLE_TAP_GAP_MS);
        } else {
          clearPendingTap();
        }
      } else if (cur.stage === "down2") {
        clearPendingTap();
        if (now - cur.downAt <= DOUBLE_TAP_HOLD_MS && !hasOtherModifier(e, solo)) {
          finishCombo(`${solo}+${solo}`);
        }
      }
    };

    const onPointerDown = (e: PointerEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.closest("[data-shortcut-recorder]")) return;
      clearPendingTap();
      setRecordingKey(null);
    };

    const onWindowBlur = () => {
      clearPendingTap();
      setRecordingKey(null);
    };

    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("keyup", onKeyUp, true);
    window.addEventListener("pointerdown", onPointerDown, true);
    window.addEventListener("blur", onWindowBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("keyup", onKeyUp, true);
      window.removeEventListener("pointerdown", onPointerDown, true);
      window.removeEventListener("blur", onWindowBlur);
    };
  }, [recordingKey, shortcuts, isMac, clearPendingTap, updateSettings, toast]);

  const [newAppTag, setNewAppTag] = useState("");
  const [maxItemsDraft, setMaxItemsDraft] = useState(String(clipboardMaxItems));
  const [pollMsDraft, setPollMsDraft] = useState(String(clipboardPollMs));
  const [keepPinnedOnClear, setKeepPinnedOnClear] = useState(true);
  const [confirmClear, setConfirmClear] = useState(false);
  const [notifStatus, setNotifStatus] = useState<string>("unknown");
  const [signingCert, setSigningCert] = useState<SigningCertStatus>(DEFAULT_SIGNING_CERT);
  const [exportingCert, setExportingCert] = useState(false);
  const [refreshingPerms, setRefreshingPerms] = useState(false);
  const importInputRef = useRef<HTMLInputElement>(null);
  const contentScrollRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (focusedPerm) return;
    contentScrollRef.current?.scrollTo({ top: 0 });
  }, [tab, focusedPerm]);

  useEffect(() => {
    setMaxItemsDraft(String(clipboardMaxItems));
  }, [clipboardMaxItems]);

  useEffect(() => {
    setPollMsDraft(String(clipboardPollMs));
  }, [clipboardPollMs]);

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

  const checkSigningCert = useCallback(async () => {
    if (!isTauri()) {
      setSigningCert({
        ...DEFAULT_SIGNING_CERT,
        status: isMac ? "unknown" : "not_required",
      });
      return;
    }
    try {
      const res = await api.getSigningCertStatus();
      setSigningCert(res);
    } catch {
      setSigningCert((prev) => ({ ...prev, status: "unknown" }));
    }
  }, [isMac]);

  useEffect(() => {
    void checkNotifPermission();
  }, [checkNotifPermission]);

  useEffect(() => {
    if (tab !== "general") return;
    const syncQuietly = () => {
      void refreshSettings();
    };
    syncQuietly();
    window.addEventListener("focus", syncQuietly);
    return () => window.removeEventListener("focus", syncQuietly);
  }, [tab, refreshSettings]);

  useEffect(() => {
    if (tab !== "permissions") return;
    const syncQuietly = () => {
      void Promise.all([refreshPlatformInfo(), checkNotifPermission(), checkSigningCert()]);
    };
    syncQuietly();
    window.addEventListener("focus", syncQuietly);
    return () => window.removeEventListener("focus", syncQuietly);
  }, [tab, refreshPlatformInfo, checkNotifPermission, checkSigningCert]);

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
    await Promise.all([refreshPlatformInfo(), checkNotifPermission(), checkSigningCert()]);
    setRefreshingPerms(false);
    toast("权限与证书状态已刷新", "info");
  };

  const handleDownloadSigningCert = async () => {
    if (exportingCert) return;
    setExportingCert(true);
    try {
      if (isTauri()) {
        const targetPath = await pickSavePath({
          title: "保存应用签名公钥证书",
          defaultPath: "DevDeck-Code-Signing.cer",
          filters: [{ name: "X.509 公钥证书", extensions: ["cer"] }],
        });
        if (!targetPath) return;
        const savedPath = await api.exportSigningCert(targetPath);
        toast("公钥证书已保存，可发送给其他 Mac 或双击导入钥匙串", "success");
        void revealInFileManager(savedPath).catch(() => {});
        return;
      }
      const a = document.createElement("a");
      a.href = signingCertUrl;
      a.download = "DevDeck-Code-Signing.cer";
      a.click();
      toast("已开始下载 DevDeck-Code-Signing.cer", "success");
    } catch (e) {
      toast(`导出公钥证书失败: ${String(e)}`, "error");
    } finally {
      setExportingCert(false);
    }
  };

  const handleOpenCertInKeychain = async (openCert: boolean) => {
    try {
      await api.openSigningCertInKeychain(openCert);
      toast(
        openCert
          ? "已在钥匙串访问中打开证书，导入后请将「代码签名」设为「始终信任」"
          : "已打开钥匙串访问",
        "info",
      );
    } catch (e) {
      toast(`无法打开钥匙串访问: ${String(e)}`, "error");
    }
  };

  const commitMaxItems = () => {
    const parsed = Number(maxItemsDraft.trim());
    const clamped = Number.isFinite(parsed)
      ? Math.max(50, Math.min(5000, Math.round(parsed)))
      : clipboardMaxItems;
    setMaxItemsDraft(String(clamped));
    if (clamped !== clipboardMaxItems) {
      void updateSettings({ clipboardMaxItems: clamped });
    }
  };

  const commitPollMs = () => {
    const parsed = Number(pollMsDraft.trim());
    const clamped = Number.isFinite(parsed)
      ? Math.max(250, Math.min(10000, Math.round(parsed)))
      : clipboardPollMs;
    setPollMsDraft(String(clamped));
    if (clamped !== clipboardPollMs) {
      void updateSettings({ clipboardPollMs: clamped });
    }
  };

  const handleAddIgnoredApp = () => {
    const trimmed = newAppTag.trim();
    if (!trimmed) return;
    if (clipboardIgnoredApps.includes(trimmed)) {
      toast("该应用已在忽略列表中", "info");
      return;
    }
    void updateSettings({
      clipboardIgnoredApps: [...clipboardIgnoredApps, trimmed],
    });
    setNewAppTag("");
  };

  const handleRemoveIgnoredApp = (app: string) => {
    void updateSettings({
      clipboardIgnoredApps: clipboardIgnoredApps.filter((a) => a !== app),
    });
  };

  const disabledSet = useMemo(() => new Set(disabledTools), [disabledTools]);
  const enabledCount = TOOL_REGISTRY.length - disabledSet.size;

  const toggleToolEnabled = (toolId: string) => {
    const next = new Set(disabledTools);
    if (next.has(toolId)) next.delete(toolId);
    else next.add(toolId);
    void updateSettings({ disabledTools: Array.from(next) });
  };

  const setCategoryEnabled = (cat: ToolCategory, enabled: boolean) => {
    const catIds = TOOL_REGISTRY.filter((t) => t.category === cat).map((t) => t.id);
    const next = new Set(disabledTools);
    for (const id of catIds) {
      if (enabled) next.delete(id);
      else next.add(id);
    }
    void updateSettings({ disabledTools: Array.from(next) });
  };

  const buildBackupJson = async (): Promise<string> => {
    if (isTauri()) return api.exportAppData();
    const currentSettings = useAppStore.getState().settings;
    const safeSettings: AppSettings = {
      ...currentSettings,
      translator: { ...currentSettings.translator, apiKey: "" },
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
        const parsed = JSON.parse(text);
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
    Object.values(shortcuts).some((v) => isDoubleTapShortcut(v));

  const hasShortcutPermWarning = shortcutWarnings.some((w) => w.includes("权限"));

  const TABS: Array<{
    value: SettingsTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    badge?: string;
    warn?: boolean;
    warnTitle?: string;
  }> = [
    { value: "general", label: "外观与常规", icon: Palette },
    { value: "ai", label: "AI 模型", icon: Sparkles },
    { value: "menubar", label: isMac ? "菜单栏" : "系统托盘", icon: PanelTop },
    {
      value: "shortcuts",
      label: "全局快捷键",
      icon: Keyboard,
      warn: shortcutWarnings.length > 0,
      warnTitle: "存在快捷键冲突或注册警告",
    },
    { value: "clipboard", label: "剪贴板", icon: ClipboardList },
    {
      value: "modules",
      label: "模块管理",
      icon: LayoutGrid,
      badge: `${enabledCount}/${TOOL_REGISTRY.length}`,
    },
    {
      value: "permissions",
      label: "系统权限",
      icon: ShieldCheck,
      warn: hasMissingPerm,
      warnTitle: "存在未授予的 macOS 系统权限",
    },
    { value: "backup", label: "数据与备份", icon: Database },
  ];

  const themeOptions: Array<{
    value: AppSettings["theme"];
    label: string;
  }> = [
    { value: "light", label: "浅色" },
    { value: "dark", label: "深色" },
    { value: "system", label: "跟随系统" },
  ];

  const menubarIconStyle = menubar.iconStyle === "color" ? "color" : "template";
  const menubarLeftClick =
    menubar.leftClickAction === "menu" || menubar.leftClickAction === "main"
      ? menubar.leftClickAction
      : "popover";
  const menubarTitleMode = menubar.titleMode === "icon_only" ? "icon_only" : "compact";
  const activeTabLabel = TABS.find((t) => t.value === tab)?.label ?? "偏好设置";

  return (
    <ToolShell
      title="偏好设置"
      description="主题外观、开机自启、全局快捷键、工具模块开关、macOS 权限与数据备份"
      fullHeight
      flush
    >
      <div className="flex h-full min-h-0 flex-col md:flex-row">
        {/* Left vertical settings navigation */}
        <nav
          role="tablist"
          aria-label="偏好设置分类"
          aria-orientation="vertical"
          className="flex shrink-0 flex-row gap-1 overflow-x-auto border-b border-[var(--border-color)] bg-[var(--bg-surface)]/60 p-2.5 md:w-[188px] md:flex-col md:overflow-x-hidden md:overflow-y-auto md:border-r md:border-b-0 md:p-3"
        >
          {TABS.map((item) => {
            const Icon = item.icon;
            const active = tab === item.value;
            return (
              <button
                key={item.value}
                type="button"
                role="tab"
                aria-selected={active}
                onClick={() => {
                  setTab(item.value);
                  setRecordingKey(null);
                }}
                className={`group flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-left text-[12.5px] transition-colors md:w-full ${
                  active
                    ? "bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <span className="flex min-w-0 items-center gap-2">
                  <Icon
                    className={`h-4 w-4 shrink-0 transition-colors ${
                      active
                        ? "text-[var(--text-primary)]"
                        : "text-[var(--text-muted)] group-hover:text-[var(--text-secondary)]"
                    }`}
                  />
                  <span className="truncate">{item.label}</span>
                </span>
                {item.badge ? (
                  <span
                    className={`shrink-0 rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none tabular-nums ${
                      active
                        ? "bg-[var(--accent)]/15 text-[var(--accent-text)]"
                        : "bg-[var(--bg-chip)] text-[var(--text-muted)]"
                    }`}
                  >
                    {item.badge}
                  </span>
                ) : item.warn ? (
                  <span
                    className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                    title={item.warnTitle}
                  />
                ) : null}
              </button>
            );
          })}
        </nav>

        {/* Right full-height scrollable settings panel */}
        <div
          ref={contentScrollRef}
          role="tabpanel"
          aria-label={activeTabLabel}
          className="min-w-0 flex-1 overflow-y-auto px-6 py-5"
        >
          <div className="mx-auto w-full max-w-5xl">
            {/* AI Model & Selection */}
            {tab === "ai" && (
              <AiSettingsSection
                isMac={isMac}
                accessibilityStatus={platformInfo?.permissions.accessibility}
                onOpenAccessibility={() => jumpToPermission("accessibility")}
              />
            )}

            {/* Appearance & General */}
            {tab === "general" && (
              <div className="space-y-4">
                <SectionCard title="主题">
                  <div className="divide-y divide-[var(--border-subtle)]">
                    <div className="flex flex-wrap items-center justify-between gap-3 pb-3.5">
                      <div className="min-w-[220px] flex-1">
                        <div className="text-[13px] font-medium text-[var(--text-primary)]">
                          显示模式
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                          切换浅色（清透灰白）、深色（深邃石墨）或跟随系统外观
                        </div>
                      </div>

                  <div
                    role="radiogroup"
                    aria-label="显示模式"
                    className="flex shrink-0 items-center gap-2.5"
                  >
                    {themeOptions.map((opt) => {
                      const active = theme === opt.value;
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
                                ? "border-[var(--accent)]"
                                : "border-transparent group-hover:border-[var(--border-strong)]"
                            }`}
                          >
                            <ModeThumbnail mode={opt.value} />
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

                <div className="flex items-center justify-between gap-4 pt-3.5">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      低功耗性能模式
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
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
            </SectionCard>

            <SectionCard title="常规行为">
              <div className="divide-y divide-[var(--border-subtle)]">
                <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      开机自动启动
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      登录系统后自动在后台启动 Doraemon 并保持快捷键与剪贴板监听可用
                    </div>
                  </div>
                  <Toggle
                    label="开机自动启动"
                    checked={launchAtLogin}
                    onChange={(v) => void updateSettings({ launchAtLogin: v })}
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      自动连接 VPN
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      开启后尝试免密连接未连接的 VPN，并在启动时自动连接已开启「开机自启」的节点（需安装 macOS VPN 服务，可在 VPN 卡片上单独开关）
                    </div>
                  </div>
                  <Toggle
                    label="自动连接 VPN"
                    checked={autoConnectVpn}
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

                <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      关闭主窗口时最小化到托盘
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      点击关闭按钮仅隐藏窗口，不退出应用进程
                    </div>
                  </div>
                  <Toggle
                    label="最小化到托盘"
                    checked={minimizeToTray}
                    onChange={(v) => void updateSettings({ minimizeToTray: v })}
                  />
                </div>

                <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      启动时隐藏主窗口
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      静默驻留在菜单栏 / 系统托盘，按快捷键随时呼出
                    </div>
                  </div>
                  <Toggle
                    label="启动时隐藏主窗口"
                    checked={startMinimized}
                    onChange={(v) => void updateSettings({ startMinimized: v })}
                  />
                </div>
              </div>
            </SectionCard>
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
                    disabled={!menubar.enabled}
                    onClick={() => void api.toggleMenubarWindow().catch(() => {})}
                  >
                    预览快捷面板
                  </Button>
                ) : null
              }
            >
              <div className="divide-y divide-[var(--border-subtle)]">
                <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      {isMac ? "在顶部菜单栏显示本应用图标" : "在系统托盘显示本应用图标"}
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      {isMac
                        ? "关闭后会自动恢复 Dock 图标，避免应用无法唤起"
                        : "关闭后点击主窗口关闭按钮将直接退出应用"}
                    </div>
                  </div>
                  <Toggle
                    label="在顶部菜单栏显示本应用图标"
                    checked={menubar.enabled}
                    onChange={(v) =>
                      void updateSettings({
                        menubar: {
                          ...menubar,
                          enabled: v,
                          hideDockIcon: v ? menubar.hideDockIcon : false,
                        },
                      })
                    }
                  />
                </div>

                {isMac && (
                  <div className="flex flex-wrap items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                    <div className="min-w-0">
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">
                        图标样式
                      </div>
                      <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                        单色模板图标会自动适配 macOS 浅色 / 深色菜单栏与壁纸
                      </div>
                    </div>
                    <SegmentedControl
                      size="sm"
                      ariaLabel="菜单栏图标样式"
                      value={menubarIconStyle}
                      onChange={(next) =>
                        void updateSettings({
                          menubar: { ...menubar, iconStyle: next },
                        })
                      }
                      options={[
                        { value: "template", label: "单色模板（推荐）" },
                        { value: "color", label: "彩色图标" },
                      ]}
                    />
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      左键点击菜单栏图标
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      右键始终可展开原生快捷菜单
                    </div>
                  </div>
                  <SegmentedControl
                    size="sm"
                    ariaLabel="左键点击菜单栏图标"
                    value={menubarLeftClick}
                    onChange={(next) =>
                      void updateSettings({
                        menubar: { ...menubar, leftClickAction: next },
                      })
                    }
                    options={[
                      { value: "popover", label: "快捷面板" },
                      { value: "menu", label: "原生菜单" },
                      { value: "main", label: "主窗口" },
                    ]}
                  />
                </div>

                {isMac && (
                  <>
                    <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-[var(--text-primary)]">
                          隐藏 Dock 图标（纯菜单栏模式）
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                          主窗口隐藏后仅驻留顶部菜单栏，不占用程序坞位置
                        </div>
                      </div>
                      <Toggle
                        label="隐藏 Dock 图标"
                        checked={menubar.hideDockIcon}
                        onChange={(v) => {
                          if (v && !menubar.enabled) {
                            toast("请先开启菜单栏图标", "info");
                            return;
                          }
                          void updateSettings({
                            menubar: { ...menubar, hideDockIcon: v },
                          });
                        }}
                      />
                    </div>
                    {menubar.hideDockIcon && (
                      <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-[var(--text-primary)]">
                            打开主窗口时临时显示 Dock 图标
                          </div>
                          <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                            方便使用 ⌘Tab 切换主窗口，关闭主窗口后自动隐藏
                          </div>
                        </div>
                        <Toggle
                          label="打开主窗口时临时显示 Dock 图标"
                          checked={menubar.showDockWhenMainOpen}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...menubar, showDockWhenMainOpen: v },
                            })
                          }
                        />
                      </div>
                    )}
                  </>
                )}
              </div>
            </SectionCard>

            <SectionCard
              title={isMac ? "本应用菜单栏实时状态图标" : "本应用托盘实时状态图标"}
              extra={<Badge tone="blue">单图标切换</Badge>}
            >
              <div className="divide-y divide-[var(--border-subtle)]">
                {/* Interactive static single-icon preview strip */}
                <div className="pb-3.5">
                  <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                    <div className="min-w-0 text-[11.5px] text-[var(--text-muted)]">
                      <span>状态单图标预览</span>
                      <span className="mx-1.5 opacity-40">·</span>
                      <span className="font-medium text-[var(--text-primary)]">
                        {(
                          {
                            idle: "空闲默认（常规状态）",
                            recording: "录屏进行中（优先级 1）",
                            sync_error: "文件同步异常（优先级 2）",
                            sync_conflict: "文件同步冲突（优先级 3）",
                            pomodoro: "番茄钟专注（优先级 4）",
                            syncing: "文件同步中（优先级 5）",
                            keep_awake: "防休眠常亮（优先级 6）",
                          } as Record<TrayVisualStateId, string>
                        )[previewTrayState]}
                      </span>
                    </div>
                    <div className="flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-app)] p-1">
                      {(
                        [
                          { id: "idle", label: "空闲默认" },
                          { id: "recording", label: "录屏进行中" },
                          { id: "sync_error", label: "同步异常" },
                          { id: "sync_conflict", label: "同步冲突" },
                          { id: "pomodoro", label: "番茄钟" },
                          { id: "syncing", label: "同步中" },
                          { id: "keep_awake", label: "防休眠" },
                        ] as const
                      ).map((item) => {
                        const active = previewTrayState === item.id;
                        return (
                          <button
                            key={item.id}
                            type="button"
                            title={item.label}
                            aria-label={item.label}
                            onClick={() => setPreviewTrayState(item.id)}
                            className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors ${
                              active
                                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] [box-shadow:var(--seg-shadow)] ring-1 ring-[var(--accent)]"
                                : "text-[var(--text-primary)] opacity-70 hover:bg-[var(--bg-hover)] hover:opacity-100"
                            }`}
                          >
                            <TrayStatusIcon
                              state={item.id}
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={18}
                            />
                          </button>
                        );
                      })}
                    </div>
                  </div>
                </div>

                <div className="flex flex-wrap items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                  <div className="min-w-0">
                    <div className="text-[13px] font-medium text-[var(--text-primary)]">
                      状态展示方式
                    </div>
                    <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                      不同状态切换为对应的单个静态图标（统一配色），不再在右侧拼接多个文字或符号
                    </div>
                  </div>
                  <SegmentedControl
                    size="sm"
                    ariaLabel="状态展示方式"
                    value={menubarTitleMode}
                    onChange={(next) =>
                      void updateSettings({
                        menubar: { ...menubar, titleMode: next },
                      })
                    }
                    options={[
                      { value: "compact", label: "按状态切换单图标（推荐）" },
                      { value: "icon_only", label: "固定默认图标" },
                    ]}
                  />
                </div>

                {menubar.titleMode !== "icon_only" && (
                  <>
                    <div className="space-y-2 py-3.5">
                      <div className="flex flex-wrap items-center justify-between gap-2 pb-0.5 text-[11.5px] text-[var(--text-muted)]">
                        <span>参与单图标切换的状态（按展示优先级排序）</span>
                        <span>多状态并发时仅展示最上方一项，悬停可查看全部</span>
                      </div>

                      <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)]">
                            <TrayStatusIcon
                              state="recording"
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={17}
                            />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                                录屏进行中
                              </span>
                              <Badge tone="neutral" className="text-[10px]">
                                优先级 1
                              </Badge>
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                              录屏开启时切换为同心圆录屏口袋单图标
                            </div>
                          </div>
                        </div>
                        <Toggle
                          label="录屏进行中状态图标"
                          checked={menubar.titleShowRecorder}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...menubar, titleShowRecorder: v },
                            })
                          }
                        />
                      </div>

                      <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="inline-flex h-7 shrink-0 items-center gap-1 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-1.5 text-[var(--text-primary)]">
                            <TrayStatusIcon
                              state="sync_error"
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={16}
                            />
                            <TrayStatusIcon
                              state="sync_conflict"
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={16}
                            />
                            <TrayStatusIcon
                              state="syncing"
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={16}
                            />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                                文件同步状态（异常 / 冲突 / 同步中）
                              </span>
                              <Badge tone="neutral" className="text-[10px]">
                                优先级 2 / 5
                              </Badge>
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                              异常与冲突高于番茄钟，后台同步中位于番茄钟之后
                            </div>
                          </div>
                        </div>
                        <Toggle
                          label="文件同步状态图标"
                          checked={menubar.titleShowSync}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...menubar, titleShowSync: v },
                            })
                          }
                        />
                      </div>

                      <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)]">
                            <TrayStatusIcon
                              state="pomodoro"
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={17}
                            />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                                番茄钟专注计时
                              </span>
                              <Badge tone="neutral" className="text-[10px]">
                                优先级 3
                              </Badge>
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                              专注运行时切换为静态表盘口袋单图标
                            </div>
                          </div>
                        </div>
                        <Toggle
                          label="番茄钟状态图标"
                          checked={menubar.titleShowPomodoro}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...menubar, titleShowPomodoro: v },
                            })
                          }
                        />
                      </div>

                      <div className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5">
                        <div className="flex min-w-0 items-center gap-2.5">
                          <span className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)]">
                            <TrayStatusIcon
                              state="keep_awake"
                              iconStyle={isMac ? menubar.iconStyle : "color"}
                              size={17}
                            />
                          </span>
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                                防休眠常亮
                              </span>
                              <Badge tone="neutral" className="text-[10px]">
                                优先级 4
                              </Badge>
                            </div>
                            <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                              防休眠开启时切换为热杯口袋单图标，替代原 ☕ 符号
                            </div>
                          </div>
                        </div>
                        <Toggle
                          label="防休眠状态图标"
                          checked={menubar.titleShowKeepAwake}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...menubar, titleShowKeepAwake: v },
                            })
                          }
                        />
                      </div>
                    </div>

                    {isMac && menubar.titleShowPomodoro && (
                      <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                        <div className="min-w-0">
                          <div className="text-[13px] font-medium text-[var(--text-primary)]">
                            番茄钟右侧附带倒计时数字
                          </div>
                          <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                            默认关闭（保持纯单图标）；开启后仅当番茄钟为主状态时显示剩余时间（如 24:10）
                          </div>
                        </div>
                        <Toggle
                          label="番茄钟附带倒计时数字"
                          checked={menubar.titleShowPomodoroText}
                          onChange={(v) =>
                            void updateSettings({
                              menubar: { ...menubar, titleShowPomodoroText: v },
                            })
                          }
                        />
                      </div>
                    )}

                    <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
                      <div className="min-w-0">
                        <div className="text-[13px] font-medium text-[var(--text-primary)]">
                          多状态并发微点提示
                        </div>
                        <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                          多项任务同时运行时，在单图标右下角显示同色静态微点（不增加菜单栏宽度）
                        </div>
                      </div>
                      <Toggle
                        label="多状态并发微点提示"
                        checked={menubar.statusShowMultiDot}
                        onChange={(v) =>
                          void updateSettings({
                            menubar: { ...menubar, statusShowMultiDot: v },
                          })
                        }
                      />
                    </div>
                  </>
                )}
              </div>
            </SectionCard>

            {isMac && (
              <AlertBanner
                tone="info"
                action={
                  <Button size="xs" variant="secondary" onClick={() => setActiveTool("menubar")}>
                    打开菜单栏管理
                    <ArrowRight className="h-3 w-3" />
                  </Button>
                }
              >
                如需查看、搜索和收纳系统顶部菜单栏的所有应用图标（iBar），请使用独立模块。
              </AlertBanner>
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
              <div role="alert" className="mb-3.5">
                <AlertBanner
                  tone="warning"
                  title="部分全局快捷键注册失败或与其他应用冲突："
                >
                  <ul className="list-disc space-y-0.5 pl-4 text-[11.5px]">
                    {shortcutWarnings.map((w, i) => (
                      <li key={`${i}-${w}`}>{w}</li>
                    ))}
                  </ul>
                </AlertBanner>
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

            <p className="mb-3.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
              点击右侧快捷键框后按下组合键（需包含 ⌘ / Ctrl / Alt / Shift 之一）或双击单个修饰键（如{" "}
              <kbd className="rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                {isMac ? "⌃ ⌃" : "Ctrl+Ctrl"}
              </kbd>
              ）即可录制；按{" "}
              <kbd className="rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                Backspace
              </kbd>{" "}
              清空，按{" "}
              <kbd className="rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                Esc
              </kbd>{" "}
              取消录制。
            </p>
            <div className="divide-y divide-[var(--border-subtle)]">
              {SHORTCUT_ITEMS.map((item) => {
                const value = shortcuts[item.key] ?? "";
                const defaultVal = DEFAULT_SETTINGS.shortcuts[item.key] ?? "";
                const tokens = shortcutKeyTokens(value, isMac);
                const displayValue = formatShortcutDisplay(value, isMac);
                const displayDefault = formatShortcutDisplay(defaultVal, isMac);
                const isDoubleTap = isDoubleTapShortcut(value);
                const isModified = value !== defaultVal;
                const recording = recordingKey === item.key;
                const pendingLabel = pendingTapMod
                  ? formatShortcutToken(pendingTapMod, isMac)
                  : null;
                return (
                  <div
                    key={item.key}
                    className="flex flex-wrap items-center justify-between gap-3 py-3 first:pt-0 last:pb-0"
                  >
                    <div className="min-w-[200px] flex-1">
                      <div className="text-[13px] font-medium text-[var(--text-primary)]">
                        {item.label}
                      </div>
                      <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                        {item.desc}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center justify-end gap-1.5">
                      {isModified && (
                        <button
                          type="button"
                          title={`重置为默认 ${displayDefault}`}
                          aria-label={`重置「${item.label}」为默认快捷键 ${displayDefault}`}
                          onClick={() => {
                            if (recording) {
                              clearPendingTap();
                              setRecordingKey(null);
                            }
                            void updateSettings({
                              shortcuts: { ...shortcuts, [item.key]: defaultVal },
                            });
                          }}
                          className="inline-flex h-8 w-8 shrink-0 cursor-pointer items-center justify-center rounded-full border border-transparent text-[var(--text-muted)] transition-colors hover:border-[var(--border-color)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          <RotateCcw className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        data-shortcut-recorder={item.key}
                        title={
                          recording
                            ? "按下组合键或双击修饰键录制（Esc 取消）"
                            : `点击录制快捷键 · 当前: ${displayValue}`
                        }
                        onClick={(e) => {
                          clearPendingTap();
                          if (recording) {
                            setRecordingKey(null);
                          } else {
                            e.currentTarget.focus();
                            setRecordingKey(item.key);
                          }
                        }}
                        className={`inline-flex h-8 w-[184px] shrink-0 cursor-pointer items-center justify-center gap-1 rounded-full border px-3 text-[11.5px] transition-colors focus:outline-none ${
                          recording
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] shadow-[0_0_0_3px_var(--accent-soft)]"
                            : tokens.length === 0
                              ? "border-dashed border-[var(--border-color)] bg-transparent text-[var(--text-muted)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-secondary)]"
                              : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)]"
                        }`}
                      >
                        {recording ? (
                          <span className="inline-flex items-center gap-1.5 font-medium">
                            <Keyboard className="h-3.5 w-3.5 shrink-0 opacity-80" />
                            <span>
                              {pendingLabel ? `再按一次 ${pendingLabel}…` : "请按下组合键…"}
                            </span>
                          </span>
                        ) : tokens.length === 0 ? (
                          <span>未绑定</span>
                        ) : (
                          <span className="inline-flex items-center gap-1">
                            {isDoubleTap && (
                              <span className="mr-0.5 text-[10.5px] font-normal text-[var(--text-muted)]">
                                双击
                              </span>
                            )}
                            {tokens.map((tok, idx) => (
                              <kbd
                                key={`${idx}-${tok}`}
                                className="inline-flex h-[22px] min-w-[24px] items-center justify-center rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-2 font-mono text-[11.5px] font-medium leading-none text-[var(--text-primary)] [box-shadow:var(--btn-secondary-shadow)]"
                              >
                                {tok}
                              </kbd>
                            ))}
                          </span>
                        )}
                      </button>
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
                  <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--text-primary)]">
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
                    className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] tabular-nums"
                  />
                  <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
                    范围 50–5000，失焦或按回车保存；超出上限时自动淘汰最旧的未收藏记录。
                  </p>
                </div>

                <div>
                  <label className="mb-1.5 block text-[12.5px] font-medium text-[var(--text-primary)]">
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
                    className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] tabular-nums"
                  />
                  <p className="mt-1.5 text-[11px] leading-relaxed text-[var(--text-muted)]">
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
              <p className="mb-3 text-[12px] leading-relaxed text-[var(--text-muted)]">
                当以下应用位于前台时，复制的敏感内容（如密码、密钥）不会被写入剪贴板历史。
              </p>
              <div className="mb-3 flex flex-wrap gap-1.5">
                {clipboardIgnoredApps.map((app) => (
                  <span
                    key={app}
                    className="inline-flex h-7 items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 text-[12px] text-[var(--text-primary)]"
                  >
                    <span>{app}</span>
                    <button
                      type="button"
                      onClick={() => handleRemoveIgnoredApp(app)}
                      aria-label={`移除 ${app}`}
                      className="inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {clipboardIgnoredApps.length === 0 && (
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
                  className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                />
                <Button size="sm" variant="secondary" onClick={handleAddIgnoredApp}>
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
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-3 text-[12.5px] [box-shadow:var(--card-shadow)]">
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
                  <div className="grid grid-cols-[repeat(auto-fill,minmax(240px,1fr))] gap-2">
                    {tools.map((tool) => {
                      const enabled = !disabledSet.has(tool.id);
                      return (
                        <div
                          key={tool.id}
                          className={`flex items-center justify-between gap-3 rounded-lg border px-3 py-2.5 transition-colors ${
                            enabled
                              ? "border-[var(--border-subtle)] bg-[var(--bg-subtle)]/75 hover:border-[var(--border-color)]"
                              : "border-[var(--border-subtle)] bg-transparent opacity-55"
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
              <div className="divide-y divide-[var(--border-subtle)]">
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
                      className={
                        highlighted
                          ? "-mx-2 my-1 flex flex-wrap items-center justify-between gap-3 rounded-lg bg-[var(--accent-soft)] px-3 py-3 ring-1 ring-[var(--accent-border)] transition-colors"
                          : "flex flex-wrap items-center justify-between gap-3 py-3.5 first:pt-0 last:pb-0 transition-colors"
                      }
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
                        <p className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                          {row.desc}
                        </p>
                        <div className="mt-2 flex flex-wrap gap-1">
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

            <SectionCard
              title="应用签名公钥证书（分发与更新保权）"
              description="用于固定 macOS 应用签名身份，避免每次更新重装后丢失辅助功能、屏幕录制与输入监控权限"
              extra={certStatusBadge(signingCert.status)}
            >
              <div className="space-y-3.5">
                {/* Cert metadata & download actions */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                  <div className="flex min-w-0 items-start gap-3">
                    <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)]">
                      <KeyRound className="h-4 w-4" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex flex-wrap items-center gap-2">
                        <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                          {signingCert.name}
                        </span>
                        <Badge tone="neutral">仅公钥 · 不含私钥</Badge>
                        <span className="text-[11px] text-[var(--text-muted)]">
                          有效期 {signingCert.validFrom} ~ {signingCert.validUntil}
                        </span>
                      </div>
                      <div className="mt-1 flex flex-wrap items-center gap-2 text-[11px] text-[var(--text-muted)]">
                        <span className="min-w-0 break-all font-mono text-[var(--text-secondary)]">
                          SHA-1: {signingCert.sha1}
                        </span>
                        <CopyButton text={signingCert.sha1} label="复制指纹" size="xs" />
                      </div>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="primary"
                      disabled={exportingCert}
                      onClick={() => void handleDownloadSigningCert()}
                    >
                      <Download className="h-3 w-3" />
                      下载公钥证书 (.cer)
                    </Button>
                    {isMac && isTauri() && (
                      <>
                        <Button
                          size="xs"
                          variant="secondary"
                          onClick={() => void handleOpenCertInKeychain(true)}
                        >
                          <KeyRound className="h-3 w-3" />
                          一键导入钥匙串
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => void handleOpenCertInKeychain(false)}
                        >
                          <ExternalLink className="h-3 w-3" />
                          打开钥匙串访问
                        </Button>
                      </>
                    )}
                  </div>
                </div>

                {/* Step-by-step installation & trust instructions */}
                <div className="space-y-2.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-chip)] font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                      1
                    </span>
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">下载并导入公钥证书：</span>
                      分发给其他 Mac 时将下载的{" "}
                      <code className="rounded-md bg-[var(--bg-chip)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                        DevDeck-Code-Signing.cer
                      </code>{" "}
                      一并发送，接收方双击导入「钥匙串访问」（本机可直接点上方「一键导入钥匙串」）。
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-chip)] font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                      2
                    </span>
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">仅信任「代码签名」：</span>
                      在「钥匙串访问」中双击{" "}
                      <code className="rounded-md bg-[var(--bg-chip)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                        {signingCert.name}
                      </code>{" "}
                      → 展开 <strong className="text-[var(--text-primary)]">信任</strong> →{" "}
                      <strong className="text-[var(--text-primary)]">仅将「代码签名」改为「始终信任」</strong>
                      （不要修改 SSL 或其他用途），完成后切回本页即可自动识别为「本机已信任」。
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-chip)] font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                      3
                    </span>
                    <div className="min-w-0 flex-1">
                      <div>
                        <span className="font-medium text-[var(--text-primary)]">首次打开解除隔离提示：</span>
                        自签名包未经 Apple 公证，首次从网盘或聊天工具下载打开若提示「无法验证开发者 / 已损坏」，可在{" "}
                        <strong className="text-[var(--text-primary)]">系统设置 → 隐私与安全性</strong>{" "}
                        点击「仍要打开」，或在终端执行：
                      </div>
                      <div className="mt-1.5 flex flex-wrap items-center gap-2">
                        <code className="rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-1 font-mono text-[11px] text-[var(--text-primary)]">
                          {XATTR_CLEAR_CMD}
                        </code>
                        <CopyButton text={XATTR_CLEAR_CMD} label="复制命令" size="xs" />
                      </div>
                    </div>
                  </div>

                  <div className="flex items-start gap-2.5">
                    <span className="mt-0.5 inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-full bg-[var(--bg-chip)] font-mono text-[10.5px] font-semibold text-[var(--text-primary)]">
                      4
                    </span>
                    <div className="min-w-0">
                      <span className="font-medium text-[var(--text-primary)]">首次授权与后续更新：</span>
                      若此前装过未签名版，先在上方各项系统权限里选中旧的{" "}
                      <code className="rounded-md bg-[var(--bg-chip)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                        Doraemon
                      </code>{" "}
                      点 <code className="font-mono">-</code> 移除后重新勾选；后续使用同一证书签名的新版本直接覆盖{" "}
                      <code className="rounded-md bg-[var(--bg-chip)] px-1.5 py-0.5 font-mono text-[11px] text-[var(--text-primary)]">
                        /Applications/Doraemon.app
                      </code>{" "}
                      即可保留全部权限，无需重复导入证书。
                    </div>
                  </div>
                </div>

                <div className="flex items-center gap-1.5 border-t border-[var(--border-subtle)] pt-3 text-[11.5px] text-[var(--text-muted)]">
                  <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
                  <span>
                    安全说明：此处导出的 <code className="font-mono">.cer</code> 仅包含公钥，可放心随安装包分发；签名私钥 <code className="font-mono">.p12</code> 仅留在打包机本地，切勿外传。
                  </span>
                </div>
              </div>
            </SectionCard>

            <SectionCard title="运行环境与原生引擎">
              <div className="grid grid-cols-2 gap-3 lg:grid-cols-4">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">平台 / 架构</div>
                  <div className="mt-1 font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                    {platformInfo ? `${platformInfo.os} / ${platformInfo.arch}` : "—"}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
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
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">Tesseract OCR</div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasTesseract ? "green" : "neutral"}>
                      {platformInfo?.hasTesseract ? "可用" : "未安装"}
                    </Badge>
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="text-[11px] text-[var(--text-muted)]">FFmpeg 录屏</div>
                  <div className="mt-1">
                    <Badge tone={platformInfo?.hasFfmpeg ? "green" : "neutral"}>
                      {platformInfo?.hasFfmpeg ? "可用" : "未安装"}
                    </Badge>
                  </div>
                </div>
              </div>
              <div className="mt-3 flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
                <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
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
              <p className="mb-3.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                导出或恢复偏好设置、文本片段、悬浮便签、颜色历史、Hosts 方案等本地 SQLite 数据（不含大体积剪贴板图片文件）。
              </p>
              <div className="flex flex-wrap items-center gap-2">
                <Button size="sm" variant="primary" onClick={() => void handleExport()}>
                  <Download className="h-3.5 w-3.5" />
                  导出 JSON 备份
                </Button>
                <Button size="sm" variant="secondary" onClick={() => void handleCopyBackup()}>
                  <Copy className="h-3.5 w-3.5" />
                  复制备份 JSON
                </Button>
                <Button size="sm" variant="secondary" onClick={() => importInputRef.current?.click()}>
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
              <div className="flex flex-wrap items-center justify-between gap-2.5">
                <code className="flex h-8 min-w-0 flex-1 items-center rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 font-mono text-[11.5px] text-[var(--text-secondary)]">
                  <span className="truncate">{platformInfo?.dataDir || "—"}</span>
                </code>
                <Button
                  size="sm"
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
                      className="rounded-[4px] accent-[var(--accent)]"
                    />
                    <span>保留已收藏的重要记录</span>
                  </label>
                </div>
                {confirmClear ? (
                  <div className="flex items-center gap-2">
                    <Button size="sm" variant="secondary" onClick={() => setConfirmClear(false)}>
                      取消
                    </Button>
                    <Button size="sm" variant="danger" onClick={() => void handleClearClipboard()}>
                      确认清空
                    </Button>
                  </div>
                ) : (
                  <Button size="sm" variant="danger" onClick={() => setConfirmClear(true)}>
                    <Trash2 className="h-3.5 w-3.5" />
                    清空历史
                  </Button>
                )}
              </div>
            </SectionCard>
          </div>
        )}
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
