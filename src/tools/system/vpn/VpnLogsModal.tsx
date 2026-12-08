import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Code2, Copy, RefreshCw, X } from "lucide-react";
import { Badge, Button, SearchInput, SegmentedControl } from "@/components/ui";
import { api, copyText, isTauri } from "@/lib/tauri";
import { registerTauriListeners } from "@/lib/useTauriEvents";
import { MAX_VPN_LOG_LINES } from "@/lib/vpnUtils";
import { useAppStore } from "@/store/useAppStore";
import type { VpnConnection, VpnLogLinePayload } from "@/types/tools";

interface VpnLogsModalProps {
  vpn: VpnConnection | null | undefined;
  open: boolean;
  onClose: () => void;
}

type LogLevelFilter = "all" | "route" | "warn" | "error";

interface IndexedLogLine {
  id: number;
  text: string;
  lower: string;
  isError: boolean;
  isWarn: boolean;
  isRoute: boolean;
  lineStyle: string;
}

const LOG_FLUSH_INTERVAL_MS = 80;

function buildIndexedLine(text: string, id: number): IndexedLogLine {
  const lower = text.toLowerCase();
  const isError = lower.includes("err") || lower.includes("fatal") || lower.includes("fail");
  const isWarn = lower.includes("warn");
  const isRoute = lower.includes("route") || lower.includes("push_reply");
  let lineStyle = "text-[var(--text-primary)]";
  if (isError) {
    lineStyle = "text-rose-600 dark:text-rose-400 font-medium";
  } else if (isWarn) {
    lineStyle = "text-amber-700 dark:text-amber-300";
  } else if (lower.includes("connected") || lower.includes("success")) {
    lineStyle = "text-emerald-600 dark:text-emerald-400 font-medium";
  } else if (isRoute) {
    lineStyle = "text-[var(--accent-text)]";
  } else if (lower.includes("auth") || lower.includes("peer")) {
    lineStyle = "text-violet-700 dark:text-violet-300";
  }
  return { id, text, lower, isError, isWarn, isRoute, lineStyle };
}

const VpnLogRow = memo(function VpnLogRow({
  entry,
  lineNumber,
}: {
  entry: IndexedLogLine;
  lineNumber: number;
}) {
  return (
    <div className="flex items-start gap-3 rounded-md px-1.5 [content-visibility:auto] [contain-intrinsic-size:auto_22px] hover:bg-[var(--bg-hover)]">
      <span className="w-8 shrink-0 text-right text-[11px] text-[var(--text-muted)] tabular-nums select-none">
        {lineNumber}
      </span>
      <span className={`break-all ${entry.lineStyle}`}>{entry.text}</span>
    </div>
  );
});

export const VpnLogsModal = memo(function VpnLogsModal({
  vpn,
  open,
  onClose,
}: VpnLogsModalProps) {
  const toast = useAppStore((s) => s.toast);
  const [filter, setFilter] = useState("");
  const [levelFilter, setLevelFilter] = useState<LogLevelFilter>("all");
  const [copied, setCopied] = useState(false);
  const [fetchedLogs, setFetchedLogs] = useState<IndexedLogLine[] | null>(null);
  const [loadingLogs, setLoadingLogs] = useState(false);
  const logContainerRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const stickToBottomRef = useRef(true);
  const fetchSeqRef = useRef(0);
  const lineIdSeqRef = useRef(0);

  const vpnId = vpn?.id;

  const indexBatch = useCallback((lines: string[]): IndexedLogLine[] => {
    const sliced = lines.slice(-MAX_VPN_LOG_LINES);
    return sliced.map((line) => buildIndexedLine(line, ++lineIdSeqRef.current));
  }, []);

  const fetchLogsOnDemand = useCallback(
    async (targetId: string) => {
      if (!isTauri()) return;
      const seq = ++fetchSeqRef.current;
      setLoadingLogs(true);
      try {
        const list = await api.vpnLogs(targetId);
        if (fetchSeqRef.current === seq && Array.isArray(list)) {
          setFetchedLogs(indexBatch(list));
        }
      } catch {
        // Best-effort refresh; keep existing displayed logs.
      } finally {
        if (fetchSeqRef.current === seq) {
          setLoadingLogs(false);
        }
      }
    },
    [indexBatch],
  );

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
    const bufferedLines: string[] = [];
    const liveQueue: string[] = [];
    let flushTimer: ReturnType<typeof setTimeout> | null = null;

    const flushLiveQueue = () => {
      if (flushTimer !== null) {
        clearTimeout(flushTimer);
        flushTimer = null;
      }
      if (disposed || fetchSeqRef.current !== seq || liveQueue.length === 0) return;
      const incoming = liveQueue.splice(0, liveQueue.length);
      const indexed = incoming.map((line) => buildIndexedLine(line, ++lineIdSeqRef.current));
      setFetchedLogs((prev) => {
        const base = prev ?? [];
        const combined = [...base, ...indexed];
        return combined.length > MAX_VPN_LOG_LINES
          ? combined.slice(combined.length - MAX_VPN_LOG_LINES)
          : combined;
      });
    };

    const scheduleFlush = () => {
      if (flushTimer !== null) return;
      flushTimer = setTimeout(flushLiveQueue, LOG_FLUSH_INTERVAL_MS);
    };

    const stopListening = registerTauriListeners(async (bind) => {
      await bind<VpnLogLinePayload>("doraemon://vpn-log-line", (payload) => {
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
        liveQueue.push(payload.line);
        scheduleFlush();
      });
    });

    const loadSnapshot = async () => {
      setLoadingLogs(true);
      try {
        const snapshot = await api.vpnLogsSubscribe(vpnId);
        if (disposed || fetchSeqRef.current !== seq) return;
        snapshotLoaded = true;
        const base = Array.isArray(snapshot) ? snapshot : [];
        const tail = base.length > 0 ? base[base.length - 1] : null;
        const dedupedBuffered =
          tail !== null && bufferedLines.length > 0 && bufferedLines[0] === tail
            ? bufferedLines.slice(1)
            : bufferedLines;
        setFetchedLogs(indexBatch([...base, ...dedupedBuffered]));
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

    void loadSnapshot();

    return () => {
      disposed = true;
      fetchSeqRef.current += 1;
      if (flushTimer !== null) clearTimeout(flushTimer);
      stopListening();
      void api.vpnLogsUnsubscribe(vpnId).catch(() => {});
    };
  }, [open, vpnId, fetchLogsOnDemand, indexBatch]);

  const propIndexedLogs = useMemo(() => {
    const propLogs = Array.isArray(vpn?.logs) ? vpn.logs : [];
    return propLogs.map((line, i) => buildIndexedLine(line, -(i + 1)));
  }, [vpn?.logs]);

  const logs = useMemo(() => {
    if (fetchedLogs !== null) {
      return fetchedLogs.length > 0 || propIndexedLogs.length === 0
        ? fetchedLogs
        : propIndexedLogs;
    }
    return propIndexedLogs;
  }, [fetchedLogs, propIndexedLogs]);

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
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    },
    [],
  );

  const filteredLogs = useMemo(() => {
    const needle = filter.trim().toLowerCase();
    if (!needle && levelFilter === "all") return logs;
    return logs.filter((entry) => {
      if (needle && !entry.lower.includes(needle)) return false;
      if (levelFilter === "error" && !entry.isError) return false;
      if (levelFilter === "warn" && !entry.isWarn) return false;
      if (levelFilter === "route" && !entry.isRoute) return false;
      return true;
    });
  }, [logs, filter, levelFilter]);

  useEffect(() => {
    if (!open || !stickToBottomRef.current || !logContainerRef.current) return;
    if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const el = logContainerRef.current;
      if (el && stickToBottomRef.current) {
        el.scrollTop = el.scrollHeight;
      }
    });
  }, [filteredLogs, open]);

  const handleLogScroll = () => {
    const el = logContainerRef.current;
    if (!el) return;
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight <= 36;
  };

  const copyAll = async () => {
    if (!logs.length) return;
    try {
      await copyText(logs.map((entry) => entry.text).join("\n"));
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

  const levelOptions: Array<{ value: LogLevelFilter; label: string }> = [
    { value: "all", label: "全部" },
    { value: "route", label: "路由" },
    { value: "warn", label: "警告" },
    { value: "error", label: "错误" },
  ];

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={`隧道日志 · ${vpn?.name || "VPN"}`}
      className="overlay-fade-animate fixed inset-0 z-50 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[4px] dark:bg-black/56"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="quick-runner-animate flex max-h-[88vh] w-full max-w-[940px] flex-col overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5 select-none">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-black/[0.04] text-[var(--text-primary)] dark:bg-white/[0.06]">
              <Code2 className="h-4 w-4" />
            </div>
            <div className="flex min-w-0 flex-wrap items-center gap-2">
              <h2 className="m-0 truncate text-[15px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                隧道日志 · {vpn?.name || "VPN"}
              </h2>
              <Badge tone="neutral" className="font-mono tabular-nums">
                最近 {logs.length} 条记录
              </Badge>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭日志弹窗"
            onClick={onClose}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Content */}
        <div className="flex min-h-0 flex-1 flex-col gap-3 p-5">
          {/* Toolbar */}
          <div className="flex flex-wrap items-center justify-between gap-2.5">
            <SearchInput
              value={filter}
              onChange={setFilter}
              placeholder="搜索日志关键字（如 route、ip、peer、error）..."
              size="sm"
              className="min-w-[220px] flex-1"
            />

            <div className="flex flex-wrap items-center gap-2">
              <SegmentedControl<LogLevelFilter>
                size="xs"
                ariaLabel="按日志级别筛选"
                value={levelFilter}
                onChange={setLevelFilter}
                options={levelOptions}
              />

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
            className="h-[460px] overflow-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3.5 font-mono text-[12px] leading-[1.65] text-[var(--text-primary)] select-text"
          >
            {filteredLogs.length === 0 ? (
              <div className="flex h-full flex-col items-center justify-center text-[var(--text-muted)]">
                <Code2 className="mb-2 h-7 w-7 opacity-45" />
                <span className="text-[12.5px]">
                  {logs.length === 0 ? "尚无日志输出" : "未匹配到包含搜索词的日志"}
                </span>
              </div>
            ) : (
              filteredLogs.map((entry, index) => (
                <VpnLogRow key={entry.id} entry={entry} lineNumber={index + 1} />
              ))
            )}
          </div>
        </div>
      </div>
    </div>
  );
});
