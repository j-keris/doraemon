import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Code2, Copy, RefreshCw, Search, X } from "lucide-react";
import { Button } from "@/components/ui";
import { api, copyText, isTauri } from "@/lib/tauri";
import { MAX_VPN_LOG_LINES } from "@/lib/vpnUtils";
import { useAppStore } from "@/store/useAppStore";
import type { VpnConnection, VpnLogLinePayload } from "@/types/tools";

interface VpnLogsModalProps {
  vpn: VpnConnection | null | undefined;
  open: boolean;
  onClose: () => void;
}

type LogLevelFilter = "all" | "route" | "warn" | "error";

export const VpnLogsModal = memo(function VpnLogsModal({
  vpn,
  open,
  onClose,
}: VpnLogsModalProps) {
  const toast = useAppStore((s) => s.toast);
  const [filter, setFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>("all");
  const [copied, setCopied] = useState(false);
  const [fetchedLogs, setFetchedLogs] = useState<string[] | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const logContainerRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const stickToBottomRef = useRef(true);
  const fetchSeqRef = useRef(0);

  const vpnId = vpn?.id;

  const fetchLogsOnDemand = useCallback(async (targetId: string) => {
    if (!isTauri()) return;
    const seq = ++fetchSeqRef.current;
    setLoadingLogs(true);
    try {
      const list = await api.vpnLogs(targetId);
      if (fetchSeqRef.current === seq && Array.isArray(list)) {
        setFetchedLogs(list.slice(-MAX_VPN_LOG_LINES));
      }
    } catch {
      // Best-effort refresh; keep existing displayed logs.
    } finally {
      if (fetchSeqRef.current === seq) {
        setLoadingLogs(false);
      }
    }
  }, []);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, onClose]);

  useEffect(() => {
    if (!open || !vpnId || !isTauri()) {
      fetchSeqRef.current += 1;
      setFetchedLogs(null);
      setLoadingLogs(false);
      return;
    }

    const seq = ++fetchSeqRef.current;
    let disposed = false;
    let snapshotLoaded = false;
    let unlisten: (() => void) | null = null;
    const bufferedLines: string[] = [];

    const setup = async () => {
      setLoadingLogs(true);
      try {
        const { listen } = await import("@tauri-apps/api/event");
        const off = await listen<VpnLogLinePayload>("doraemon://vpn-log-line", (event) => {
          const payload = event.payload;
          if (
            disposed ||
            fetchSeqRef.current !== seq ||
            !payload ||
            payload.id !== vpnId ||
            typeof payload.line !== "string"
          ) {
            return;
          }
          if (!snapshotLoaded) {
            bufferedLines.push(payload.line);
            return;
          }
          setFetchedLogs((prev) => [...(prev ?? []), payload.line].slice(-MAX_VPN_LOG_LINES));
        });
        if (disposed) {
          off();
          return;
        }
        unlisten = off;

        const snapshot = await api.vpnLogsSubscribe(vpnId);
        if (disposed || fetchSeqRef.current !== seq) return;
        snapshotLoaded = true;
        const base = Array.isArray(snapshot) ? snapshot : [];
        const tail = base.length > 0 ? base[base.length - 1] : null;
        const dedupedBuffered =
          tail !== null && bufferedLines.length > 0 && bufferedLines[0] === tail
            ? bufferedLines.slice(1)
            : bufferedLines;
        setFetchedLogs([...base, ...dedupedBuffered].slice(-MAX_VPN_LOG_LINES));
      } catch {
        if (!disposed && fetchSeqRef.current === seq) {
          snapshotLoaded = true;
          void fetchLogsOnDemand(vpnId);
        }
      } finally {
        if (!disposed && fetchSeqRef.current === seq) {
          setLoadingLogs(false);
        }
      }
    };

    void setup();

    return () => {
      disposed = true;
      fetchSeqRef.current += 1;
      unlisten?.();
      void api.vpnLogsUnsubscribe(vpnId).catch(() => {});
    };
  }, [open, vpnId, fetchLogsOnDemand]);

  const logs = useMemo(() => {
    const propLogs = Array.isArray(vpn?.logs) ? vpn.logs : [];
    if (fetchedLogs !== null) {
      return fetchedLogs.length > 0 || propLogs.length === 0 ? fetchedLogs : propLogs;
    }
    return propLogs;
  }, [fetchedLogs, vpn?.logs]);

  useEffect(() => {
    setFilter("");
    setLevelFilter("all");
    setCopied(false);
    stickToBottomRef.current = true;
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [open, vpnId]);

  useEffect(() => {
    stickToBottomRef.current = true;
  }, [filter, levelFilter]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  const filteredLogs = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    return logs.filter((line) => {
      const lower = line.toLowerCase();
      if (needle && !lower.includes(needle)) return false;
      if (
        levelFilter === "error" &&
        !lower.includes("err") &&
        !lower.includes("fatal") &&
        !lower.includes("fail")
      ) {
        return false;
      }
      if (levelFilter === "warn" && !lower.includes("warn")) return false;
      if (levelFilter === "route" && !lower.includes("route") && !lower.includes("push_reply")) {
        return false;
      }
      return true;
    });
  }, [logs, filter, levelFilter]);

  useEffect(() => {
    if (open && stickToBottomRef.current && logContainerRef.current) {
      logContainerRef.current.scrollTop = logContainerRef.current.scrollHeight;
    }
  }, [filteredLogs, open]);

  const handleLogScroll = () => {
    const el = logContainerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 36;
  };

  const copyAll = async () => {
    if (!logs.length) return;
    try {
      await copyText(logs.join("\n"));
      setCopied(true);
      toast("日志已复制到剪贴板", "success");
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopied(false);
        copyTimerRef.current = null;
      }, 1800);
    } catch {
      toast("复制失败", "error");
    }
  };

  if (!open) return null;

  const levelOptions: Array<{ key: LogLevelFilter; label: string; activeClass: string }> = [
    {
      key: "all",
      label: "全部",
      activeClass:
        "bg-[#FDFDF8] text-black/88 font-medium shadow-2xs dark:bg-white/[0.12] dark:text-white/95 dark:shadow-none",
    },
    {
      key: "route",
      label: "路由",
      activeClass:
        "bg-[#417CDD]/12 text-[#417CDD] font-medium dark:bg-[#417CDD]/20 dark:text-[#7AABF7]",
    },
    {
      key: "warn",
      label: "警告",
      activeClass:
        "bg-amber-500/14 text-amber-700 font-medium dark:bg-amber-500/18 dark:text-amber-300",
    },
    {
      key: "error",
      label: "错误",
      activeClass:
        "bg-rose-500/14 text-rose-600 font-medium dark:bg-rose-500/18 dark:text-rose-300",
    },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`隧道日志 · ${vpn?.name || "VPN"}`}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[3px] dark:bg-black/60"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="quick-runner-animate flex max-h-[88vh] w-full max-w-[940px] flex-col overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4 select-none">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] text-[var(--text-secondary)]">
              <Code2 className="h-4 w-4" />
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="m-0 truncate text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
                隧道日志 · {vpn?.name || "VPN"}
              </h2>
              <span className="cindy-status-neutral rounded-full border px-2 py-0.5 font-mono text-[11px]">
                最近 {logs.length} 条记录
              </span>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭日志弹窗"
            onClick={onClose}
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <div className="relative min-w-[220px] flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={filter}
                onChange={(e) => setFilter(e.target.value)}
                placeholder="搜索日志关键字（如 route、ip、peer、error）..."
                className="h-8 w-full border border-[var(--border-color)] bg-[var(--bg-subtle)] pr-7 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
              {filter && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => setFilter("")}
                  className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <div className="flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-black/[0.04] p-0.5 text-[11px] dark:bg-white/[0.04]">
                {levelOptions.map((opt) => {
                  const active = levelFilter === opt.key;
                  return (
                    <button
                      key={opt.key}
                      type="button"
                      aria-pressed={active}
                      onClick={() => setLevelFilter(opt.key)}
                      className={`cursor-pointer rounded-full px-2.5 py-0.5 transition-colors ${
                        active
                          ? opt.activeClass
                          : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {opt.label}
                    </button>
                  );
                })}
              </div>

              {vpnId && (
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={loadingLogs}
                  aria-label="刷新日志"
                  onClick={() => void fetchLogsOnDemand(vpnId)}
                >
                  <RefreshCw className={`h-3 w-3 ${loadingLogs ? "animate-spin" : ""}`} />
                  <span>刷新</span>
                </Button>
              )}

              <Button
                size="xs"
                variant="secondary"
                disabled={!logs.length}
                onClick={() => void copyAll()}
              >
                {copied ? (
                  <Check className="h-3 w-3 text-emerald-500" />
                ) : (
                  <Copy className="h-3 w-3" />
                )}
                <span>{copied ? "已复制" : "复制"}</span>
              </Button>
            </div>
          </div>

          {/* Console */}
          <div
            ref={logContainerRef}
            onScroll={handleLogScroll}
            className="h-[460px] overflow-auto rounded-xl border border-[var(--border-color)] bg-[#FAFAF5] p-3.5 font-mono text-[12px] leading-[1.65] text-black/82 select-text dark:bg-[#141414] dark:text-white/78"
          >
            {filteredLogs.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center text-[var(--text-muted)]">
                <Code2 className="mb-2 h-8 w-8 opacity-40" />
                <span>{logs.length === 0 ? "尚无日志输出" : "未匹配到包含搜索词的日志"}</span>
              </div>
            ) : (
              filteredLogs.map((line, index) => {
                const lower = line.toLowerCase();
                let lineStyle = "text-black/80 dark:text-white/78";
                if (lower.includes("err") || lower.includes("fatal") || lower.includes("fail")) {
                  lineStyle = "text-rose-600 dark:text-rose-400 font-medium";
                } else if (lower.includes("warn")) {
                  lineStyle = "text-amber-700 dark:text-amber-300";
                } else if (lower.includes("connected") || lower.includes("success")) {
                  lineStyle = "text-emerald-600 dark:text-emerald-400 font-medium";
                } else if (lower.includes("route") || lower.includes("push_reply")) {
                  lineStyle = "text-[#417CDD] dark:text-[#6B9EF0]";
                } else if (lower.includes("auth") || lower.includes("peer")) {
                  lineStyle = "text-violet-700 dark:text-violet-300";
                }
                return (
                  <div
                    key={`${index}-${line.slice(0, 24)}`}
                    className="flex items-start gap-3 rounded px-1 hover:bg-black/[0.035] dark:hover:bg-white/[0.04]"
                  >
                    <span className="w-8 shrink-0 text-right text-[11px] text-black/35 tabular-nums select-none dark:text-white/30">
                      {index + 1}
                    </span>
                    <span className={`break-all ${lineStyle}`}>{line}</span>
                  </div>
                );
              })
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
