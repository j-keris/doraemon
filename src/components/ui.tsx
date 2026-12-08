import React, { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import {
  AlertCircle,
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCircle2,
  Copy,
  Info,
  Search,
  ShieldAlert,
  X,
} from "lucide-react";
import { ToolIcon } from "@/components/ToolIcon";
import { copyText, isTauri } from "@/lib/tauri";
import { SETTINGS_META, TOOL_REGISTRY, getToolMeta } from "@/lib/toolRegistry";
import { useAppStore } from "@/store/useAppStore";
import type { PermissionKind } from "@/types/tools";

const SHELL_MAX_WIDTH = {
  sm: "max-w-3xl",
  md: "max-w-4xl",
  lg: "max-w-5xl",
  xl: "max-w-6xl",
  full: "max-w-none",
} as const;

export function ToolShell({
  title,
  description,
  icon,
  badge,
  actions,
  children,
  fullHeight = false,
  flush = false,
  maxWidth = "xl",
}: {
  title: string;
  description?: string;
  icon?: React.ReactNode;
  badge?: React.ReactNode;
  actions?: React.ReactNode;
  children: React.ReactNode;
  fullHeight?: boolean;
  flush?: boolean;
  maxWidth?: keyof typeof SHELL_MAX_WIDTH;
}) {
  const activeTool = useAppStore((s) => s.activeTool);
  const resolvedMeta =
    TOOL_REGISTRY.find((t) => t.name === title) ??
    (title === SETTINGS_META.name ? SETTINGS_META : getToolMeta(activeTool));

  const headerIcon =
    icon === null ? null : icon !== undefined ? (
      icon
    ) : (
      <ToolIcon name={resolvedMeta.icon} className="h-[16px] w-[16px]" />
    );

  return (
    <div className="flex h-full flex-col overflow-hidden bg-[var(--bg-app)]">
      <header
        data-tauri-drag-region
        className="flex min-h-[60px] shrink-0 items-center justify-between gap-4 border-b border-[var(--border-color)] bg-[var(--bg-app)] px-6 py-3"
      >
        <div className="flex min-w-0 items-center gap-3 select-none" data-tauri-drag-region>
          {headerIcon && (
            <div
              data-tauri-drag-region
              className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-black/[0.04] text-[var(--text-primary)] dark:bg-white/[0.06]"
            >
              {headerIcon}
            </div>
          )}
          <div className="min-w-0" data-tauri-drag-region>
            <div className="flex items-center gap-2" data-tauri-drag-region>
              <h1
                data-tauri-drag-region
                className="m-0 truncate text-[15px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
              >
                {title}
              </h1>
              {badge}
            </div>
            {description && (
              <p
                data-tauri-drag-region
                className="mt-0.5 truncate text-[12px] leading-snug text-[var(--text-muted)]"
              >
                {description}
              </p>
            )}
          </div>
        </div>
        {actions && (
          <div className="flex shrink-0 flex-wrap items-center justify-end gap-1.5">{actions}</div>
        )}
      </header>
      <div
        className={
          flush
            ? "flex-1 min-h-0 overflow-hidden"
            : fullHeight
              ? "flex-1 min-h-0 overflow-hidden px-6 py-4"
              : "flex-1 min-h-0 overflow-y-auto px-6 py-5"
        }
      >
        {flush || fullHeight || maxWidth === "full" ? (
          children
        ) : (
          <div className={`mx-auto w-full ${SHELL_MAX_WIDTH[maxWidth]}`}>{children}</div>
        )}
      </div>
    </div>
  );
}

export function SectionCard({
  title,
  description,
  icon,
  extra,
  children,
  className = "",
  bodyClassName = "",
  noPadding = false,
}: {
  title?: string;
  description?: string;
  icon?: React.ReactNode;
  extra?: React.ReactNode;
  children: React.ReactNode;
  className?: string;
  bodyClassName?: string;
  noPadding?: boolean;
}) {
  return (
    <section
      className={`rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] ${className}`}
    >
      {(title || description || extra) && (
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-4 py-3">
          <div className="flex min-w-0 items-center gap-2">
            {icon && <span className="shrink-0 text-[var(--text-muted)]">{icon}</span>}
            <div className="min-w-0">
              {title && (
                <h2 className="m-0 truncate text-[13.5px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
                  {title}
                </h2>
              )}
              {description && (
                <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                  {description}
                </p>
              )}
            </div>
          </div>
          {extra && <div className="flex shrink-0 items-center gap-1.5">{extra}</div>}
        </div>
      )}
      <div className={noPadding ? bodyClassName : `p-4 ${bodyClassName}`}>{children}</div>
    </section>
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

  const pad = size === "xs" ? "h-7 px-3 text-[11.5px]" : "h-8 px-3.5 text-[12px]";
  return (
    <button
      type="button"
      onClick={handleCopy}
      disabled={disabled || !text}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] font-medium text-[var(--text-secondary)] [box-shadow:var(--btn-secondary-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${pad} ${className}`}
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
      "bg-[var(--cta-bg)] text-[var(--cta-fg)] border-transparent [box-shadow:var(--cta-shadow)] hover:bg-[var(--cta-bg-hover)] active:bg-[var(--cta-bg-active)]",
    secondary:
      "bg-[var(--btn-secondary-bg)] text-[var(--text-primary)] border-[var(--border-color)] [box-shadow:var(--btn-secondary-shadow)] hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)]",
    danger:
      "bg-rose-500/10 text-rose-600 border-rose-500/25 hover:bg-rose-500/16 hover:border-rose-500/38 dark:bg-rose-500/12 dark:text-rose-300 dark:border-rose-500/30 dark:hover:bg-rose-500/20",
    ghost:
      "bg-transparent text-[var(--text-secondary)] border-transparent hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]",
  }[variant];
  const sizes = {
    xs: "h-7 px-3 text-[11.5px] gap-1.5 rounded-full",
    sm: "h-8 px-3.5 text-[12px] gap-1.5 rounded-full",
    md: "h-9 px-5 text-[13px] gap-2 rounded-full",
  }[size];

  return (
    <button
      type="button"
      {...rest}
      className={`inline-flex shrink-0 cursor-pointer items-center justify-center border font-medium whitespace-nowrap transition-[background-color,border-color,color,transform,box-shadow] duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100 ${styles} ${sizes} ${className}`}
    >
      {children}
    </button>
  );
}

export function SegmentedControl<T extends string>({
  options,
  value,
  onChange,
  size = "sm",
  fullWidth = false,
  className = "",
  ariaLabel,
}: {
  options: Array<{
    value: T;
    label: React.ReactNode;
    icon?: React.ReactNode;
    badge?: React.ReactNode;
    warn?: boolean;
    warnTitle?: string;
    disabled?: boolean;
    title?: string;
  }>;
  value: T;
  onChange: (value: T) => void;
  size?: "xs" | "sm" | "md";
  fullWidth?: boolean;
  className?: string;
  ariaLabel?: string;
}) {
  const itemPad = {
    xs: "h-6 px-2.5 text-[11px] gap-1",
    sm: "h-7 px-3 text-[12px] gap-1.5",
    md: "h-8 px-3.5 text-[12.5px] gap-1.5",
  }[size];
  // Match half the single-row height so one row is a true capsule without ballooning when wrapped.
  const trackRadius = {
    xs: "rounded-2xl",
    sm: "rounded-[18px]",
    md: "rounded-[20px]",
  }[size];

  return (
    <div
      role="tablist"
      aria-label={ariaLabel}
      className={`inline-flex flex-wrap items-center gap-0.5 ${trackRadius} border border-[var(--border-subtle)] bg-black/[0.04] p-[3px] dark:bg-white/[0.05] ${
        fullWidth ? "flex w-full" : "w-fit max-w-full"
      } ${className}`}
    >
      {options.map((opt) => {
        const active = opt.value === value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={active}
            disabled={opt.disabled}
            title={opt.title}
            onClick={() => onChange(opt.value)}
            className={`inline-flex cursor-pointer items-center justify-center rounded-full font-medium whitespace-nowrap transition-[background-color,color,box-shadow] duration-150 disabled:cursor-not-allowed disabled:opacity-40 ${itemPad} ${
              fullWidth ? "flex-1" : ""
            } ${
              active
                ? "bg-[var(--bg-elevated)] text-[var(--text-primary)] [box-shadow:var(--seg-shadow)]"
                : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
            }`}
          >
            {opt.icon && <span className="shrink-0 opacity-85">{opt.icon}</span>}
            <span>{opt.label}</span>
            {opt.badge}
            {opt.warn && (
              <span
                className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                title={opt.warnTitle}
              />
            )}
          </button>
        );
      })}
    </div>
  );
}

export function SearchInput({
  value,
  onChange,
  placeholder = "搜索…",
  inputRef,
  onClear,
  shortcutHint,
  size = "sm",
  className = "",
  ariaLabel,
}: {
  value: string;
  onChange: (value: string) => void;
  placeholder?: string;
  inputRef?: React.RefObject<HTMLInputElement | null>;
  onClear?: () => void;
  shortcutHint?: string;
  size?: "sm" | "md";
  className?: string;
  ariaLabel?: string;
}) {
  const height = size === "sm" ? "h-8 text-[12px]" : "h-9 text-[12.5px]";
  return (
    <div
      className={`relative flex items-center rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 transition-[border-color,box-shadow,background-color] duration-150 hover:border-[var(--border-strong)] focus-within:border-[var(--accent)] focus-within:bg-[var(--bg-surface)] focus-within:shadow-[0_0_0_3px_var(--accent-soft)] ${height} ${className}`}
    >
      <Search className="mr-2 h-3.5 w-3.5 shrink-0 text-[var(--text-muted)]" />
      <input
        ref={inputRef}
        type="text"
        value={value}
        aria-label={ariaLabel ?? placeholder}
        onChange={(e) => onChange(e.target.value)}
        placeholder={placeholder}
        className="w-full min-w-0 border-none bg-transparent text-inherit text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
      />
      {value ? (
        <button
          type="button"
          aria-label="清空搜索"
          onClick={() => {
            onChange("");
            onClear?.();
            inputRef?.current?.focus();
          }}
          className="ml-1.5 inline-flex h-4 w-4 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
        >
          <X className="h-3 w-3" />
        </button>
      ) : shortcutHint ? (
        <kbd className="ml-1.5 shrink-0 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10px] leading-none text-[var(--text-muted)]">
          {shortcutHint}
        </kbd>
      ) : null}
    </div>
  );
}

export function AlertBanner({
  tone = "info",
  title,
  children,
  action,
  onDismiss,
  className = "",
}: {
  tone?: "info" | "warning" | "error" | "success";
  title?: string;
  children: React.ReactNode;
  action?: React.ReactNode;
  onDismiss?: () => void;
  className?: string;
}) {
  const styles = {
    info: {
      box: "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]",
      icon: <Info className="h-4 w-4 shrink-0 text-[var(--accent)]" />,
    },
    warning: {
      box: "border-amber-500/30 bg-amber-500/10 text-amber-900 dark:text-amber-100",
      icon: <AlertTriangle className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />,
    },
    error: {
      box: "border-rose-500/28 bg-rose-500/10 text-rose-800 dark:text-rose-200",
      icon: <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />,
    },
    success: {
      box: "border-emerald-500/28 bg-emerald-500/10 text-emerald-900 dark:text-emerald-100",
      icon: <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />,
    },
  }[tone];

  return (
    <div
      className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border px-3.5 py-2.5 text-[12px] ${styles.box} ${className}`}
    >
      <div className="flex min-w-0 flex-1 items-start gap-2.5">
        <span className="mt-0.5">{styles.icon}</span>
        <div className="min-w-0 flex-1 leading-relaxed">
          {title && <div className="font-semibold text-[12.5px]">{title}</div>}
          <div className={title ? "mt-0.5 opacity-90" : ""}>{children}</div>
        </div>
      </div>
      {(action || onDismiss) && (
        <div className="flex shrink-0 items-center gap-2">
          {action}
          {onDismiss && (
            <button
              type="button"
              aria-label="关闭提示"
              onClick={onDismiss}
              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full opacity-65 transition hover:bg-black/5 hover:opacity-100 dark:hover:bg-white/10"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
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
    neutral: "bg-[var(--bg-chip)] text-[var(--text-secondary)]",
    blue: "bg-[var(--accent-soft)] text-[var(--accent-text)]",
    green: "bg-emerald-500/12 text-emerald-700 dark:text-emerald-300",
    amber: "bg-amber-500/14 text-amber-700 dark:text-amber-300",
    red: "bg-rose-500/12 text-rose-700 dark:text-rose-300",
  }[tone];
  return (
    <span
      className={`inline-flex items-center rounded-full px-2 py-0.5 text-[10.5px] font-medium whitespace-nowrap ${tones} ${className}`}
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
  compact = false,
  className = "",
}: {
  icon?: React.ReactNode;
  title: string;
  description?: string;
  action?: React.ReactNode;
  compact?: boolean;
  className?: string;
}) {
  return (
    <div
      className={`flex flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] bg-[var(--bg-surface)]/70 px-6 text-center ${
        compact ? "py-8" : "py-12"
      } ${className}`}
    >
      {icon && (
        <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-muted)]">
          {icon}
        </div>
      )}
      <p className="m-0 text-[13.5px] font-semibold text-[var(--text-primary)]">{title}</p>
      {description && (
        <p className="mt-1.5 max-w-md text-[12px] leading-relaxed text-[var(--text-muted)]">
          {description}
        </p>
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
      className={`relative inline-flex shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors duration-150 disabled:cursor-not-allowed disabled:opacity-45 ${track} ${
        checked
          ? "bg-[var(--accent)]"
          : "bg-black/15 dark:bg-white/18"
      }`}
    >
      <span
        className={`inline-block rounded-full bg-white shadow-[0_1px_2px_rgba(0,0,0,0.22)] transition-transform duration-150 ${thumb}`}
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
      className={`flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-900 dark:text-amber-100 ${className}`}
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
    <div className="mb-4 flex items-center gap-2.5 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5 text-[12px] text-[var(--accent-text)]">
      <Info className="h-4 w-4 shrink-0" />
      <span className="leading-snug">
        {message ??
          "当前运行在浏览器预览模式，原生系统能力（截图、剪贴板监听、文件批处理、防休眠、窗口分屏等）需通过 pnpm tauri dev 在桌面端使用。"}
      </span>
    </div>
  );
}

export function SideDrawer({
  open,
  onClose,
  title,
  description,
  icon,
  headerExtra,
  footer,
  width = "md",
  backdrop = "none",
  closeOnBackdrop = true,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  icon?: React.ReactNode;
  headerExtra?: React.ReactNode;
  footer?: React.ReactNode;
  width?: "sm" | "md" | "lg" | "xl";
  backdrop?: "dim" | "none";
  closeOnBackdrop?: boolean;
  children: React.ReactNode;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;
  const [mounted, setMounted] = useState(open);
  const [visible, setVisible] = useState(false);

  useLayoutEffect(() => {
    if (open && !mounted) setMounted(true);
  }, [open, mounted]);

  useEffect(() => {
    if (open) {
      if (!mounted) return;
      // Wait two frames so WebKit commits the off-screen layer before transitioning.
      let raf2 = 0;
      const raf1 = window.requestAnimationFrame(() => {
        raf2 = window.requestAnimationFrame(() => setVisible(true));
      });
      return () => {
        window.cancelAnimationFrame(raf1);
        if (raf2) window.cancelAnimationFrame(raf2);
      };
    }
    if (!mounted) return;
    setVisible(false);
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) {
      setMounted(false);
      return;
    }
    const timer = window.setTimeout(() => setMounted(false), 380);
    return () => window.clearTimeout(timer);
  }, [open, mounted]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (useAppStore.getState().paletteOpen) return;
      e.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!mounted || typeof document === "undefined") return null;

  const widthClass = {
    sm: "max-w-[380px]",
    md: "max-w-[460px]",
    lg: "max-w-[560px]",
    xl: "max-w-[660px]",
  }[width];

  const isNonBlocking = backdrop === "none";

  return createPortal(
    <div
      aria-hidden={!open || undefined}
      className={`fixed inset-0 flex justify-end overflow-hidden p-2.5 ${
        open ? "z-[41]" : "z-40"
      } ${isNonBlocking || !open ? "pointer-events-none" : ""}`}
    >
      {!isNonBlocking && (
        <div
          aria-hidden="true"
          className={`fixed inset-0 bg-black/28 backdrop-blur-[4px] transition-opacity duration-300 ease-out dark:bg-black/56 ${
            visible ? "opacity-100" : "pointer-events-none opacity-0"
          }`}
          onMouseDown={() => {
            if (closeOnBackdrop) onClose();
          }}
        />
      )}
      <div
        role="dialog"
        aria-modal={!isNonBlocking}
        aria-label={title}
        data-open={visible ? "true" : "false"}
        onTransitionEnd={(e) => {
          if (!open && e.target === e.currentTarget && e.propertyName === "transform") {
            setMounted(false);
          }
        }}
        className={`drawer-slide-right relative flex h-full w-full flex-col overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)] ${
          open ? "pointer-events-auto" : "pointer-events-none"
        } ${widthClass}`}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-2.5">
            {icon && (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-black/[0.04] text-[var(--text-primary)] dark:bg-white/[0.06]">
                {icon}
              </div>
            )}
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {title}
              </h2>
              {description && (
                <p className="mt-0.5 truncate text-[11.5px] text-[var(--text-muted)]">
                  {description}
                </p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {headerExtra}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭面板"
              title="关闭 (Esc)"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Modal({
  open,
  onClose,
  title,
  description,
  icon,
  headerExtra,
  footer,
  maxWidth = "lg",
  closeOnBackdrop = true,
  children,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  description?: string;
  icon?: React.ReactNode;
  headerExtra?: React.ReactNode;
  footer?: React.ReactNode;
  maxWidth?: "sm" | "md" | "lg" | "xl";
  closeOnBackdrop?: boolean;
  children: React.ReactNode;
}) {
  const onCloseRef = useRef(onClose);
  onCloseRef.current = onClose;

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (useAppStore.getState().paletteOpen) return;
      e.preventDefault();
      onCloseRef.current();
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open]);

  if (!open || typeof document === "undefined") return null;

  const maxWClass = {
    sm: "max-w-[480px]",
    md: "max-w-[600px]",
    lg: "max-w-[740px]",
    xl: "max-w-[860px]",
  }[maxWidth];

  return createPortal(
    <div
      role="dialog"
      aria-modal="true"
      aria-label={title}
      className="overlay-fade-animate fixed inset-0 z-40 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[4px] dark:bg-black/56"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && closeOnBackdrop) onClose();
      }}
    >
      <div
        className={`quick-runner-animate flex max-h-[88vh] w-full flex-col overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)] ${maxWClass}`}
      >
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            {icon && (
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-black/[0.04] text-[var(--text-primary)] dark:bg-white/[0.06]">
                {icon}
              </div>
            )}
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[15px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {title}
              </h2>
              {description && (
                <p className="mt-0.5 truncate text-[12px] text-[var(--text-muted)]">
                  {description}
                </p>
              )}
            </div>
          </div>
          <div className="flex shrink-0 items-center gap-1.5">
            {headerExtra}
            <button
              type="button"
              onClick={onClose}
              aria-label="关闭弹窗"
              title="关闭 (Esc)"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
        <div className="min-h-0 flex-1 overflow-y-auto px-5 py-4">{children}</div>
        {footer && (
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-5 py-3">
            {footer}
          </div>
        )}
      </div>
    </div>,
    document.body,
  );
}

export function Popover({
  open,
  onOpenChange,
  trigger,
  title,
  headerExtra,
  align = "right",
  widthClass = "w-80",
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  trigger: React.ReactNode;
  title?: string;
  headerExtra?: React.ReactNode;
  align?: "left" | "right";
  widthClass?: string;
  children: React.ReactNode;
}) {
  const triggerRef = useRef<HTMLDivElement>(null);
  const panelRef = useRef<HTMLDivElement>(null);
  const [coords, setCoords] = useState<{ top: number; left: number } | null>(null);

  const onOpenChangeRef = useRef(onOpenChange);
  onOpenChangeRef.current = onOpenChange;

  useLayoutEffect(() => {
    if (!open) {
      setCoords(null);
      return;
    }
    let scheduledRaf: number | null = null;
    const updatePosition = () => {
      const anchor = triggerRef.current;
      const panel = panelRef.current;
      if (!anchor) return;
      const rect = anchor.getBoundingClientRect();
      const panelW = panel?.offsetWidth || 320;
      const panelH = panel?.offsetHeight || 180;
      const gap = 8;
      const margin = 12;

      let left = align === "right" ? rect.right - panelW : rect.left;
      left = Math.max(margin, Math.min(left, window.innerWidth - panelW - margin));

      let top = rect.bottom + gap;
      if (top + panelH > window.innerHeight - margin && rect.top - gap - panelH >= margin) {
        top = rect.top - gap - panelH;
      } else {
        top = Math.max(margin, Math.min(top, window.innerHeight - panelH - margin));
      }
      setCoords((prev) =>
        prev && prev.top === top && prev.left === left ? prev : { top, left },
      );
    };

    const scheduleUpdate = () => {
      if (scheduledRaf !== null) return;
      scheduledRaf = window.requestAnimationFrame(() => {
        scheduledRaf = null;
        updatePosition();
      });
    };

    updatePosition();
    const raf = window.requestAnimationFrame(updatePosition);
    window.addEventListener("resize", scheduleUpdate, { passive: true });
    window.addEventListener("scroll", scheduleUpdate, { capture: true, passive: true });
    return () => {
      window.cancelAnimationFrame(raf);
      if (scheduledRaf !== null) window.cancelAnimationFrame(scheduledRaf);
      window.removeEventListener("resize", scheduleUpdate);
      window.removeEventListener("scroll", scheduleUpdate, true);
    };
  }, [open, align]);

  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: MouseEvent) => {
      const target = e.target as Node | null;
      if (!target) return;
      if (triggerRef.current?.contains(target)) return;
      if (panelRef.current?.contains(target)) return;
      onOpenChangeRef.current(false);
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== "Escape" || e.isComposing) return;
      if (useAppStore.getState().paletteOpen) return;
      e.preventDefault();
      onOpenChangeRef.current(false);
    };
    window.addEventListener("mousedown", onPointerDown);
    window.addEventListener("keydown", onKeyDown);
    return () => {
      window.removeEventListener("mousedown", onPointerDown);
      window.removeEventListener("keydown", onKeyDown);
    };
  }, [open]);

  return (
    <div ref={triggerRef} className="inline-flex">
      {trigger}
      {open &&
        typeof document !== "undefined" &&
        createPortal(
          <div
            ref={panelRef}
            role="dialog"
            aria-label={title || "快捷配置"}
            style={{
              top: coords ? `${coords.top}px` : "-9999px",
              left: coords ? `${coords.left}px` : "-9999px",
              visibility: coords ? "visible" : "hidden",
            }}
            className={`popover-animate fixed z-[45] max-w-[calc(100vw-24px)] overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)] ${widthClass}`}
          >
            {(title || headerExtra) && (
              <div className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5">
                {title && (
                  <h3 className="m-0 text-[13px] font-semibold text-[var(--text-primary)]">
                    {title}
                  </h3>
                )}
                <div className="flex items-center gap-1">
                  {headerExtra}
                  <button
                    type="button"
                    onClick={() => onOpenChange(false)}
                    aria-label="关闭浮层"
                    className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    <X className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            )}
            <div className="p-4">{children}</div>
          </div>,
          document.body,
        )}
    </div>
  );
}

export function ToastHost() {
  const toasts = useAppStore((s) => s.toasts);
  const dismiss = useAppStore((s) => s.dismissToast);
  if (toasts.length === 0) return null;
  return (
    <div className="pointer-events-none fixed right-5 bottom-5 z-[70] flex flex-col gap-2">
      {toasts.map((t) => {
        const ring =
          t.tone === "error"
            ? "border-rose-300 bg-rose-50/95 text-rose-800 dark:border-rose-400/35 dark:bg-[#26161c]/95 dark:text-rose-200"
            : t.tone === "success"
              ? "border-emerald-300 bg-emerald-50/95 text-emerald-800 dark:border-emerald-400/35 dark:bg-[#13251e]/95 dark:text-emerald-200"
              : "border-[var(--border-color)] bg-[var(--bg-surface)]/95 text-[var(--text-primary)]";
        return (
          <div
            key={t.id}
            className={`pointer-events-auto flex items-center gap-2 rounded-full border px-3.5 py-1.5 text-[12px] font-medium shadow-[0_10px_28px_-8px_rgba(0,0,0,0.16)] backdrop-blur-md dark:shadow-[0_12px_32px_rgba(0,0,0,0.5)] ${ring}`}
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
