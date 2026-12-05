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
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-app)]">
      <div
        data-tauri-drag-region
        className="flex shrink-0 items-center justify-between gap-4 border-b border-[var(--border-subtle)] bg-[var(--bg-app)] px-6 py-4"
      >
        <div className="min-w-0 select-none" data-tauri-drag-region>
          <h1
            data-tauri-drag-region
            className="truncate text-[16px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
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
          fullHeight
            ? "flex-1 overflow-hidden px-6 py-4"
            : "flex-1 overflow-y-auto px-6 py-5"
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
      className={`rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] ${className}`}
    >
      {(title || extra) && (
        <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5">
          {title && (
            <h2 className="text-[12.5px] font-medium tracking-[-0.01em] text-[var(--text-primary)]">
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

  const pad = size === "xs" ? "px-2.5 py-1 text-[11px]" : "px-3 py-1.5 text-[12px]";
  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={disabled || !text}
      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] font-medium text-[var(--text-secondary)] transition hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-38 ${pad} ${className}`}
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
      "bg-[var(--cta-bg)] text-[var(--cta-fg)] border-transparent hover:bg-[var(--cta-bg-hover)] shadow-xs",
    secondary:
      "bg-[var(--cindy-surface-chip)] text-[var(--text-primary)] border-[var(--border-color)] hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-selected)]",
    danger:
      "bg-rose-600 text-white border-transparent hover:bg-rose-700 dark:bg-rose-500/90 dark:hover:bg-rose-500",
    ghost:
      "bg-transparent text-[var(--text-secondary)] border-transparent hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]",
  }[variant];
  const sizes = {
    xs: "px-2.5 py-1 text-[11px] gap-1",
    sm: "px-3.5 py-1.5 text-[12px] gap-1.5",
    md: "px-4 py-2 text-[13px] gap-2",
  }[size];

  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex cursor-pointer items-center justify-center rounded-full border font-medium transition disabled:cursor-not-allowed disabled:opacity-40 ${styles} ${sizes} ${className}`}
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
    blue: "bg-[#417CDD]/12 text-[#2F64BD] dark:text-[#78A6F2]",
    green: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
    amber: "bg-amber-500/12 text-amber-700 dark:text-amber-300",
    red: "bg-rose-500/12 text-rose-700 dark:text-rose-300",
  }[tone];
  return (
    <span
      className={`inline-flex items-center rounded-full px-2.5 py-0.5 text-[11px] font-medium ${tones} ${className}`}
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

export function NativeOnlyNotice({ message }: { message?: string }) {
  if (isTauri()) return null;
  return (
    <div className="mb-4 flex items-center gap-2.5 rounded-2xl border border-[#417CDD]/20 bg-[#417CDD]/6 px-4 py-2.5 text-[12px] text-[#2F64BD] dark:text-[#8CB4F5]">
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
            ? "border-rose-500/35 bg-[#2A171A]/95 text-rose-100"
            : t.tone === "success"
              ? "border-emerald-500/35 bg-[#14261E]/95 text-emerald-100"
              : "border-[var(--border-color)] bg-[#1F1F1F]/95 text-[#EEEEEE] dark:bg-[#2A2A2A]/95";
        return (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-center gap-2 rounded-full border px-4 py-2 text-[12px] font-medium shadow-lg backdrop-blur-md ${ring}`}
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
