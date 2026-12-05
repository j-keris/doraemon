import React, { useEffect, useRef, useState } from "react";
import {
  CheckCircle2,
  Clock,
  ExternalLink,
  Info,
  Keyboard,
  RefreshCw,
  ShieldAlert,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  NativeOnlyNotice,
  SectionCard,
  ToolShell,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

interface WindowPresetDef {
  id: string;
  label: string;
  sub: string;
  group: "halves" | "full" | "quarters" | "thirds";
  shortcutKey?: string;
  /** Fractional rectangle inside miniature display (0..1) */
  rect: { x: number; y: number; w: number; h: number };
}

const PRESETS: WindowPresetDef[] = [
  // Halves (4)
  {
    id: "left_half",
    label: "左半屏",
    sub: "50% 左",
    group: "halves",
    shortcutKey: "win_left",
    rect: { x: 0, y: 0, w: 0.5, h: 1 },
  },
  {
    id: "right_half",
    label: "右半屏",
    sub: "50% 右",
    group: "halves",
    shortcutKey: "win_right",
    rect: { x: 0.5, y: 0, w: 0.5, h: 1 },
  },
  {
    id: "top_half",
    label: "上半屏",
    sub: "50% 上",
    group: "halves",
    rect: { x: 0, y: 0, w: 1, h: 0.5 },
  },
  {
    id: "bottom_half",
    label: "下半屏",
    sub: "50% 下",
    group: "halves",
    rect: { x: 0, y: 0.5, w: 1, h: 0.5 },
  },
  // Maximize & Center (3)
  {
    id: "maximize",
    label: "最大化",
    sub: "铺满工作区",
    group: "full",
    shortcutKey: "win_max",
    rect: { x: 0, y: 0, w: 1, h: 1 },
  },
  {
    id: "almost_maximize",
    label: "几乎最大化",
    sub: "留边 90%",
    group: "full",
    rect: { x: 0.06, y: 0.07, w: 0.88, h: 0.86 },
  },
  {
    id: "center",
    label: "居中显示",
    sub: "黄金比例",
    group: "full",
    shortcutKey: "win_center",
    rect: { x: 0.16, y: 0.14, w: 0.68, h: 0.72 },
  },
  // Quarters (4)
  {
    id: "top_left",
    label: "左上角",
    sub: "1/4 左上",
    group: "quarters",
    rect: { x: 0, y: 0, w: 0.5, h: 0.5 },
  },
  {
    id: "top_right",
    label: "右上角",
    sub: "1/4 右上",
    group: "quarters",
    rect: { x: 0.5, y: 0, w: 0.5, h: 0.5 },
  },
  {
    id: "bottom_left",
    label: "左下角",
    sub: "1/4 左下",
    group: "quarters",
    rect: { x: 0, y: 0.5, w: 0.5, h: 0.5 },
  },
  {
    id: "bottom_right",
    label: "右下角",
    sub: "1/4 右下",
    group: "quarters",
    rect: { x: 0.5, y: 0.5, w: 0.5, h: 0.5 },
  },
  // Thirds (5)
  {
    id: "left_third",
    label: "左三分之一",
    sub: "33% 左",
    group: "thirds",
    rect: { x: 0, y: 0, w: 1 / 3, h: 1 },
  },
  {
    id: "center_third",
    label: "中三分之一",
    sub: "33% 中",
    group: "thirds",
    rect: { x: 1 / 3, y: 0, w: 1 / 3, h: 1 },
  },
  {
    id: "right_third",
    label: "右三分之一",
    sub: "33% 右",
    group: "thirds",
    rect: { x: 2 / 3, y: 0, w: 1 / 3, h: 1 },
  },
  {
    id: "left_two_thirds",
    label: "左三分之二",
    sub: "67% 左",
    group: "thirds",
    rect: { x: 0, y: 0, w: 2 / 3, h: 1 },
  },
  {
    id: "right_two_thirds",
    label: "右三分之二",
    sub: "67% 右",
    group: "thirds",
    rect: { x: 1 / 3, y: 0, w: 2 / 3, h: 1 },
  },
];

const GROUPS: { id: WindowPresetDef["group"]; title: string; cols: string }[] = [
  { id: "halves", title: "二分屏 (Halves)", cols: "grid-cols-2 sm:grid-cols-4" },
  { id: "full", title: "全屏与居中 (Maximize & Center)", cols: "grid-cols-2 sm:grid-cols-3" },
  { id: "quarters", title: "四分屏 (Quarters)", cols: "grid-cols-2 sm:grid-cols-4" },
  { id: "thirds", title: "三分屏 (Thirds)", cols: "grid-cols-2 sm:grid-cols-3 lg:grid-cols-5" },
];

const BOUND_SHORTCUTS = [
  { key: "win_left", label: "左半屏" },
  { key: "win_right", label: "右半屏" },
  { key: "win_max", label: "最大化" },
  { key: "win_center", label: "居中" },
] as const;

function formatShortcutLabel(raw: string): string {
  return raw
    .replaceAll("CmdOrCtrl", "⌘")
    .replaceAll("Cmd", "⌘")
    .replaceAll("Alt", "⌥")
    .replaceAll("Ctrl", "⌃")
    .replaceAll("Shift", "⇧")
    .replaceAll("Left", "←")
    .replaceAll("Right", "→")
    .replaceAll("Up", "↑")
    .replaceAll("Down", "↓")
    .replaceAll("+", " ");
}

function MonitorTilePreview({
  rect,
  active,
}: {
  rect: WindowPresetDef["rect"];
  active?: boolean;
}) {
  const padX = 4;
  const topBar = 8;
  const padBottom = 4;
  const viewW = 96;
  const viewH = 60;
  const areaW = viewW - padX * 2;
  const areaH = viewH - topBar - padBottom;

  const rx = padX + rect.x * areaW + 1;
  const ry = topBar + rect.y * areaH + 1;
  const rw = Math.max(4, rect.w * areaW - 2);
  const rh = Math.max(4, rect.h * areaH - 2);

  return (
    <svg
      viewBox={`0 0 ${viewW} ${viewH}`}
      className="h-14 w-full max-w-[110px]"
      aria-hidden="true"
    >
      {/* Monitor frame */}
      <rect
        x="1"
        y="1"
        width={viewW - 2}
        height={viewH - 2}
        rx="5"
        fill="var(--bg-subtle)"
        stroke="var(--border-color)"
        strokeWidth="1.5"
      />
      {/* Top menu bar */}
      <line
        x1="2"
        y1={topBar}
        x2={viewW - 2}
        y2={topBar}
        stroke="var(--border-color)"
        strokeWidth="1"
      />
      <circle cx="6.5" cy="4.5" r="1.2" fill="var(--text-muted)" opacity="0.45" />
      <circle cx="10.5" cy="4.5" r="1.2" fill="var(--text-muted)" opacity="0.45" />
      <circle cx="14.5" cy="4.5" r="1.2" fill="var(--text-muted)" opacity="0.45" />
      {/* Subtle grid guides */}
      <rect
        x={padX}
        y={topBar + 1}
        width={areaW}
        height={areaH - 1}
        rx="2"
        fill="none"
        stroke="var(--border-color)"
        strokeDasharray="2 2"
        strokeWidth="0.7"
        opacity="0.7"
      />
      {/* Highlighted target rectangle */}
      <rect
        x={rx}
        y={ry}
        width={rw}
        height={rh}
        rx="2.5"
        fill="var(--accent)"
        fillOpacity={active ? 0.42 : 0.24}
        stroke="var(--accent)"
        strokeWidth="1.6"
        className="transition-all duration-150 group-hover:fill-opacity-40"
      />
    </svg>
  );
}

export default function WindowManagerTool() {
  const platformInfo = useAppStore((s) => s.platformInfo);
  const refreshPlatformInfo = useAppStore((s) => s.refreshPlatformInfo);
  const shortcuts = useAppStore((s) => s.settings.shortcuts);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const toast = useAppStore((s) => s.toast);

  const [delayedMode, setDelayedMode] = useState(false);
  const [pending, setPending] = useState<{ preset: WindowPresetDef; secondsLeft: number } | null>(
    null,
  );
  const [lastApplied, setLastApplied] = useState<string | null>(null);
  const [refreshingPerm, setRefreshingPerm] = useState(false);

  const timerRef = useRef<number | null>(null);
  const intervalRef = useRef<number | null>(null);

  const cancelPending = () => {
    if (timerRef.current !== null) {
      window.clearTimeout(timerRef.current);
      timerRef.current = null;
    }
    if (intervalRef.current !== null) {
      window.clearInterval(intervalRef.current);
      intervalRef.current = null;
    }
    setPending(null);
  };

  useEffect(() => {
    return () => cancelPending();
  }, []);

  const executePreset = async (preset: WindowPresetDef) => {
    if (!isTauri()) {
      toast("窗口分屏需通过 pnpm tauri dev 在桌面端使用", "info");
      return;
    }
    try {
      const msg = await api.applyWindowPreset(preset.id);
      setLastApplied(preset.id);
      toast(msg || `已应用「${preset.label}」`, "success");
    } catch (e) {
      toast(`窗口调整失败: ${String(e)}`, "error");
    }
  };

  const handleTrigger = (preset: WindowPresetDef) => {
    cancelPending();
    if (!isTauri()) {
      toast("窗口分屏需通过 pnpm tauri dev 在桌面端使用", "info");
      return;
    }
    if (!delayedMode) {
      void executePreset(preset);
      return;
    }
    setPending({ preset, secondsLeft: 2 });
    intervalRef.current = window.setInterval(() => {
      setPending((cur) =>
        cur && cur.secondsLeft > 1 ? { ...cur, secondsLeft: cur.secondsLeft - 1 } : cur,
      );
    }, 1000);
    timerRef.current = window.setTimeout(() => {
      cancelPending();
      void executePreset(preset);
    }, 2000);
  };

  const handleOpenAccessibility = async () => {
    if (!isTauri()) return;
    try {
      await api.openPermissionSettings("accessibility");
    } catch (e) {
      toast(`打开系统设置失败: ${String(e)}`, "error");
    }
  };

  const handleRefreshPerm = async () => {
    setRefreshingPerm(true);
    await refreshPlatformInfo();
    setRefreshingPerm(false);
  };

  const isMac = platformInfo?.os === "macos";
  const axStatus = platformInfo?.permissions.accessibility ?? "unknown";
  const showAxWarning = isTauri() && isMac && axStatus !== "granted";

  return (
    <ToolShell
      title="窗口分屏管理"
      description="16 种 Rectangle 风格窗口布局预设，支持全局快捷键与延迟触发测试"
      actions={
        <label className="inline-flex cursor-pointer items-center gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 text-[12px] font-medium text-[var(--text-primary)]">
          <input
            type="checkbox"
            checked={delayedMode}
            onChange={(e) => {
              setDelayedMode(e.target.checked);
              if (!e.target.checked) cancelPending();
            }}
            className="accent-[var(--accent)]"
          />
          <Clock className="h-3.5 w-3.5 text-[var(--accent)]" />
          延迟 2 秒（方便切换到目标窗口）
        </label>
      }
    >
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <NativeOnlyNotice message="当前运行在浏览器预览模式，全局窗口分屏（macOS Accessibility API）需通过 pnpm tauri dev 在桌面端使用。" />

        {/* macOS Accessibility Permission Banner */}
        {isTauri() && isMac && (
          <div
            className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-4 py-3 text-[12.5px] ${
              showAxWarning
                ? "border-amber-500/35 bg-amber-500/10 text-amber-800 dark:text-amber-200"
                : "border-emerald-500/30 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300"
            }`}
          >
            <div className="flex items-center gap-2.5">
              {showAxWarning ? (
                <ShieldAlert className="h-4.5 w-4.5 shrink-0" />
              ) : (
                <CheckCircle2 className="h-4.5 w-4.5 shrink-0" />
              )}
              <div>
                <span className="font-semibold">
                  {showAxWarning ? "需要 macOS 辅助功能权限" : "辅助功能权限已授权"}
                </span>
                <span className="ml-2 text-[12px] opacity-90">
                  {showAxWarning
                    ? "请在「系统设置 → 隐私与安全性 → 辅助功能」中勾选 Doraemon 后再调整其他应用窗口。"
                    : "可以正常调整任意前台应用窗口的位置与尺寸。"}
                </span>
              </div>
            </div>
            <div className="flex items-center gap-2">
              <Button
                size="xs"
                variant="secondary"
                disabled={refreshingPerm}
                onClick={() => void handleRefreshPerm()}
              >
                <RefreshCw className={`h-3 w-3 ${refreshingPerm ? "animate-spin" : ""}`} />
                刷新状态
              </Button>
              {showAxWarning && (
                <Button
                  size="xs"
                  variant="primary"
                  onClick={() => void handleOpenAccessibility()}
                >
                  <ExternalLink className="h-3 w-3" />
                  打开辅助功能设置
                </Button>
              )}
            </div>
          </div>
        )}

        {/* Active 2-second delayed trigger banner */}
        {pending && (
          <div className="flex items-center justify-between gap-3 rounded-xl border border-[var(--accent)]/40 bg-[var(--accent)]/10 px-4 py-2.5 text-[12.5px] text-[var(--accent)]">
            <div className="flex items-center gap-2 font-medium">
              <Clock className="h-4 w-4 animate-pulse" />
              <span>
                将在 <strong className="font-mono">{pending.secondsLeft}</strong> 秒后对当前最前窗口应用「
                {pending.preset.label}」——请立即 ⌘Tab 切换到目标窗口！
              </span>
            </div>
            <Button size="xs" variant="ghost" onClick={cancelPending}>
              <X className="h-3.5 w-3.5" />
              取消
            </Button>
          </div>
        )}

        {/* Explanation + Global Shortcuts Strip */}
        <SectionCard
          title="已绑定全局快捷键"
          extra={
            <Button size="xs" variant="ghost" onClick={() => setActiveTool("settings")}>
              <Keyboard className="h-3.5 w-3.5" />
              前往设置修改
            </Button>
          }
        >
          <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-4">
            {BOUND_SHORTCUTS.map((item) => (
              <div
                key={item.key}
                className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/50 px-3 py-2"
              >
                <span className="text-[12px] font-medium text-[var(--text-primary)]">
                  {item.label}
                </span>
                <kbd className="rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                  {shortcuts[item.key] ? formatShortcutLabel(shortcuts[item.key]) : "未绑定"}
                </kbd>
              </div>
            ))}
          </div>
          <p className="mt-2.5 flex items-center gap-1.5 text-[11.5px] text-[var(--text-muted)]">
            <Info className="h-3.5 w-3.5 shrink-0" />
            提示：在 Doraemon 内直接点击下方预设会调整当前最前活动窗口（默认即 Doraemon 本身）。若想测试其他应用，可开启右上角「延迟 2 秒」或直接使用全局快捷键。
          </p>
        </SectionCard>

        {/* 16 Visual Tile Preview Grids */}
        {GROUPS.map((group) => {
          const items = PRESETS.filter((p) => p.group === group.id);
          return (
            <SectionCard key={group.id} title={group.title}>
              <div className={`grid gap-3 ${group.cols}`}>
                {items.map((preset) => {
                  const isPending = pending?.preset.id === preset.id;
                  const isLast = lastApplied === preset.id;
                  const bound = preset.shortcutKey ? shortcuts[preset.shortcutKey] : undefined;
                  return (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => handleTrigger(preset)}
                      className={`group flex flex-col items-center rounded-xl border p-3 text-center transition ${
                        isPending
                          ? "border-[var(--accent)] bg-[var(--accent)]/10 ring-2 ring-[var(--accent)]/30"
                          : isLast
                            ? "border-[var(--accent)]/60 bg-[var(--accent)]/5"
                            : "border-[var(--border-color)] bg-[var(--bg-surface)] hover:border-[var(--accent)]/60 hover:bg-[var(--bg-subtle)]/60"
                      }`}
                    >
                      <MonitorTilePreview rect={preset.rect} active={isPending || isLast} />
                      <span className="mt-2 text-[12.5px] font-semibold text-[var(--text-primary)]">
                        {preset.label}
                      </span>
                      <div className="mt-0.5 flex items-center gap-1.5">
                        <span className="text-[10.5px] text-[var(--text-muted)]">{preset.sub}</span>
                        {bound && (
                          <Badge tone="neutral" className="px-1.5 py-0 font-mono text-[9.5px]">
                            {formatShortcutLabel(bound)}
                          </Badge>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            </SectionCard>
          );
        })}
      </div>
    </ToolShell>
  );
}
