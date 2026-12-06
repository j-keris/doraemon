import React, { useEffect, useRef, useState } from "react";
import { ArrowRight, Check, Copy, Info, ShieldAlert, X } from "lucide-react";
import { copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { PermissionKind } from "@/types/tools";

export function ToolShell({
  title,
  description,
  actions,
  children,
  fullHeight = false,
  flush = false,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  fullHeight?: boolean;
  flush?: boolean;
}) {
  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-app)]">
      <div
        data-tauri-drag-region
        className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--border-color)] bg-[var(--bg-app)] px-6 py-3"
      >
        <div className="min-w-0 select-none" data-tauri-drag-region>
          <h1
            data-tauri-drag-region
            className="truncate text-[16px] font-medium tracking-[-0.015em] text-[var(--text-primary)]"
          >
            {title}
          </h1>
          {description && (
            <p
              data-tauri-drag-region
              className="mt-0.5 truncate text-[12px] text-[var(--text-muted)]"
            >
              {description}
            </p>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div
        className={
          flush
            ? "flex-1 min-h-0 overflow-hidden"
            : fullHeight
              ? "flex-1 min-h-0 overflow-hidden px-6 py-4"
              : "flex-1 min-h-0 overflow-y-auto px-6 py-5"
        }
      >
        {children}
      </div>
    </div>
  );
}

export function SectionCard({
  title,
  extra,
  children,
  className = "",
}: {
  title?: string;
  extra?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <div
      className={`cindy-settings-card rounded-xl border [box-shadow:var(--card-shadow)] ${className}`}
    >
      {(title || extra) && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-3">
          {title && (
            <h2 className="text-[13.5px] font-medium tracking-[-0.01em] text-[var(--text-primary)]">
              {title}
            </h2>
          )}
          {extra && <div className="flex items-center gap-1.5">{extra}</div>}
        </div>
      )}
      <div className="p-4">{children}</div>
    </div>
  );
}

export function CopyButton({
  text,
  label = "复制",
  copiedLabel = "已复制",
  size = "sm",
  className = "",
  disabled = false,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  size?: "xs" | "sm";
  className?: string;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const toast = useAppStore((s) => s.toast);
  const timerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text || disabled) return;
    try {
      await copyText(text);
      setCopied(true);
      if (timerRef.current !== null) clearTimeout(timerRef.current);
      timerRef.current = setTimeout(() => {
        timerRef.current = null;
        setCopied(false);
      }, 1400);
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  const pad = size === "xs" ? "px-2.5 py-1 text-[11px]" : "px-3.5 py-1.5 text-[12px]";
  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={disabled || !text}
      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-black/[0.03] font-medium text-[var(--text-secondary)] transition-colors hover:border-[var(--cindy-border-strong)] hover:bg-black/[0.06] hover:text-[var(--text-primary)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-38 dark:bg-white/[0.04] dark:hover:bg-white/[0.08] ${pad} ${className}`}
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-emerald-500" />
      ) : (
        <Copy className="h-3.5 w-3.5 opacity-80" />
      )}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

export function Button({
  children,
  variant = "secondary",
  size = "sm",
  className = "",
  ...rest
}: React.ButtonHTMLAttributes<HTMLButtonElement> & {
  variant?: "primary" | "secondary" | "danger" | "ghost";
  size?: "xs" | "sm" | "md";
}) {
  const styles = {
    primary:
      "bg-[var(--cta-bg)] text-[var(--cta-fg)] border-transparent hover:bg-[var(--cta-bg-hover)] active:bg-[var(--cta-bg-active)]",
    secondary:
      "bg-black/[0.03] text-[var(--text-primary)] border-[var(--border-color)] hover:border-[var(--cindy-border-strong)] hover:bg-black/[0.06] dark:bg-white/[0.04] dark:hover:bg-white/[0.08]",
    danger:
      "bg-rose-500/10 text-rose-600 border-rose-500/25 hover:bg-rose-500/16 hover:border-rose-500/35 dark:bg-rose-500/12 dark:text-rose-300 dark:border-rose-500/30 dark:hover:bg-rose-500/20",
    ghost:
      "bg-transparent text-[var(--text-secondary)] border-transparent hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]",
  }[variant];
  const sizes = {
    xs: "px-2.5 py-1 text-[11px] gap-1 rounded-full",
    sm: "px-3.5 py-1.5 text-[12px] gap-1.5 rounded-full",
    md: "px-4.5 py-2 text-[13px] gap-2 rounded-full",
  }[size];

  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex cursor-pointer items-center justify-center border font-medium transition active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${styles} ${sizes} ${className}`}
    >
      {children}
    </button>
  );
}

export function Badge({
  children,
  tone = "neutral",
  className = "",
}: {
  children: React.ReactNode;
  tone?: "neutral" | "blue" | "green" | "amber" | "red";
  className?: string;
}) {
  const tones = {
    neutral: "bg-[var(--cindy-surface-chip)] text-[var(--text-secondary)]",
    blue: "bg-[var(--accent-soft)] text-[var(--accent-text)]",
    green: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
    amber: "bg-amber-500/12 text-amber-700 dark:text-amber-300",
    red: "bg-rose-500/12 text-rose-700 dark:text-rose-300",
  }[tone];
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium ${tones} ${className}`}
    >
      {children}
    </span>
  );
}

export function EmptyState({
  icon,
  title,
  description,
  action,
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
}) {
  return (
    <div className="flex flex-col items-center justify-center rounded-2xl border border-dashed border-[var(--border-color)] bg-[var(--cindy-surface-hover-soft)] px-6 py-12 text-center">
      {icon && <div className="mb-3 text-[var(--text-muted)]">{icon}</div>}
      <p className="text-[14px] font-medium text-[var(--text-primary)]">{title}</p>
      {description && (
        <p className="mt-1 max-w-md text-[12px] text-[var(--text-muted)]">{description}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
  size = "md",
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label?: string;
  disabled?: boolean;
  size?: "sm" | "md";
}) {
  const track = size === "sm" ? "h-[18px] w-[32px]" : "h-[22px] w-[38px]";
  const thumb =
    size === "sm"
      ? checked
        ? "h-3.5 w-3.5 translate-x-[15px]"
        : "h-3.5 w-3.5 translate-x-[2px]"
      : checked
        ? "h-4 w-4 translate-x-[18px]"
        : "h-4 w-4 translate-x-[2px]";
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      disabled={disabled}
      onClick={() => {
        if (!disabled) onChange(!checked);
      }}
      className={`relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors disabled:cursor-not-allowed disabled:opacity-45 ${track} ${
        checked ? "bg-[var(--accent)]" : "bg-black/15 dark:bg-white/18"
      }`}
    >
      <span
        className={`inline-block rounded-full bg-white shadow transition-transform ${thumb}`}
      />
    </button>
  );
}

const PERMISSION_LABELS: Record<PermissionKind, string> = {
  screen_recording: "屏幕录制",
  accessibility: "辅助功能",
  input_monitoring: "输入监控",
  notifications: "系统通知",
};

export function PermissionNotice({
  kind,
  message,
  when,
  actionLabel = "前往权限设置",
  className = "",
}: {
  kind: PermissionKind;
  message?: string;
  when?: boolean;
  actionLabel?: string;
  className?: string;
}) {
  const platformInfo = useAppStore((s) => s.platformInfo);
  const openPermissions = useAppStore((s) => s.openPermissions);

  let shouldShow = false;
  if (typeof when === "boolean") {
    shouldShow = when;
  } else if (isTauri() && platformInfo?.os === "macos") {
    const status =
      kind === "screen_recording"
        ? platformInfo.permissions.screenRecording
        : kind === "accessibility"
          ? platformInfo.permissions.accessibility
          : kind === "input_monitoring"
            ? platformInfo.permissions.inputMonitoring
            : "unknown";
    shouldShow = status === "denied";
  }

  if (!shouldShow) return null;

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-[12px] text-amber-800 dark:text-amber-200 ${className}`}
    >
      <span className="flex min-w-0 items-center gap-2">
        <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span className="leading-snug">
          {message ?? `未授予 macOS「${PERMISSION_LABELS[kind]}」权限，相关功能可能受限。`}
        </span>
      </span>
      <Button
        size="xs"
        variant="secondary"
        onClick={() => openPermissions(kind)}
        className="shrink-0"
      >
        {actionLabel}
        <ArrowRight className="h-3 w-3" />
      </Button>
    </div>
  );
}

export function NativeOnlyNotice({ message }: { message?: string }) {
  if (isTauri()) return null;
  return (
    <div className="mb-4 flex items-center gap-2.5 rounded-[12px] border border-[var(--accent)]/22 bg-[var(--accent-soft)] px-4 py-2.5 text-[12px] text-[var(--accent-text)]">
      <Info className="h-4 w-4 shrink-0" />
      <span>
        {message ??
          "当前运行在浏览器预览模式，原生系统能力（截图、剪贴板监听、文件批处理、防休眠、窗口分屏等）需通过 pnpm tauri dev 在桌面端使用。"}
      </span>
    </div>
  );
}

export function ToastHost() {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed right-5 bottom-5 z-50 flex flex-col gap-2">
      {toasts.map((t) => {
        const ring =
          t.tone === "error"
            ? "border-rose-300 bg-rose-50/95 text-rose-700 dark:border-rose-400/35 dark:bg-[#2a1519]/95 dark:text-rose-200"
            : t.tone === "success"
              ? "border-emerald-300 bg-emerald-50/95 text-emerald-800 dark:border-emerald-400/35 dark:bg-[#12261e]/95 dark:text-emerald-200"
              : "border-black/10 bg-[#fdfdf8]/95 text-black/85 dark:border-white/15 dark:bg-[#1f1f1f]/95 dark:text-white/90";
        return (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-[12px] font-medium shadow-[0_8px_24px_-8px_rgba(0,0,0,0.18)] backdrop-blur-md dark:shadow-[0_10px_28px_rgba(0,0,0,0.45)] ${ring}`}
          >
            <span>{t.message}</span>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="cursor-pointer opacity-60 transition hover:opacity-100"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        );
      })}
    </div>
  );
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  const units = ["KB", "MB", "GB", "TB"];
  let value = bytes / 1024;
  let i = 0;
  while (value >= 1024 && i < units.length - 1) {
    value /= 1024;
    i += 1;
  }
  return `${value.toFixed(value >= 100 ? 0 : value >= 10 ? 1 : 2)} ${units[i]}`;
}

export function formatRelativeTime(tsMs: number): string {
  const diff = Math.max(0, Date.now() - tsMs);
  const sec = Math.floor(diff / 1000);
  if (sec < 10) return "刚刚";
  if (sec < 60) return `${sec} 秒前`;
  const min = Math.floor(sec / 60);
  if (min < 60) return `${min} 分钟前`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时前`;
  const day = Math.floor(hour / 24);
  if (day < 7) return `${day} 天前`;
  return new Date(tsMs).toLocaleDateString("zh-CN");
}
