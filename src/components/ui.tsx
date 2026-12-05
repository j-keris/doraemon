import React, { useState } from "react";
import { Check, Copy, Info, X } from "lucide-react";
import { copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

export function ToolShell({
  title,
  description,
  actions,
  children,
  fullHeight = false,
}: {
  title: string;
  description?: string;
  actions?: React.ReactNode;
  children: React.ReactNode;
  fullHeight?: boolean;
}) {
  return (
    <div className="flex h-full flex-col overflow-hidden">
      <div className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--border-color)] bg-[var(--bg-surface)] px-6 py-3.5">
        <div className="min-w-0">
          <h1 className="truncate text-[16px] font-semibold tracking-tight text-[var(--text-primary)]">
            {title}
          </h1>
          {description && (
            <p className="mt-0.5 truncate text-[12px] text-[var(--text-muted)]">{description}</p>
          )}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-2">{actions}</div>}
      </div>
      <div
        className={
          fullHeight
            ? "flex-1 overflow-hidden p-5"
            : "flex-1 overflow-y-auto p-5"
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
      className={`rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] ${className}`}
    >
      {(title || extra) && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-color)] px-4 py-2.5">
          {title && (
            <h2 className="text-[13px] font-medium text-[var(--text-primary)]">{title}</h2>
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

  const handleCopy = async () => {
    if (!text || disabled) return;
    try {
      await copyText(text);
      setCopied(true);
      setTimeout(() => setCopied(false), 1400);
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  const pad = size === "xs" ? "px-2 py-1 text-[11px]" : "px-2.5 py-1.5 text-[12px]";
  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={disabled || !text}
      className={`inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40 ${pad} ${className}`}
    >
      {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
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
      "bg-[var(--accent)] text-white border-transparent hover:bg-[var(--accent-hover)] shadow-xs",
    secondary:
      "bg-[var(--bg-surface)] text-[var(--text-primary)] border-[var(--border-color)] hover:bg-[var(--bg-subtle)]",
    danger:
      "bg-rose-600 text-white border-transparent hover:bg-rose-700",
    ghost:
      "bg-transparent text-[var(--text-secondary)] border-transparent hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]",
  }[variant];
  const sizes = {
    xs: "px-2 py-1 text-[11px] gap-1",
    sm: "px-3 py-1.5 text-[12px] gap-1.5",
    md: "px-4 py-2 text-[13px] gap-2",
  }[size];

  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex items-center justify-center rounded-lg border font-medium transition disabled:cursor-not-allowed disabled:opacity-45 ${styles} ${sizes} ${className}`}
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
    neutral: "bg-[var(--bg-subtle)] text-[var(--text-secondary)]",
    blue: "bg-blue-500/10 text-blue-600 dark:text-blue-300",
    green: "bg-emerald-500/10 text-emerald-600 dark:text-emerald-300",
    amber: "bg-amber-500/10 text-amber-600 dark:text-amber-300",
    red: "bg-rose-500/10 text-rose-600 dark:text-rose-300",
  }[tone];
  return (
    <span
      className={`inline-flex items-center rounded-md px-2 py-0.5 text-[11px] font-medium ${tones} ${className}`}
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
    <div className="flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] px-6 py-12 text-center">
      {icon && <div className="mb-3 text-[var(--text-muted)]">{icon}</div>}
      <p className="text-[14px] font-medium text-[var(--text-primary)]">{title}</p>
      {description && (
        <p className="mt-1 max-w-md text-[12px] text-[var(--text-muted)]">{description}</p>
      )}
      {action && <div className="mt-4">{action}</div>}
    </div>
  );
}

export function NativeOnlyNotice({ message }: { message?: string }) {
  if (isTauri()) return null;
  return (
    <div className="mb-4 flex items-center gap-2.5 rounded-xl border border-blue-500/20 bg-blue-500/5 px-3.5 py-2.5 text-[12px] text-blue-700 dark:text-blue-300">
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
    <div className="pointer-events-none fixed right-4 bottom-4 z-50 flex flex-col gap-2">
      {toasts.map((t) => {
        const ring =
          t.tone === "error"
            ? "border-rose-500/40 bg-rose-950/90 text-rose-100"
            : t.tone === "success"
              ? "border-emerald-500/40 bg-emerald-950/90 text-emerald-100"
              : "border-[var(--border-color)] bg-zinc-900/92 text-zinc-100";
        return (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-center gap-2 rounded-xl border px-3.5 py-2 text-[12px] shadow-lg backdrop-blur ${ring}`}
          >
            <span>{t.message}</span>
            <button
              type="button"
              onClick={() => dismiss(t.id)}
              className="opacity-60 hover:opacity-100"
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
