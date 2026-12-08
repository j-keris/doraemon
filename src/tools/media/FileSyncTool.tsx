import React, { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowDown,
  ArrowLeftRight,
  ArrowRight,
  ArrowUp,
  CheckCircle2,
  Eye,
  FolderOpen,
  FolderPlus,
  FolderSync,
  GitCompareArrows,
  KeyRound,
  Laptop,
  Link2,
  Pause,
  Pencil,
  Play,
  RefreshCw,
  RotateCcw,
  ScrollText,
  SlidersHorizontal,
  Trash2,
  Unlink,
  Wifi,
  WifiOff,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  CopyButton,
  EmptyState,
  Modal,
  NativeOnlyNotice,
  SectionCard,
  Toggle,
  ToolShell,
  formatBytes,
  formatRelativeTime,
} from "@/components/ui";
import { api, isTauri, pickFiles, revealInFileManager } from "@/lib/tauri";
import { registerTauriListeners } from "@/lib/useTauriEvents";
import { useAppStore } from "@/store/useAppStore";
import type {
  RemoteFolderOffer,
  SyncConflictDiffPayload,
  SyncConflictItem,
  SyncFolder,
  SyncFolderInput,
  SyncLogItem,
  SyncPairingCode,
  SyncPeer,
  SyncPeerPingResult,
  SyncPlanPreview,
  SyncProgressEvent,
  SyncTrashItem,
  TailscalePeerCandidate,
  TailscaleStatus,
} from "@/types/tools";

type SyncTab = "folders" | "peers" | "conflicts" | "trash" | "logs" | "settings";

const DEV_IGNORE_PRESET = [
  "node_modules/",
  "target/",
  "dist/",
  "build/",
  ".next/",
  ".venv/",
  "__pycache__/",
  ".git/",
];

const MODE_OPTIONS = [
  { value: "bidirectional", label: "双向一致（推荐）", short: "双向" },
  { value: "send_only", label: "仅发送（本机 → 对端）", short: "仅发" },
  { value: "receive_only", label: "仅接收（对端 → 本机）", short: "仅收" },
];

const CONFLICT_OPTIONS = [
  { value: "keep_both", label: "保留双份（最安全）" },
  { value: "newer_wins", label: "较新者胜（旧版入回收站）" },
  { value: "manual", label: "跳过冲突、手动处理" },
];

const INTERVAL_OPTIONS = [
  { value: 0, label: "仅手动 / 实时监听" },
  { value: 60, label: "每 1 分钟兜底" },
  { value: 300, label: "每 5 分钟兜底（推荐）" },
  { value: 900, label: "每 15 分钟兜底" },
  { value: 1800, label: "每 30 分钟兜底" },
];

const ACTION_BADGE: Record<
  string,
  { label: string; tone: "blue" | "green" | "amber" | "red" | "neutral" }
> = {
  upload: { label: "上传", tone: "blue" },
  download: { label: "下载", tone: "green" },
  receive: { label: "接收", tone: "green" },
  move_remote: { label: "远端移动", tone: "neutral" },
  move_local: { label: "本地移动", tone: "neutral" },
  rename: { label: "重命名", tone: "neutral" },
  delete_remote: { label: "删对端", tone: "red" },
  delete_local: { label: "删本机", tone: "red" },
  delete: { label: "删除", tone: "red" },
  mkdir_remote: { label: "建目录", tone: "neutral" },
  mkdir_local: { label: "建目录", tone: "neutral" },
  rmdir_remote: { label: "删空目录", tone: "neutral" },
  rmdir_local: { label: "删空目录", tone: "neutral" },
  conflict: { label: "冲突", tone: "amber" },
  guard: { label: "熔断保护", tone: "red" },
  error: { label: "错误", tone: "red" },
};

const TRASH_REASON: Record<string, string> = {
  delete: "同步删除",
  overwrite: "覆盖备份",
  conflict_resolved: "冲突裁决",
  restore_backup: "还原前备份",
};

function mirrorRemoteMode(remoteMode: string): string {
  if (remoteMode === "send_only") return "receive_only";
  if (remoteMode === "receive_only") return "send_only";
  return "bidirectional";
}

function formatClock(ts?: number | null): string {
  if (!ts) return "从未";
  const d = new Date(ts);
  return `${d.toLocaleDateString()} ${d.toLocaleTimeString([], {
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  })}`;
}

interface DiffLineEntry {
  kind: -1 | 0 | 1;
  text: string;
}

interface DiffComputeResult {
  lines: DiffLineEntry[];
  added: number;
  removed: number;
  simplified: boolean;
}

const DIFF_ROW_HEIGHT = 18;
const DIFF_OVERSCAN = 20;
const DIFF_DEBOUNCE_MS = 80;
const REFRESH_DEBOUNCE_MS = 200;
const VIRTUAL_LIST_THRESHOLD = 60;
const LOG_ROW_HEIGHT = 36;
const TRASH_ROW_HEIGHT = 58;
const LIST_OVERSCAN = 12;

const LINE_DIFF_WORKER_SOURCE = `
function splitLines(text) {
  if (!text) return [];
  const normalized = text.endsWith("\\n") ? text.slice(0, -1) : text;
  return normalized.split("\\n");
}

function computeLineDiff(oldText, newText) {
  const a = splitLines(oldText);
  const b = splitLines(newText);
  const n = a.length;
  const m = b.length;

  let start = 0;
  while (start < n && start < m && a[start] === b[start]) start++;

  let endA = n;
  let endB = m;
  while (endA > start && endB > start && a[endA - 1] === b[endB - 1]) {
    endA--;
    endB--;
  }

  const lines = [];
  let added = 0;
  let removed = 0;
  let simplified = false;

  for (let i = 0; i < start; i++) {
    lines.push({ kind: 0, text: a[i] });
  }

  const aMid = a.slice(start, endA);
  const bMid = b.slice(start, endB);
  const N = aMid.length;
  const M = bMid.length;

  if (N === 0 && M > 0) {
    for (let j = 0; j < M; j++) {
      lines.push({ kind: 1, text: bMid[j] });
      added++;
    }
  } else if (M === 0 && N > 0) {
    for (let i = 0; i < N; i++) {
      lines.push({ kind: -1, text: aMid[i] });
      removed++;
    }
  } else if (N > 0 && M > 0) {
    const maxD = Math.min(N + M, 1500);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d++) {
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while (x < N && y < M && aMid[x] === bMid[y]) {
          x++;
          y++;
        }
        v[offset + k] = x;
        if (x >= N && y >= M) {
          foundD = d;
          break;
        }
      }
      trace.push(v.slice(offset - d, offset + d + 1));
      if (foundD !== -1) break;
    }

    if (foundD !== -1) {
      const midOps = [];
      let x = N;
      let y = M;
      for (let d = foundD; d > 0; d--) {
        const prevV = trace[d - 1];
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && prevV[k - 1 + (d - 1)] < prevV[k + 1 + (d - 1)])) {
          prevK = k + 1;
        } else {
          prevK = k - 1;
        }
        const prevX = prevV[prevK + (d - 1)];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          x--;
          y--;
          midOps.push({ kind: 0, text: aMid[x] });
        }
        if (x === prevX) {
          y--;
          midOps.push({ kind: 1, text: bMid[y] });
          added++;
        } else {
          x--;
          midOps.push({ kind: -1, text: aMid[x] });
          removed++;
        }
      }
      while (x > 0 && y > 0) {
        x--;
        y--;
        midOps.push({ kind: 0, text: aMid[x] });
      }
      for (let i = midOps.length - 1; i >= 0; i--) {
        lines.push(midOps[i]);
      }
    } else {
      simplified = true;
      for (let i = 0; i < N; i++) {
        lines.push({ kind: -1, text: aMid[i] });
        removed++;
      }
      for (let j = 0; j < M; j++) {
        lines.push({ kind: 1, text: bMid[j] });
        added++;
      }
    }
  }

  for (let i = endA; i < n; i++) {
    lines.push({ kind: 0, text: a[i] });
  }

  return { lines, added, removed, simplified };
}

self.onmessage = function (ev) {
  const { id, oldText, newText } = ev.data;
  const result = computeLineDiff(oldText, newText);
  self.postMessage({ id, result });
};
`;

const PairingCodeCard = memo(function PairingCodeCard({
  pairingCode,
  onExpire,
}: {
  pairingCode: SyncPairingCode;
  onExpire: () => void;
}) {
  const [remainingSec, setRemainingSec] = useState(() =>
    Math.max(0, Math.floor((pairingCode.expiresAt - Date.now()) / 1000)),
  );
  const onExpireRef = useRef(onExpire);
  onExpireRef.current = onExpire;

  useEffect(() => {
    const computeRemaining = () =>
      Math.max(0, Math.floor((pairingCode.expiresAt - Date.now()) / 1000));
    setRemainingSec(computeRemaining());
    const timer = window.setInterval(() => {
      const next = computeRemaining();
      setRemainingSec(next);
      if (next <= 0) {
        window.clearInterval(timer);
        onExpireRef.current();
      }
    }, 1000);
    return () => window.clearInterval(timer);
  }, [pairingCode.code, pairingCode.expiresAt]);

  return (
    <div className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-4 py-3.5">
      <div>
        <div className="text-[11.5px] text-[var(--text-secondary)]">
          在另一台 Mac 上选择「{pairingCode.deviceName}」并输入以下配对码（剩余{" "}
          <span className="font-mono font-semibold">{remainingSec}s</span>，单次有效）
        </div>
        <div className="mt-1 font-mono text-[28px] font-bold tracking-[0.25em] text-[var(--text-primary)]">
          {pairingCode.code}
        </div>
        <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
          地址：{pairingCode.address}:{pairingCode.port}
        </div>
      </div>
      <div className="flex items-center gap-2">
        <CopyButton text={pairingCode.code} label="复制配对码" />
        <CopyButton
          text={`${pairingCode.address}:${pairingCode.port}`}
          label="复制地址"
        />
      </div>
    </div>
  );
});

const ConflictDiffViewer = memo(function ConflictDiffViewer({
  payload,
}: {
  payload: SyncConflictDiffPayload;
}) {
  const [result, setResult] = useState<DiffComputeResult | null>(null);
  const [computing, setComputing] = useState(true);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(288);
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const scrollRafRef = useRef<number | null>(null);
  const jobIdRef = useRef(0);

  useEffect(() => {
    let cancelled = false;
    let worker: Worker | null = null;
    let workerUrl: string | null = null;
    const jobId = ++jobIdRef.current;
    setComputing(true);
    setScrollTop(0);
    if (scrollRef.current) scrollRef.current.scrollTop = 0;

    const cleanupWorker = () => {
      if (worker) {
        worker.terminate();
        worker = null;
      }
      if (workerUrl) {
        URL.revokeObjectURL(workerUrl);
        workerUrl = null;
      }
    };

    const runFallback = async () => {
      try {
        const { diffLines } = await import("diff");
        if (cancelled || jobId !== jobIdRef.current) return;
        const chunks = diffLines(payload.conflictText, payload.localText);
        const lines: DiffLineEntry[] = [];
        let added = 0;
        let removed = 0;
        for (const part of chunks) {
          const kind: -1 | 0 | 1 = part.added ? 1 : part.removed ? -1 : 0;
          const raw = part.value.endsWith("\n") ? part.value.slice(0, -1) : part.value;
          const split = raw.split("\n");
          for (const line of split) {
            lines.push({ kind, text: line });
            if (kind === 1) added++;
            else if (kind === -1) removed++;
          }
        }
        if (!cancelled && jobId === jobIdRef.current) {
          setResult({ lines, added, removed, simplified: false });
          setComputing(false);
        }
      } catch {
        if (!cancelled && jobId === jobIdRef.current) {
          setResult({ lines: [], added: 0, removed: 0, simplified: false });
          setComputing(false);
        }
      }
    };

    const timer = window.setTimeout(() => {
      if (cancelled) return;
      if (typeof Worker !== "undefined" && typeof Blob !== "undefined") {
        try {
          const blob = new Blob([LINE_DIFF_WORKER_SOURCE], { type: "application/javascript" });
          workerUrl = URL.createObjectURL(blob);
          worker = new Worker(workerUrl);
          worker.onmessage = (ev: MessageEvent<{ id: number; result: DiffComputeResult }>) => {
            cleanupWorker();
            if (cancelled || ev.data.id !== jobIdRef.current) return;
            setResult(ev.data.result);
            setComputing(false);
          };
          worker.onerror = () => {
            cleanupWorker();
            void runFallback();
          };
          worker.postMessage({
            id: jobId,
            oldText: payload.conflictText,
            newText: payload.localText,
          });
          return;
        } catch {
          cleanupWorker();
        }
      }
      void runFallback();
    }, DIFF_DEBOUNCE_MS);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
      cleanupWorker();
    };
  }, [payload]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [result]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null) {
        window.cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = window.requestAnimationFrame(() => {
      scrollRafRef.current = null;
      if (scrollRef.current) {
        setScrollTop(scrollRef.current.scrollTop);
      }
    });
  }, []);

  const lines = result?.lines ?? [];
  const totalHeight = lines.length * DIFF_ROW_HEIGHT;
  const startIdx = Math.max(0, Math.floor(scrollTop / DIFF_ROW_HEIGHT) - DIFF_OVERSCAN);
  const endIdx = Math.min(
    lines.length,
    Math.ceil((scrollTop + viewportHeight) / DIFF_ROW_HEIGHT) + DIFF_OVERSCAN,
  );
  const visibleSlice = lines.slice(startIdx, endIdx);

  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
        <span>红色 (-) = 冲突副本 · 绿色 (+) = 当前主文件</span>
        <span className="flex items-center gap-2 font-mono text-[10.5px]">
          {result && (
            <>
              <span className="text-emerald-600 dark:text-emerald-300">+{result.added}</span>
              <span className="text-rose-600 dark:text-rose-300">-{result.removed}</span>
              <span>共 {lines.length} 行</span>
            </>
          )}
          {result?.simplified && <span className="text-amber-500">差异过大 · 块级对比</span>}
          {payload.truncated && <span className="text-amber-500">仅预览前 512 KB</span>}
        </span>
      </div>
      {computing ? (
        <div className="p-4 text-center text-[11.5px] text-[var(--text-muted)]">
          正在后台计算文本差异…
        </div>
      ) : (
        <div
          ref={scrollRef}
          onScroll={handleScroll}
          className="h-72 overflow-auto p-2.5 font-mono text-[11px]"
        >
          <div style={{ height: totalHeight, position: "relative" }}>
            <div
              style={{
                transform: `translateY(${startIdx * DIFF_ROW_HEIGHT}px)`,
                position: "absolute",
                top: 0,
                left: 0,
                right: 0,
              }}
            >
              {visibleSlice.map((line, offset) => {
                const idx = startIdx + offset;
                return (
                  <div
                    key={idx}
                    style={{ height: DIFF_ROW_HEIGHT, lineHeight: `${DIFF_ROW_HEIGHT}px` }}
                    className={`whitespace-pre px-1 ${
                      line.kind === 1
                        ? "bg-emerald-500/14 text-emerald-800 dark:text-emerald-200"
                        : line.kind === -1
                          ? "bg-rose-500/14 text-rose-800 dark:text-rose-200"
                          : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {line.kind === 1 ? "+ " : line.kind === -1 ? "- " : "  "}
                    {line.text}
                  </div>
                );
              })}
            </div>
          </div>
        </div>
      )}
    </>
  );
});

const VirtualizedSyncLogs = memo(function VirtualizedSyncLogs({
  logs,
  folderNameMap,
}: {
  logs: SyncLogItem[];
  folderNameMap: Record<string, string>;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(400);
  const virtualize = logs.length > VIRTUAL_LIST_THRESHOLD;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !virtualize || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [virtualize]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (!virtualize || rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop);
    });
  }, [virtualize]);

  const startIdx = virtualize
    ? Math.max(0, Math.floor(scrollTop / LOG_ROW_HEIGHT) - LIST_OVERSCAN)
    : 0;
  const endIdx = virtualize
    ? Math.min(logs.length, Math.ceil((scrollTop + viewportHeight) / LOG_ROW_HEIGHT) + LIST_OVERSCAN)
    : logs.length;
  const visibleLogs = virtualize ? logs.slice(startIdx, endIdx) : logs;

  const renderRow = (l: SyncLogItem) => {
    const meta = ACTION_BADGE[l.action] ?? {
      label: l.action,
      tone: "neutral" as const,
    };
    return (
      <div
        key={l.id}
        style={virtualize ? { height: LOG_ROW_HEIGHT } : undefined}
        className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3 py-2 text-[11.5px] transition-colors last:border-b-0 hover:bg-[var(--bg-hover-soft)]"
      >
        <div className="flex min-w-0 items-center gap-2">
          <Badge tone={l.level === "error" ? "red" : meta.tone} className="shrink-0">
            {meta.label}
          </Badge>
          <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
            [{folderNameMap[l.folderId] ?? l.folderId}]
          </span>
          <span className="truncate font-mono text-[var(--text-primary)]">
            {l.relPath || l.detail || "—"}
          </span>
          {l.relPath && l.detail && (
            <span className="truncate text-[10.5px] text-[var(--text-muted)]">· {l.detail}</span>
          )}
        </div>
        <div className="flex shrink-0 items-center gap-2 font-mono text-[10.5px] text-[var(--text-muted)]">
          {l.bytes > 0 && <span>{formatBytes(l.bytes)}</span>}
          <span>{formatRelativeTime(l.createdAt)}</span>
        </div>
      </div>
    );
  };

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="max-h-[calc(100vh-300px)] min-h-[260px] overflow-y-auto"
    >
      {virtualize ? (
        <div style={{ height: logs.length * LOG_ROW_HEIGHT, position: "relative" }}>
          <div
            style={{
              transform: `translateY(${startIdx * LOG_ROW_HEIGHT}px)`,
              position: "absolute",
              top: 0,
              left: 0,
              right: 0,
            }}
          >
            {visibleLogs.map(renderRow)}
          </div>
        </div>
      ) : (
        visibleLogs.map(renderRow)
      )}
    </div>
  );
});

const VirtualizedTrashList = memo(function VirtualizedTrashList({
  items,
  onRestore,
}: {
  items: SyncTrashItem[];
  onRestore: (item: SyncTrashItem) => void | Promise<void>;
}) {
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const rafRef = useRef<number | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(460);
  const virtualize = items.length > VIRTUAL_LIST_THRESHOLD;

  useEffect(() => {
    const el = scrollRef.current;
    if (!el || !virtualize || typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const h = entries[0]?.contentRect.height;
      if (h && h > 0) setViewportHeight(h);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, [virtualize]);

  useEffect(() => {
    return () => {
      if (rafRef.current !== null) window.cancelAnimationFrame(rafRef.current);
    };
  }, []);

  const handleScroll = useCallback(() => {
    if (!virtualize || rafRef.current !== null) return;
    rafRef.current = window.requestAnimationFrame(() => {
      rafRef.current = null;
      if (scrollRef.current) setScrollTop(scrollRef.current.scrollTop);
    });
  }, [virtualize]);

  const startIdx = virtualize
    ? Math.max(0, Math.floor(scrollTop / TRASH_ROW_HEIGHT) - LIST_OVERSCAN)
    : 0;
  const endIdx = virtualize
    ? Math.min(
        items.length,
        Math.ceil((scrollTop + viewportHeight) / TRASH_ROW_HEIGHT) + LIST_OVERSCAN,
      )
    : items.length;
  const visibleItems = virtualize ? items.slice(startIdx, endIdx) : items;

  const renderRow = (item: SyncTrashItem) => (
    <div
      key={item.id}
      style={virtualize ? { height: TRASH_ROW_HEIGHT } : undefined}
      className="flex items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5 transition-colors last:border-b-0 hover:bg-[var(--bg-hover-soft)]"
    >
      <div className="min-w-0">
        <div className="flex items-center gap-1.5">
          <Badge tone="neutral" className="shrink-0">
            {item.folderName}
          </Badge>
          <Badge tone={item.reason === "delete" ? "red" : "amber"} className="shrink-0">
            {TRASH_REASON[item.reason] ?? item.reason}
          </Badge>
          <span className="truncate font-mono text-[12px] text-[var(--text-primary)]">
            {item.relPath}
          </span>
        </div>
        <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
          {formatBytes(item.size)} · {formatClock(item.deletedAt)}
        </div>
      </div>
      <div className="flex shrink-0 items-center gap-1.5">
        <Button
          size="xs"
          variant="ghost"
          onClick={() => void revealInFileManager(item.trashPath)}
          title="在访达中显示备份文件"
        >
          <FolderOpen className="h-3.5 w-3.5" />
        </Button>
        <Button size="xs" variant="secondary" onClick={() => void onRestore(item)}>
          <RotateCcw className="h-3 w-3" />
          还原
        </Button>
      </div>
    </div>
  );

  if (!virtualize) {
    return <div>{visibleItems.map(renderRow)}</div>;
  }

  return (
    <div
      ref={scrollRef}
      onScroll={handleScroll}
      className="max-h-[calc(100vh-300px)] min-h-[260px] overflow-y-auto"
    >
      <div style={{ height: items.length * TRASH_ROW_HEIGHT, position: "relative" }}>
        <div
          style={{
            transform: `translateY(${startIdx * TRASH_ROW_HEIGHT}px)`,
            position: "absolute",
            top: 0,
            left: 0,
            right: 0,
          }}
        >
          {visibleItems.map(renderRow)}
        </div>
      </div>
    </div>
  );
});

export default function FileSyncTool() {
  const syncSettings = useAppStore((s) => s.settings.sync);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const toast = useAppStore((s) => s.toast);
  const native = isTauri();

  const [tab, setTab] = useState<SyncTab>("folders");
  const tabRef = useRef<SyncTab>(tab);
  tabRef.current = tab;
  const [tsStatus, setTsStatus] = useState<TailscaleStatus | null>(null);
  const [loadingTs, setLoadingTs] = useState(false);
  const [peers, setPeers] = useState<SyncPeer[]>([]);
  const [folders, setFolders] = useState<SyncFolder[]>([]);
  const [conflicts, setConflicts] = useState<SyncConflictItem[]>([]);
  const [conflictsLoaded, setConflictsLoaded] = useState(false);
  const [trashItems, setTrashItems] = useState<SyncTrashItem[]>([]);
  const [trashLoaded, setTrashLoaded] = useState(false);
  const [logs, setLogs] = useState<SyncLogItem[]>([]);
  const [logFolderFilter, setLogFolderFilter] = useState<string>("all");
  const [remoteOffers, setRemoteOffers] = useState<
    Array<{ peer: SyncPeer; offer: RemoteFolderOffer }>
  >([]);
  const [pingMap, setPingMap] = useState<Record<string, SyncPeerPingResult>>({});
  const [progressMap, setProgressMap] = useState<Record<string, SyncProgressEvent>>({});
  const [syncingAll, setSyncingAll] = useState(false);

  // Pairing states
  const [pairingCode, setPairingCode] = useState<SyncPairingCode | null>(null);
  const [pairTarget, setPairTarget] = useState<{
    name: string;
    address: string;
    port: number;
    nodeId?: string | null;
  } | null>(null);
  const [pairCodeInput, setPairCodeInput] = useState("");
  const [manualAddr, setManualAddr] = useState("");
  const [manualPort, setManualPort] = useState("39421");
  const [manualCode, setManualCode] = useState("");
  const [pairingBusy, setPairingBusy] = useState(false);

  // Folder editor states
  const [editorOpen, setEditorOpen] = useState(false);
  const [editingId, setEditingId] = useState<string | null>(null);
  const [formId, setFormId] = useState("");
  const [formPeerId, setFormPeerId] = useState("");
  const [formName, setFormName] = useState("");
  const [formPath, setFormPath] = useState("");
  const [formMode, setFormMode] = useState("bidirectional");
  const [formConflict, setFormConflict] = useState("keep_both");
  const [formWatch, setFormWatch] = useState(true);
  const [formInterval, setFormInterval] = useState(300);
  const [formIgnores, setFormIgnores] = useState("");

  // Dry-run preview states
  const [preview, setPreview] = useState<SyncPlanPreview | null>(null);
  const [previewLoadingId, setPreviewLoadingId] = useState<string | null>(null);
  const [initialConflictChoice, setInitialConflictChoice] = useState<
    "keep_both" | "prefer_local" | "prefer_remote"
  >("keep_both");

  // Conflict diff viewer
  const [activeDiffId, setActiveDiffId] = useState<string | null>(null);
  const [diffPayload, setDiffPayload] = useState<SyncConflictDiffPayload | null>(null);
  const [loadingDiff, setLoadingDiff] = useState(false);

  // Sync settings drafts
  const [deviceNameDraft, setDeviceNameDraft] = useState(syncSettings.deviceName);
  const [portDraft, setPortDraft] = useState(String(syncSettings.listenPort));
  const [retentionDraft, setRetentionDraft] = useState(String(syncSettings.trashRetentionDays));
  const [maxMbDraft, setMaxMbDraft] = useState(String(syncSettings.trashMaxMb));
  const [guardCountDraft, setGuardCountDraft] = useState(
    String(syncSettings.massDeleteGuardCount),
  );
  const [guardRatioDraft, setGuardRatioDraft] = useState(
    String(Math.round(syncSettings.massDeleteGuardRatio * 100)),
  );

  useEffect(() => {
    setDeviceNameDraft(syncSettings.deviceName);
    setPortDraft(String(syncSettings.listenPort));
    setRetentionDraft(String(syncSettings.trashRetentionDays));
    setMaxMbDraft(String(syncSettings.trashMaxMb));
    setGuardCountDraft(String(syncSettings.massDeleteGuardCount));
    setGuardRatioDraft(String(Math.round(syncSettings.massDeleteGuardRatio * 100)));
  }, [syncSettings]);

  const mountedRef = useRef(true);
  const refreshSeqRef = useRef(0);
  const refreshInFlightRef = useRef(false);
  const pendingRefreshRef = useRef<{
    withTailscale: boolean;
    includeConflicts: boolean;
    includeTrash: boolean;
    includeLogs: boolean;
  } | null>(null);
  const refreshDebounceTimerRef = useRef<number | null>(null);
  const debouncedTailscaleRef = useRef(false);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (refreshDebounceTimerRef.current !== null) {
        window.clearTimeout(refreshDebounceTimerRef.current);
        refreshDebounceTimerRef.current = null;
      }
    };
  }, []);

  const refreshData = useCallback(async (withTailscale = true, tabOverride?: SyncTab) => {
    if (!isTauri()) return;
    if (refreshDebounceTimerRef.current !== null) {
      window.clearTimeout(refreshDebounceTimerRef.current);
      refreshDebounceTimerRef.current = null;
      if (debouncedTailscaleRef.current) {
        withTailscale = true;
        debouncedTailscaleRef.current = false;
      }
    }

    const activeTab = tabOverride ?? tabRef.current;
    const req = {
      withTailscale,
      includeConflicts: activeTab === "conflicts",
      includeTrash: activeTab === "trash",
      includeLogs: activeTab === "logs",
    };

    if (refreshInFlightRef.current) {
      const prev = pendingRefreshRef.current;
      pendingRefreshRef.current = prev
        ? {
            withTailscale: prev.withTailscale || req.withTailscale,
            includeConflicts: prev.includeConflicts || req.includeConflicts,
            includeTrash: prev.includeTrash || req.includeTrash,
            includeLogs: prev.includeLogs || req.includeLogs,
          }
        : req;
      return;
    }

    refreshInFlightRef.current = true;
    let currentReq: typeof req | null = req;
    try {
      while (currentReq && mountedRef.current) {
        const nextReq = currentReq;
        currentReq = null;
        const seq = ++refreshSeqRef.current;
        if (nextReq.withTailscale) setLoadingTs(true);
        try {
          const [peerList, folderList, conflictList, trashList, logList, ts] = await Promise.all([
            api.listSyncPeers().catch(() => null),
            api.listSyncFolders().catch(() => null),
            nextReq.includeConflicts ? api.listSyncConflicts().catch(() => null) : Promise.resolve(null),
            nextReq.includeTrash ? api.listSyncTrash(null, 150).catch(() => null) : Promise.resolve(null),
            nextReq.includeLogs ? api.listSyncLogs(null, 150).catch(() => null) : Promise.resolve(null),
            nextReq.withTailscale ? api.getTailscaleStatus().catch(() => null) : Promise.resolve(null),
          ]);
          if (!mountedRef.current || seq !== refreshSeqRef.current) continue;
          if (peerList) setPeers(peerList);
          if (folderList) setFolders(folderList);
          if (nextReq.includeConflicts && conflictList) {
            setConflicts(conflictList);
            setConflictsLoaded(true);
          }
          if (nextReq.includeTrash && trashList) {
            setTrashItems(trashList);
            setTrashLoaded(true);
          }
          if (nextReq.includeLogs && logList) setLogs(logList);
          if (ts) setTsStatus(ts);
        } finally {
          if (nextReq.withTailscale && mountedRef.current) setLoadingTs(false);
        }

        if (pendingRefreshRef.current) {
          currentReq = pendingRefreshRef.current;
          pendingRefreshRef.current = null;
        }
      }
    } finally {
      refreshInFlightRef.current = false;
    }
  }, []);

  const scheduleRefresh = useCallback(
    (withTailscale = false) => {
      if (withTailscale) debouncedTailscaleRef.current = true;
      if (refreshDebounceTimerRef.current !== null) {
        window.clearTimeout(refreshDebounceTimerRef.current);
      }
      refreshDebounceTimerRef.current = window.setTimeout(() => {
        refreshDebounceTimerRef.current = null;
        const tsFlag = debouncedTailscaleRef.current;
        debouncedTailscaleRef.current = false;
        void refreshData(tsFlag);
      }, REFRESH_DEBOUNCE_MS);
    },
    [refreshData],
  );

  const discoverRemoteOffers = useCallback(async (peerList: SyncPeer[]) => {
    if (!isTauri() || peerList.length === 0) {
      setRemoteOffers([]);
      return;
    }
    const found: Array<{ peer: SyncPeer; offer: RemoteFolderOffer }> = [];
    await Promise.all(
      peerList.map(async (peer) => {
        try {
          const list = await api.listRemoteFolders(peer.id);
          for (const offer of list) {
            if (!offer.alreadyBound) {
              found.push({ peer, offer });
            }
          }
        } catch {
          // Offline peers are ignored quietly during passive discovery.
        }
      }),
    );
    if (mountedRef.current) setRemoteOffers(found);
  }, []);

  useEffect(() => {
    void refreshData(true);
  }, [refreshData]);

  useEffect(() => {
    if (tab === "conflicts" || tab === "trash" || tab === "logs") {
      void refreshData(false, tab);
    }
  }, [tab, refreshData]);

  const peersRef = useRef(peers);
  peersRef.current = peers;
  const peerIdsKey = useMemo(
    () =>
      peers
        .map((p) => p.id)
        .sort()
        .join(","),
    [peers],
  );

  useEffect(() => {
    if (syncSettings.enabled && peerIdsKey) {
      void discoverRemoteOffers(peersRef.current);
    } else {
      setRemoteOffers([]);
    }
  }, [syncSettings.enabled, peerIdsKey, folders.length, discoverRemoteOffers]);

  useEffect(() => {
    if (!isTauri()) return;
    return registerTauriListeners(async (add) => {
      await add<SyncProgressEvent>("doraemon://sync-status-changed", (evt) => {
        setProgressMap((prev) => {
          const next = { ...prev };
          if (evt.phase === "scanning" || evt.phase === "transferring") {
            next[evt.folderId] = evt;
          } else {
            delete next[evt.folderId];
          }
          return next;
        });
        if (evt.phase !== "scanning" && evt.phase !== "transferring") {
          scheduleRefresh(false);
        }
      });
      await add<number>("doraemon://sync-peers-changed", () => {
        scheduleRefresh(true);
      });
      await add<unknown>("doraemon://sync-overview-changed", () => {
        scheduleRefresh(false);
      });
    });
  }, [scheduleRefresh]);

  const handleToggleService = async (enabled: boolean) => {
    try {
      await updateSettings({ sync: { ...syncSettings, enabled } });
      toast(
        enabled ? "已启用同步服务，正在启动监听…" : "已停止同步服务",
        "success",
      );
    } catch (e) {
      toast(String(e), "error");
    }
    await refreshData(true);
  };

  const handleRestartServer = async () => {
    try {
      const addr = await api.restartSyncServer();
      toast(addr ? `服务已监听 ${addr}` : "同步服务未启用", "success");
    } catch (e) {
      toast(String(e), "error");
    }
    await refreshData(true);
  };

  const handleGenerateCode = async () => {
    try {
      const res = await api.startSyncPairing();
      setPairingCode(res);
      toast("已生成一次性配对码（5 分钟有效）", "success");
    } catch (e) {
      toast(String(e), "error");
    }
  };

  const handleExpirePairingCode = useCallback(() => {
    setPairingCode(null);
  }, []);

  const submitPair = async (
    address: string,
    port: number,
    code: string,
    nodeId?: string | null,
  ) => {
    setPairingBusy(true);
    try {
      const peer = await api.pairWithPeer({
        address,
        port,
        code,
        tailscaleNodeId: nodeId ?? null,
      });
      toast(`已成功与「${peer.name}」双向配对`, "success");
      setPairTarget(null);
      setPairCodeInput("");
      setManualCode("");
      await refreshData(true);
    } catch (e) {
      toast(`配对失败: ${String(e)}`, "error");
    } finally {
      setPairingBusy(false);
    }
  };

  const handlePingPeer = async (peerId: string) => {
    try {
      const res = await api.pingSyncPeer(peerId);
      setPingMap((prev) => ({ ...prev, [peerId]: res }));
      if (res.reachable) {
        toast(`连通正常 (${res.latencyMs ?? 0} ms)`, "success");
      } else {
        toast(res.error || "对端不可达", "error");
      }
    } catch (e) {
      toast(String(e), "error");
    }
  };

  const handleRemovePeer = async (peer: SyncPeer) => {
    const linked = folders.filter((f) => f.peerId === peer.id).length;
    const ok = window.confirm(
      linked > 0
        ? `确定解绑设备「${peer.name}」？关联的 ${linked} 个同步目录配置也会一并移除（不会删除本地文件）。`
        : `确定解绑设备「${peer.name}」？`,
    );
    if (!ok) return;
    try {
      await api.removeSyncPeer(peer.id);
      toast(`已解绑「${peer.name}」`, "info");
      await refreshData(true);
    } catch (e) {
      toast(String(e), "error");
    }
  };

  const openNewFolderForm = (prefill?: {
    id?: string;
    peerId?: string;
    name?: string;
    mode?: string;
    ignorePatterns?: string[];
  }) => {
    setEditingId(null);
    setFormId(prefill?.id ?? "");
    setFormPeerId(prefill?.peerId ?? peers[0]?.id ?? "");
    setFormName(prefill?.name ?? "");
    setFormPath("");
    setFormMode(prefill?.mode ?? "bidirectional");
    setFormConflict("keep_both");
    setFormWatch(true);
    setFormInterval(300);
    setFormIgnores((prefill?.ignorePatterns ?? []).join("\n"));
    setEditorOpen(true);
    setTab("folders");
  };

  const openEditFolderForm = (f: SyncFolder) => {
    setEditingId(f.id);
    setFormId(f.id);
    setFormPeerId(f.peerId);
    setFormName(f.name);
    setFormPath(f.localPath);
    setFormMode(f.mode);
    setFormConflict(f.conflictPolicy);
    setFormWatch(f.watchEnabled);
    setFormInterval(f.intervalSecs);
    setFormIgnores(f.ignorePatterns.join("\n"));
    setEditorOpen(true);
  };

  const handlePickFolder = async () => {
    const picked = await pickFiles({ directory: true, title: "选择要同步的本地文件夹" });
    if (!picked || picked.length === 0) return;
    const dir = picked[0];
    setFormPath(dir);
    if (!formName.trim()) {
      const base = dir.split(/[\\/]/).filter(Boolean).pop();
      if (base) setFormName(base);
    }
  };

  const handleAppendDevPreset = () => {
    const existing = new Set(
      formIgnores
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
    );
    for (const p of DEV_IGNORE_PRESET) existing.add(p);
    setFormIgnores(Array.from(existing).join("\n"));
  };

  const handleSaveFolder = async () => {
    if (!formPeerId) {
      toast("请先在「设备配对」中绑定另一台 Mac", "error");
      return;
    }
    const input: SyncFolderInput = {
      id: formId.trim() || null,
      peerId: formPeerId,
      name: formName.trim(),
      localPath: formPath.trim(),
      mode: formMode,
      conflictPolicy: formConflict,
      ignorePatterns: formIgnores
        .split(/\r?\n/)
        .map((s) => s.trim())
        .filter(Boolean),
      watchEnabled: formWatch,
      intervalSecs: formInterval,
      paused: editingId ? folders.find((f) => f.id === editingId)?.paused ?? false : false,
    };
    try {
      const saved = await api.upsertSyncFolder(input);
      toast(`已保存同步目录「${saved.name}」`, "success");
      setEditorOpen(false);
      await refreshData(false);
    } catch (e) {
      toast(`保存失败: ${String(e)}`, "error");
    }
  };

  const handleDeleteFolder = async (f: SyncFolder) => {
    if (!window.confirm(`确定移除同步目录「${f.name}」配置？（不会删除磁盘上的任何文件）`)) {
      return;
    }
    try {
      await api.deleteSyncFolder(f.id);
      toast(`已移除「${f.name}」`, "info");
      await refreshData(false);
    } catch (e) {
      toast(String(e), "error");
    }
  };

  const handlePreviewFolder = async (folderId: string) => {
    setPreviewLoadingId(folderId);
    try {
      const plan = await api.previewSyncFolder(folderId);
      setPreview(plan);
      setInitialConflictChoice("keep_both");
    } catch (e) {
      toast(`差异预演失败: ${String(e)}`, "error");
    } finally {
      setPreviewLoadingId(null);
    }
  };

  const handleRunSync = async (
    folderId: string,
    options?: { allowMassDelete?: boolean; conflictOverride?: string | null },
  ) => {
    try {
      const res = await api.runSyncFolder(folderId, options);
      if (res.status === "guard_blocked" && res.plan) {
        setPreview(res.plan);
        toast(res.message, "error");
      } else if (res.status === "error") {
        toast(res.message, "error");
      } else if (res.status === "conflict") {
        toast(res.message, "info");
      } else {
        toast(res.message, "success");
      }
      await refreshData(false);
    } catch (e) {
      toast(`同步失败: ${String(e)}`, "error");
    }
  };

  const handleRunSyncAll = async () => {
    if (syncingAll) return;
    setSyncingAll(true);
    try {
      const list = await api.runSyncAll();
      if (list.length === 0) {
        toast("暂无未暂停的同步目录", "info");
      } else {
        const bad = list.find((r) => r.status === "error" || r.status === "guard_blocked");
        const conf = list.find((r) => r.status === "conflict");
        if (bad) toast(bad.message, "error");
        else if (conf) toast(conf.message, "info");
        else toast(`已完成 ${list.length} 个目录同步`, "success");
      }
      await refreshData(false);
    } catch (e) {
      toast(String(e), "error");
    } finally {
      setSyncingAll(false);
    }
  };

  const handleOpenDiff = async (item: SyncConflictItem) => {
    if (activeDiffId === item.id) {
      setActiveDiffId(null);
      setDiffPayload(null);
      return;
    }
    setActiveDiffId(item.id);
    setLoadingDiff(true);
    try {
      const payload = await api.getSyncConflictDiff(item.id);
      setDiffPayload(payload);
    } catch (e) {
      toast(`读取差异失败: ${String(e)}`, "error");
      setActiveDiffId(null);
    } finally {
      setLoadingDiff(false);
    }
  };

  const handleResolveConflict = async (
    item: SyncConflictItem,
    choice: "keep_local" | "keep_conflict" | "keep_both",
  ) => {
    try {
      await api.resolveSyncConflict(item.id, choice);
      if (activeDiffId === item.id) {
        setActiveDiffId(null);
        setDiffPayload(null);
      }
      toast(
        choice === "keep_conflict"
          ? "已采用冲突副本（旧主文件已入回收站），请点击同步推送到对端"
          : choice === "keep_local"
            ? "已保留主文件（冲突副本已移入回收站）"
            : "已保留双份并忽略提醒",
        "success",
      );
      await refreshData(false);
    } catch (e) {
      toast(`处理失败: ${String(e)}`, "error");
    }
  };

  const handleRestoreTrash = useCallback(
    async (item: SyncTrashItem) => {
      try {
        const restored = await api.restoreSyncTrashItem(item.id);
        toast(`已还原到 ${restored}`, "success");
        await refreshData(false);
      } catch (e) {
        toast(`还原失败: ${String(e)}`, "error");
      }
    },
    [refreshData, toast],
  );

  const handlePurgeTrash = async () => {
    if (!window.confirm("确定永久清空同步回收站中的所有备份文件？此操作不可撤销。")) return;
    try {
      const n = await api.purgeSyncTrash();
      toast(`已清空 ${n} 个备份文件`, "success");
      await refreshData(false);
    } catch (e) {
      toast(String(e), "error");
    }
  };

  const handleSaveGlobalSyncSettings = async () => {
    const port = Math.max(1024, Math.min(65535, Math.round(Number(portDraft) || 39421)));
    const retention = Math.max(1, Math.min(365, Math.round(Number(retentionDraft) || 14)));
    const maxMb = Math.max(64, Math.min(51200, Math.round(Number(maxMbDraft) || 1024)));
    const guardCount = Math.max(1, Math.min(100000, Math.round(Number(guardCountDraft) || 20)));
    const guardRatio = Math.max(0.05, Math.min(1, (Number(guardRatioDraft) || 50) / 100));
    await updateSettings({
      sync: {
        ...syncSettings,
        deviceName: deviceNameDraft.trim() || syncSettings.deviceName,
        listenPort: port,
        trashRetentionDays: retention,
        trashMaxMb: maxMb,
        massDeleteGuardCount: guardCount,
        massDeleteGuardRatio: guardRatio,
      },
    });
    toast("同步全局参数已保存", "success");
    await refreshData(true);
  };

  const filteredLogs = useMemo(() => {
    if (logFolderFilter === "all") return logs;
    return logs.filter((l) => l.folderId === logFolderFilter);
  }, [logs, logFolderFilter]);

  const folderNameMap = useMemo(() => {
    const m: Record<string, string> = {};
    for (const f of folders) m[f.id] = f.name;
    return m;
  }, [folders]);

  const onlinePeerKeys = useMemo(() => {
    const set = new Set<string>();
    for (const p of tsStatus?.peers ?? []) {
      if (!p.online) continue;
      if (p.nodeId) set.add(p.nodeId);
      for (const ip of p.ips) set.add(ip);
      if (p.dnsName) set.add(p.dnsName);
    }
    return set;
  }, [tsStatus]);

  const conflictBadgeCount = useMemo(
    () =>
      conflictsLoaded
        ? conflicts.length
        : folders.reduce((sum, f) => sum + (f.conflictCount || 0), 0),
    [conflictsLoaded, conflicts.length, folders],
  );

  if (!native) {
    return (
      <ToolShell
        title="Tailscale 文件同步"
        description="基于 Tailscale 的双机文件夹双向同步，零 SSH 依赖、支持实时监听与安全回收站"
        fullHeight
      >
        <NativeOnlyNotice message="Tailscale 双机文件同步需要在 Tauri 桌面客户端中运行。" />
      </ToolShell>
    );
  }

  const preferredIp = tsStatus?.selfIps.find((ip) => ip.includes(".")) ?? tsStatus?.selfIps[0];

  const TABS: Array<{
    id: SyncTab;
    label: string;
    icon: React.ComponentType<{ className?: string }>;
    count?: number;
    warn?: boolean;
  }> = [
    { id: "folders", label: "同步目录", icon: FolderSync, count: folders.length },
    { id: "peers", label: "配对设备", icon: Laptop, count: peers.length },
    {
      id: "conflicts",
      label: "冲突处理",
      icon: GitCompareArrows,
      count: conflictBadgeCount,
      warn: conflictBadgeCount > 0,
    },
    {
      id: "trash",
      label: "安全回收站",
      icon: Trash2,
      count: trashLoaded ? trashItems.length : undefined,
    },
    { id: "logs", label: "活动日志", icon: ScrollText },
    { id: "settings", label: "高级设置", icon: SlidersHorizontal },
  ];

  return (
    <ToolShell
      title="Tailscale 文件同步"
      description="双 Mac 通过 Tailscale 加密内网点对点双向同步文件夹，支持三方 Diff、重命名零流量复用、冲突对比与安全回收站"
      fullHeight
      flush
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            disabled={loadingTs}
            onClick={() => void refreshData(true)}
          >
            <RefreshCw className={`h-3.5 w-3.5 ${loadingTs ? "animate-spin" : ""}`} />
            刷新状态
          </Button>
          <Button
            size="sm"
            variant="primary"
            disabled={!syncSettings.enabled || folders.length === 0 || syncingAll}
            onClick={() => void handleRunSyncAll()}
          >
            <FolderSync className={`h-3.5 w-3.5 ${syncingAll ? "animate-spin" : ""}`} />
            全部立即同步
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col md:flex-row">
        {/* Left macOS Vertical Navigation Sidebar */}
        <aside className="flex w-full shrink-0 flex-col border-b border-[var(--border-color)] bg-[var(--bg-surface)]/60 p-3 md:h-full md:w-[176px] md:overflow-y-auto md:border-r md:border-b-0">
          <nav
            aria-label="文件同步功能分区"
            className="flex gap-1 overflow-x-auto md:flex-col md:overflow-visible"
          >
            {TABS.map((t) => {
              const Icon = t.icon;
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setTab(t.id)}
                  className={`flex shrink-0 cursor-pointer items-center justify-between gap-2 rounded-[10px] px-2.5 py-2 text-left text-[12.5px] transition-colors md:w-full ${
                    active
                      ? "bg-[var(--bg-selected)] font-medium text-[var(--text-primary)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  <span className="flex min-w-0 items-center gap-2">
                    <Icon
                      className={`h-4 w-4 shrink-0 ${
                        active ? "text-[var(--text-primary)]" : "opacity-75"
                      }`}
                    />
                    <span className="truncate">{t.label}</span>
                  </span>
                  <span className="flex shrink-0 items-center gap-1.5">
                    {t.warn && (
                      <span
                        className="h-1.5 w-1.5 rounded-full bg-amber-500"
                        title="存在待处理同步冲突"
                      />
                    )}
                    {typeof t.count === "number" && (
                      <span
                        className={`rounded-full px-1.5 py-0.5 font-mono text-[10px] leading-none ${
                          active
                            ? "bg-[var(--accent)]/15 text-[var(--accent-text)]"
                            : "bg-[var(--bg-chip)] text-[var(--text-muted)]"
                        }`}
                      >
                        {t.count}
                      </span>
                    )}
                  </span>
                </button>
              );
            })}
          </nav>

          <div className="mt-auto hidden border-t border-[var(--border-subtle)] pt-3 md:block">
            <div className="flex items-center gap-2 px-1 text-[11px] text-[var(--text-muted)]">
              <span
                className={`h-2 w-2 shrink-0 rounded-full ${
                  tsStatus?.serverListening
                    ? "bg-emerald-500"
                    : tsStatus?.running
                      ? "bg-amber-500"
                      : "bg-[var(--text-muted)]/50"
                }`}
              />
              <span className="truncate">
                {tsStatus?.serverListening
                  ? "服务监听中"
                  : tsStatus?.running
                    ? "Tailscale 在线"
                    : "Tailscale 未连接"}
              </span>
            </div>
          </div>
        </aside>

        {/* Right Full-Height Independently Scrollable Workspace */}
        <div className="min-w-0 flex-1 overflow-y-auto px-5 py-4">
          <div className="space-y-4">
            {/* Service Status Banner */}
            <SectionCard>
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div className="flex min-w-0 items-center gap-3">
                  <div
                    className={`flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border ${
                      tsStatus?.serverListening
                        ? "border-emerald-500/30 bg-emerald-500/12 text-emerald-600 dark:text-emerald-400"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                    }`}
                  >
                    {tsStatus?.running ? (
                      <Wifi className="h-5 w-5" />
                    ) : (
                      <WifiOff className="h-5 w-5" />
                    )}
                  </div>
                  <div className="min-w-0">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                        {syncSettings.deviceName || tsStatus?.selfHostName || "本机 Mac"}
                      </span>
                      {tsStatus?.running ? (
                        <Badge tone="green">Tailscale 在线</Badge>
                      ) : tsStatus?.installed === false ? (
                        <Badge tone="red">未安装 Tailscale</Badge>
                      ) : (
                        <Badge tone="amber">Tailscale 未连接</Badge>
                      )}
                      {tsStatus?.serverListening ? (
                        <Badge tone="blue">监听 {tsStatus.serverBindAddr}</Badge>
                      ) : syncSettings.enabled ? (
                        <Badge tone="amber">等待监听</Badge>
                      ) : (
                        <Badge tone="neutral">服务已关闭</Badge>
                      )}
                    </div>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-[11.5px] text-[var(--text-muted)]">
                      <span>
                        {preferredIp ? (
                          <>
                            本机 IP：<code className="font-mono text-[var(--text-secondary)]">{preferredIp}</code>
                            {tsStatus?.selfDnsName ? ` (${tsStatus.selfDnsName})` : ""}
                          </>
                        ) : (
                          tsStatus?.error || "仅绑定 Tailscale 网卡 IP，不会暴露到局域网或公网"
                        )}
                      </span>
                      {preferredIp && <CopyButton text={preferredIp} label="复制 IP" size="xs" />}
                    </div>
                  </div>
                </div>

                <div className="flex shrink-0 items-center gap-3">
                  {syncSettings.enabled && !tsStatus?.serverListening && (
                    <Button size="xs" variant="secondary" onClick={() => void handleRestartServer()}>
                      重试绑定
                    </Button>
                  )}
                  <div className="flex items-center gap-2">
                    <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                      同步服务
                    </span>
                    <Toggle
                      label="启用 Tailscale 同步服务"
                      checked={syncSettings.enabled}
                      onChange={(v) => void handleToggleService(v)}
                    />
                  </div>
                </div>
              </div>

              {tsStatus?.serverError && syncSettings.enabled && (
                <AlertBanner tone="warning" className="mt-3">
                  {tsStatus.serverError}
                </AlertBanner>
              )}
            </SectionCard>

        {/* Dry-Run Preview Modal */}
        <Modal
          open={Boolean(preview)}
          onClose={() => setPreview(null)}
          title={
            preview
              ? `同步差异预演 · ${preview.folderName}${preview.isInitialSync ? "（首次同步）" : ""}`
              : "同步差异预演"
          }
          description="确认本次文件变更清单与预计传输量后再执行同步"
          icon={<GitCompareArrows className="h-4 w-4" />}
          maxWidth="xl"
          footer={
            preview ? (
              <>
                <Button size="sm" variant="secondary" onClick={() => setPreview(null)}>
                  关闭
                </Button>
                {preview.actions.length > 0 && (
                  <Button
                    size="sm"
                    variant={preview.massDeleteTriggered ? "danger" : "primary"}
                    onClick={() => {
                      const targetId = preview.folderId;
                      const allowDel = preview.massDeleteTriggered;
                      const override = preview.conflicts > 0 ? initialConflictChoice : null;
                      setPreview(null);
                      void handleRunSync(targetId, {
                        allowMassDelete: allowDel,
                        conflictOverride: override,
                      });
                    }}
                  >
                    {preview.massDeleteTriggered ? "我已确认，放行删除并同步" : "确认执行同步"}
                  </Button>
                )}
              </>
            ) : undefined
          }
        >
          {preview && (
            <div className="space-y-3">
              <div className="flex flex-wrap items-center gap-2 text-[12px]">
                <Badge tone="blue">↑ 上传 {preview.uploads}</Badge>
                <Badge tone="green">↓ 下载 {preview.downloads}</Badge>
                <Badge tone="neutral">⇄ 移动 {preview.moves}</Badge>
                <Badge tone={preview.deletesRemote > 0 ? "red" : "neutral"}>
                  删对端 {preview.deletesRemote}
                </Badge>
                <Badge tone={preview.deletesLocal > 0 ? "red" : "neutral"}>
                  删本机 {preview.deletesLocal}
                </Badge>
                <Badge tone={preview.conflicts > 0 ? "amber" : "neutral"}>
                  冲突 {preview.conflicts}
                </Badge>
                <Badge tone="neutral">已一致 {preview.converged}</Badge>
                <span className="ml-auto font-mono text-[11.5px] text-[var(--text-muted)]">
                  预计传输 {formatBytes(preview.transferBytes)}
                </span>
              </div>

              {preview.massDeleteTriggered && (
                <AlertBanner tone="error">{preview.massDeleteReason}</AlertBanner>
              )}

              {preview.conflicts > 0 && (
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px]">
                  <span className="text-amber-800 dark:text-amber-200">
                    本次检测到 {preview.conflicts} 个冲突文件，选择处理方式：
                  </span>
                  <select
                    value={initialConflictChoice}
                    onChange={(e) =>
                      setInitialConflictChoice(
                        e.target.value as "keep_both" | "prefer_local" | "prefer_remote",
                      )
                    }
                    className="h-8 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-2.5 pr-7 text-[11.5px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)]"
                  >
                    <option value="keep_both">保留双份（冲突副本，推荐）</option>
                    <option value="prefer_local">以本机为准（覆盖对端，旧版入回收站）</option>
                    <option value="prefer_remote">以对端为准（覆盖本机，旧版入回收站）</option>
                  </select>
                </div>
              )}

              {preview.actions.length === 0 ? (
                <EmptyState
                  compact
                  icon={<CheckCircle2 className="h-5 w-5 text-emerald-500" />}
                  title="双端文件已完全一致"
                  description="本次预演未发现差异，无需传输任何文件。"
                />
              ) : (
                <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                  <div className="flex items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                    <span>操作与路径</span>
                    <span>说明与大小</span>
                  </div>
                  <div className="max-h-[44vh] divide-y divide-[var(--border-subtle)] overflow-y-auto">
                    {preview.actions.slice(0, 200).map((a, idx) => {
                      const meta = ACTION_BADGE[a.action] ?? { label: a.action, tone: "neutral" as const };
                      return (
                        <div
                          key={`${a.action}-${a.relPath}-${idx}`}
                          className="flex items-center justify-between gap-2 px-3 py-2 text-[11.5px] transition-colors hover:bg-[var(--bg-hover-soft)]"
                        >
                          <div className="flex min-w-0 items-center gap-2">
                            <Badge tone={meta.tone} className="shrink-0">
                              {meta.label}
                            </Badge>
                            <span className="truncate font-mono text-[var(--text-primary)]">
                              {a.fromPath ? `${a.fromPath} → ${a.relPath}` : a.relPath}
                            </span>
                          </div>
                          <div className="flex shrink-0 items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                            <span>{a.reason}</span>
                            {a.bytes > 0 && <span className="font-mono">{formatBytes(a.bytes)}</span>}
                          </div>
                        </div>
                      );
                    })}
                    {preview.actions.length > 200 && (
                      <div className="px-3 py-2 text-center text-[11px] text-[var(--text-muted)]">
                        仅展示前 200 条，共 {preview.actions.length} 项变更
                      </div>
                    )}
                  </div>
                </div>
              )}
            </div>
          )}
        </Modal>

        {/* TAB 1: Folders */}
        {tab === "folders" && (
          <div className="space-y-4">
            {/* Auto-discovered unbound folders from paired Macs */}
            {remoteOffers.length > 0 && (
              <SectionCard title="发现来自对端的待绑定目录">
                <div className="space-y-2">
                  {remoteOffers.map(({ peer, offer }) => (
                    <div
                      key={`${peer.id}-${offer.id}`}
                      className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)]/70 px-3.5 py-2.5"
                    >
                      <div className="min-w-0">
                        <div className="flex items-center gap-2 text-[12.5px] font-medium text-[var(--text-primary)]">
                          <span>{offer.name}</span>
                          <Badge tone="blue">来自 {peer.name}</Badge>
                          <code className="font-mono text-[10.5px] text-[var(--text-muted)]">
                            {offer.id}
                          </code>
                        </div>
                        <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                          选择一个本机文件夹即可与对端建立双向同步
                        </div>
                      </div>
                      <Button
                        size="xs"
                        variant="primary"
                        onClick={() =>
                          openNewFolderForm({
                            id: offer.id,
                            peerId: peer.id,
                            name: offer.name,
                            mode: mirrorRemoteMode(offer.mode),
                            ignorePatterns: offer.ignorePatterns,
                          })
                        }
                      >
                        <Link2 className="h-3 w-3" />
                        选择本机目录并绑定
                      </Button>
                    </div>
                  ))}
                </div>
              </SectionCard>
            )}

            {/* Add / Edit Folder Modal */}
            <Modal
              open={editorOpen}
              onClose={() => setEditorOpen(false)}
              title={editingId ? "编辑同步目录" : "添加同步目录"}
              description="配置本机目录路径、对端设备、同步方向与忽略规则"
              icon={<FolderPlus className="h-4 w-4" />}
              maxWidth="lg"
              footer={
                <>
                  <Button size="sm" variant="secondary" onClick={() => setEditorOpen(false)}>
                    取消
                  </Button>
                  <Button size="sm" variant="primary" onClick={() => void handleSaveFolder()}>
                    保存目录
                  </Button>
                </>
              }
            >
              <div className="grid grid-cols-1 gap-3.5 sm:grid-cols-2">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      对端设备
                    </label>
                    <select
                      value={formPeerId}
                      onChange={(e) => setFormPeerId(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-7 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    >
                      {peers.map((p) => (
                        <option key={p.id} value={p.id}>
                          {p.name} ({p.address}:{p.port})
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      目录名称
                    </label>
                    <input
                      type="text"
                      value={formName}
                      onChange={(e) => setFormName(e.target.value)}
                      placeholder="例如：工作文档 / Notes"
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      本机文件夹路径
                    </label>
                    <div className="flex gap-2">
                      <input
                        type="text"
                        value={formPath}
                        onChange={(e) => setFormPath(e.target.value)}
                        placeholder="~/Documents/Notes"
                        className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                      />
                      <Button size="sm" variant="secondary" onClick={() => void handlePickFolder()}>
                        <FolderOpen className="h-3.5 w-3.5" />
                        选择
                      </Button>
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      共享目录 ID（双端一致）
                    </label>
                    <input
                      type="text"
                      value={formId}
                      disabled={Boolean(editingId)}
                      onChange={(e) => setFormId(e.target.value)}
                      placeholder="留空自动生成；绑定已有目录时填对端 ID"
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)] disabled:opacity-60"
                    />
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      同步方向
                    </label>
                    <select
                      value={formMode}
                      onChange={(e) => setFormMode(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-7 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    >
                      {MODE_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      冲突处理策略
                    </label>
                    <select
                      value={formConflict}
                      onChange={(e) => setFormConflict(e.target.value)}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-7 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    >
                      {CONFLICT_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                      定时巡检兜底
                    </label>
                    <select
                      value={formInterval}
                      onChange={(e) => setFormInterval(Number(e.target.value))}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-7 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    >
                      {INTERVAL_OPTIONS.map((o) => (
                        <option key={o.value} value={o.value}>
                          {o.label}
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2.5 sm:col-span-2">
                    <div>
                      <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                        实时文件监听（macOS FSEvents）
                      </div>
                      <div className="text-[11px] text-[var(--text-muted)]">
                        本地文件改动防抖 1.5 秒后自动增量同步，已内置防回环抑制
                      </div>
                    </div>
                    <Toggle
                      label="实时文件监听"
                      checked={formWatch}
                      onChange={setFormWatch}
                    />
                  </div>

                  <div className="sm:col-span-2">
                    <div className="mb-1 flex items-center justify-between">
                      <label className="text-[12px] font-medium text-[var(--text-primary)]">
                        忽略规则（每行一条 Glob，已内置忽略 .DS_Store / 临时文件 / 冲突副本，也支持 .doraemonignore）
                      </label>
                      <Button size="xs" variant="ghost" onClick={handleAppendDevPreset}>
                        + 填入开发者预设
                      </Button>
                    </div>
                    <textarea
                      rows={3}
                      value={formIgnores}
                      onChange={(e) => setFormIgnores(e.target.value)}
                      placeholder={"*.log\nnode_modules/\n.git/"}
                      className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    />
                    <p className="mt-1 text-[10.5px] text-[var(--text-muted)]">
                      提示：代码仓库建议忽略 <code>.git/</code> 或直接使用 Git 同步，避免并发提交造成对象锁冲突。
                    </p>
                  </div>
                </div>
            </Modal>

            {/* Folders List */}
            <SectionCard
              title="已配置同步目录"
              extra={
                <Button
                  size="xs"
                  variant="primary"
                  onClick={() => {
                    if (peers.length === 0) {
                      toast("请先完成两台 Mac 的设备配对", "info");
                      setTab("peers");
                      return;
                    }
                    openNewFolderForm();
                  }}
                >
                  <FolderPlus className="h-3.5 w-3.5" />
                  添加同步目录
                </Button>
              }
            >
              {folders.length === 0 ? (
                <EmptyState
                  icon={<FolderSync className="h-5 w-5" />}
                  title={peers.length === 0 ? "第一步：先配对另一台 Mac" : "尚未添加同步文件夹"}
                  description={
                    peers.length === 0
                      ? "在两台 Mac 上都开启「同步服务」，然后通过 6 位一次性配对码绑定设备。"
                      : "点击右上角「添加同步目录」选择本机文件夹，另一台 Mac 会自动发现并一键绑定。"
                  }
                  action={
                    peers.length === 0 ? (
                      <Button size="sm" variant="primary" onClick={() => setTab("peers")}>
                        前往设备配对
                      </Button>
                    ) : (
                      <Button size="sm" variant="primary" onClick={() => openNewFolderForm()}>
                        <FolderPlus className="h-3.5 w-3.5" />
                        添加同步目录
                      </Button>
                    )
                  }
                />
              ) : (
                <div className="space-y-3">
                  {folders.map((f) => {
                    const prog = progressMap[f.id];
                    const busy = Boolean(prog) || f.lastStatus === "syncing";
                    const pct = prog
                      ? prog.totalBytes > 0
                        ? Math.min(100, Math.round((prog.doneBytes / prog.totalBytes) * 100))
                        : prog.totalFiles > 0
                          ? Math.min(100, Math.round((prog.doneFiles / prog.totalFiles) * 100))
                          : 12
                      : 0;
                    const statusBadge = busy
                      ? { label: "同步中", tone: "blue" as const }
                      : f.paused
                        ? { label: "已暂停", tone: "neutral" as const }
                        : f.lastStatus === "ok"
                          ? { label: "已一致", tone: "green" as const }
                          : f.lastStatus === "conflict"
                            ? { label: `${f.conflictCount} 冲突`, tone: "amber" as const }
                            : f.lastStatus === "guard_blocked"
                              ? { label: "触发删除保护", tone: "red" as const }
                              : f.lastStatus === "error"
                                ? { label: "异常", tone: "red" as const }
                                : f.lastStatus === "interrupted"
                                  ? { label: "上次已中断", tone: "amber" as const }
                                  : { label: "待首次同步", tone: "neutral" as const };
                    const modeMeta = MODE_OPTIONS.find((m) => m.value === f.mode) ?? MODE_OPTIONS[0];
                    const ModeIcon =
                      f.mode === "send_only"
                        ? ArrowUp
                        : f.mode === "receive_only"
                          ? ArrowDown
                          : ArrowLeftRight;

                    return (
                      <div
                        key={f.id}
                        className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/70 p-3.5 transition-colors hover:border-[var(--border-strong)]"
                      >
                        <div className="flex flex-wrap items-start justify-between gap-3">
                          <div className="min-w-0 flex-1">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className="text-[13.5px] font-semibold text-[var(--text-primary)]">
                                {f.name}
                              </span>
                              <Badge tone={statusBadge.tone}>{statusBadge.label}</Badge>
                              <Badge tone="neutral" className="gap-1">
                                <ModeIcon className="h-3 w-3" />
                                {modeMeta.short}
                              </Badge>
                              {f.watchEnabled && !f.paused && (
                                <Badge tone="neutral">实时监听</Badge>
                              )}
                            </div>

                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 text-[11.5px] text-[var(--text-secondary)]">
                              <button
                                type="button"
                                onClick={() => void revealInFileManager(f.localPath)}
                                className="max-w-full cursor-pointer truncate font-mono hover:text-[var(--accent)] hover:underline"
                                title="在访达中显示"
                              >
                                {f.localPath}
                              </button>
                              <ArrowRight className="h-3 w-3 shrink-0 opacity-50" />
                              <span className="font-medium text-[var(--text-primary)]">
                                {f.peerName}
                              </span>
                            </div>

                            <div className="mt-1 flex flex-wrap items-center gap-3 text-[11px] text-[var(--text-muted)]">
                              <span>
                                共享 ID：<code className="font-mono">{f.id}</code>
                              </span>
                              <CopyButton text={f.id} label="复制 ID" size="xs" />
                              <span>
                                {f.fileCount} 文件 · {formatBytes(f.totalBytes)}
                              </span>
                              <span>
                                上次同步：
                                {f.lastSyncAt ? formatRelativeTime(f.lastSyncAt) : "从未"}
                              </span>
                            </div>
                          </div>

                          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
                            {busy ? (
                              <Button
                                size="xs"
                                variant="danger"
                                onClick={() => void api.cancelSyncFolder(f.id)}
                              >
                                取消
                              </Button>
                            ) : (
                              <>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  disabled={previewLoadingId === f.id}
                                  onClick={() => void handlePreviewFolder(f.id)}
                                >
                                  <Eye className="h-3 w-3" />
                                  {previewLoadingId === f.id ? "扫描中…" : "预演差异"}
                                </Button>
                                <Button
                                  size="xs"
                                  variant="primary"
                                  disabled={f.paused}
                                  onClick={() => void handleRunSync(f.id)}
                                >
                                  <RefreshCw className="h-3 w-3" />
                                  立即同步
                                </Button>
                              </>
                            )}
                            <Button
                              size="xs"
                              variant="ghost"
                              title={f.paused ? "恢复同步" : "暂停同步"}
                              onClick={() =>
                                void api
                                  .setSyncFolderPaused(f.id, !f.paused)
                                  .then(() => refreshData(false))
                              }
                            >
                              {f.paused ? (
                                <Play className="h-3.5 w-3.5" />
                              ) : (
                                <Pause className="h-3.5 w-3.5" />
                              )}
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              title="编辑目录设置"
                              onClick={() => openEditFolderForm(f)}
                            >
                              <Pencil className="h-3.5 w-3.5" />
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              title="移除目录配置"
                              onClick={() => void handleDeleteFolder(f)}
                            >
                              <Trash2 className="h-3.5 w-3.5 text-rose-500" />
                            </Button>
                          </div>
                        </div>

                        {prog && (
                          <div className="mt-2.5 border-t border-[var(--border-subtle)] pt-2">
                            <div className="flex items-center justify-between text-[11px] text-[var(--text-secondary)]">
                              <span className="truncate font-mono">
                                {prog.currentFile || prog.message || "正在处理…"}
                              </span>
                              <span className="shrink-0 font-mono tabular-nums">
                                {prog.doneFiles}/{prog.totalFiles} · {pct}%
                              </span>
                            </div>
                            <div className="mt-1.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--bg-chip)]">
                              <div
                                className="h-full rounded-full bg-[var(--accent)] transition-all duration-200"
                                style={{ width: `${pct}%` }}
                              />
                            </div>
                          </div>
                        )}

                        {f.lastStatus === "guard_blocked" && f.lastError && (
                          <AlertBanner
                            tone="error"
                            className="mt-2.5"
                            action={
                              <div className="flex items-center gap-1.5">
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => void handlePreviewFolder(f.id)}
                                >
                                  查看差异
                                </Button>
                                <Button
                                  size="xs"
                                  variant="danger"
                                  onClick={() =>
                                    void handleRunSync(f.id, { allowMassDelete: true })
                                  }
                                >
                                  放行本次删除
                                </Button>
                              </div>
                            }
                          >
                            {f.lastError}
                          </AlertBanner>
                        )}

                        {f.lastStatus === "error" && f.lastError && (
                          <AlertBanner tone="error" className="mt-2.5">
                            {f.lastError}
                          </AlertBanner>
                        )}

                        {f.conflictCount > 0 && (
                          <button
                            type="button"
                            onClick={() => setTab("conflicts")}
                            className="mt-2.5 flex w-full cursor-pointer items-center justify-between rounded-full border border-amber-500/30 bg-amber-500/10 px-3.5 py-2 text-[11.5px] font-medium text-amber-800 transition-colors hover:bg-amber-500/16 dark:text-amber-200"
                          >
                            <span>存在 {f.conflictCount} 个冲突副本等待确认</span>
                            <span>前往对比解决 →</span>
                          </button>
                        )}
                      </div>
                    );
                  })}
                </div>
              )}
            </SectionCard>
          </div>
        )}

        {/* TAB 2: Peers & Pairing */}
        {tab === "peers" && (
          <div className="space-y-4">
            {/* Pairing Code Generator */}
            <SectionCard
              title="方式一：在本机生成一次性配对码（供另一台 Mac 输入）"
              extra={
                <Button
                  size="xs"
                  variant="primary"
                  disabled={!tsStatus?.serverListening}
                  onClick={() => void handleGenerateCode()}
                >
                  <KeyRound className="h-3.5 w-3.5" />
                  生成 6 位配对码
                </Button>
              }
            >
              {pairingCode ? (
                <PairingCodeCard
                  pairingCode={pairingCode}
                  onExpire={handleExpirePairingCode}
                />
              ) : (
                <p className="text-[12px] text-[var(--text-muted)]">
                  {tsStatus?.serverListening
                    ? "点击右上角生成 6 位配对码（5 分钟有效、最多 5 次尝试），配对成功后自动协商 256-bit 随机令牌并完成双向信任。"
                    : "请先在顶部开启「同步服务」并确保 Tailscale 在线后再生成配对码。"}
                </p>
              )}
            </SectionCard>

            {/* Paired Peers */}
            <SectionCard title="已配对设备">
              {peers.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Laptop className="h-5 w-5" />}
                  title="暂无已配对设备"
                  description="请从下方 Tailscale 列表中选择另一台 Mac 进行配对。"
                />
              ) : (
                <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                  <div className="flex items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                    <span>设备与地址</span>
                    <span>操作</span>
                  </div>
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {peers.map((p) => {
                      const online =
                        (p.tailscaleNodeId && onlinePeerKeys.has(p.tailscaleNodeId)) ||
                        onlinePeerKeys.has(p.address);
                      const ping = pingMap[p.id];
                      return (
                        <div
                          key={p.id}
                          className="flex flex-wrap items-center justify-between gap-3 px-3.5 py-2.5 transition-colors hover:bg-[var(--bg-hover-soft)]"
                        >
                          <div className="min-w-0">
                            <div className="flex items-center gap-2">
                              <Laptop className="h-4 w-4 text-[var(--text-secondary)]" />
                              <span className="text-[13px] font-medium text-[var(--text-primary)]">
                                {p.name}
                              </span>
                              <Badge tone={online ? "green" : "neutral"}>
                                {online ? "Tailscale 在线" : "离线/未知"}
                              </Badge>
                              {ping && (
                                <Badge tone={ping.reachable ? "blue" : "red"}>
                                  {ping.reachable
                                    ? `连通 ${ping.latencyMs ?? 0}ms`
                                    : "服务未响应"}
                                </Badge>
                              )}
                            </div>
                            <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                              {p.address}:{p.port}
                              {p.lastSeenAt ? ` · 上次通信 ${formatRelativeTime(p.lastSeenAt)}` : ""}
                            </div>
                          </div>
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() => void handlePingPeer(p.id)}
                            >
                              测试连接
                            </Button>
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() => {
                                void discoverRemoteOffers([p]).then(() => {
                                  setTab("folders");
                                  toast("已刷新对端可绑定目录", "info");
                                });
                              }}
                            >
                              发现目录
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => void handleRemovePeer(p)}
                              title="解绑设备"
                            >
                              <Unlink className="h-3.5 w-3.5 text-rose-500" />
                            </Button>
                          </div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </SectionCard>

            {/* Discovered Tailscale Devices */}
            <SectionCard title="Tailscale 网络设备（自动发现）">
              {!tsStatus?.peers.length ? (
                <EmptyState
                  compact
                  icon={<Wifi className="h-5 w-5" />}
                  title="未发现其他 Tailscale 设备"
                  description={tsStatus?.error || "当前 Tailnet 下未发现其他设备"}
                />
              ) : (
                <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                  <div className="flex items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                    <span>Tailnet 设备</span>
                    <span>操作</span>
                  </div>
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {tsStatus.peers.map((cand: TailscalePeerCandidate) => {
                      const ip = cand.ips.find((x) => x.includes(".")) ?? cand.ips[0];
                      const isSelected = pairTarget?.address === ip;
                      return (
                        <div
                          key={cand.nodeId || ip}
                          className="px-3.5 py-2.5 transition-colors hover:bg-[var(--bg-hover-soft)]"
                        >
                          <div className="flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span
                                  className={`h-2 w-2 rounded-full ${
                                    cand.online ? "bg-emerald-500" : "bg-[var(--text-muted)]/50"
                                  }`}
                                />
                                <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                                  {cand.hostName}
                                </span>
                                <Badge tone="neutral">{cand.os}</Badge>
                                {cand.online && (
                                  <Badge tone={cand.direct ? "green" : "amber"}>
                                    {cand.direct
                                      ? "直连 P2P"
                                      : `DERP 中继${cand.relay ? ` (${cand.relay})` : ""}`}
                                  </Badge>
                                )}
                                {cand.alreadyPaired && <Badge tone="blue">已配对</Badge>}
                              </div>
                              <div className="mt-0.5 font-mono text-[11px] text-[var(--text-muted)]">
                                {ip}
                                {cand.dnsName ? ` · ${cand.dnsName}` : ""}
                              </div>
                            </div>
                            <Button
                              size="xs"
                              variant={cand.alreadyPaired ? "ghost" : "secondary"}
                              onClick={() => {
                                if (isSelected) {
                                  setPairTarget(null);
                                } else {
                                  setPairTarget({
                                    name: cand.hostName,
                                    address: ip,
                                    port: syncSettings.listenPort,
                                    nodeId: cand.nodeId || null,
                                  });
                                  setPairCodeInput("");
                                }
                              }}
                            >
                              {cand.alreadyPaired ? "重新配对" : "配对"}
                            </Button>
                          </div>

                          {isSelected && pairTarget && (
                            <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-2.5">
                              <input
                                type="text"
                                maxLength={6}
                                value={pairCodeInput}
                                onChange={(e) =>
                                  setPairCodeInput(e.target.value.replace(/\D/g, "").slice(0, 6))
                                }
                                placeholder="输入对端 6 位配对码"
                                className="h-8 w-44 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 font-mono text-[13px] tracking-widest text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)]"
                              />
                              <input
                                type="number"
                                value={pairTarget.port}
                                onChange={(e) =>
                                  setPairTarget({
                                    ...pairTarget,
                                    port: Number(e.target.value) || 39421,
                                  })
                                }
                                className="h-8 w-24 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)]"
                                title="对端端口"
                              />
                              <Button
                                size="xs"
                                variant="primary"
                                disabled={pairingBusy || pairCodeInput.length !== 6}
                                onClick={() =>
                                  void submitPair(
                                    pairTarget.address,
                                    pairTarget.port,
                                    pairCodeInput,
                                    pairTarget.nodeId,
                                  )
                                }
                              >
                                {pairingBusy ? "配对中…" : "确认配对"}
                              </Button>
                              <Button
                                size="xs"
                                variant="ghost"
                                onClick={() => setPairTarget(null)}
                              >
                                取消
                              </Button>
                            </div>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}
            </SectionCard>

            {/* Manual Fallback */}
            <SectionCard title="手动输入 Tailscale IP / MagicDNS 配对">
              <div className="flex flex-wrap items-center gap-2">
                <input
                  type="text"
                  value={manualAddr}
                  onChange={(e) => setManualAddr(e.target.value)}
                  placeholder="100.x.y.z 或 macbook.tailnet.ts.net"
                  className="h-8 min-w-[220px] flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
                <input
                  type="number"
                  value={manualPort}
                  onChange={(e) => setManualPort(e.target.value)}
                  placeholder="39421"
                  className="h-8 w-24 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
                <input
                  type="text"
                  maxLength={6}
                  value={manualCode}
                  onChange={(e) => setManualCode(e.target.value.replace(/\D/g, "").slice(0, 6))}
                  placeholder="6 位配对码"
                  className="h-8 w-32 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12.5px] tracking-widest text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
                <Button
                  size="sm"
                  variant="secondary"
                  disabled={pairingBusy || !manualAddr.trim() || manualCode.length !== 6}
                  onClick={() =>
                    void submitPair(manualAddr, Number(manualPort) || 39421, manualCode, null)
                  }
                >
                  连接配对
                </Button>
              </div>
            </SectionCard>
          </div>
        )}

        {/* TAB 3: Conflicts */}
        {tab === "conflicts" && (
          <SectionCard title="同步冲突处理">
            {conflicts.length === 0 ? (
              <EmptyState
                icon={<CheckCircle2 className="h-5 w-5 text-emerald-500" />}
                title="没有待处理的同步冲突"
                description="双端同时修改同一文件时，默认会保留双份副本并在此提供文本 Diff 对比与一键裁决。"
              />
            ) : (
              <div className="space-y-3">
                {conflicts.map((c) => (
                  <div
                    key={c.id}
                    className="rounded-xl border border-amber-500/30 bg-[var(--bg-subtle)]/70 p-3.5"
                  >
                    <div className="flex flex-wrap items-start justify-between gap-3">
                      <div className="min-w-0">
                        <div className="flex flex-wrap items-center gap-2">
                          <Badge tone="amber">{c.folderName}</Badge>
                          <span className="truncate font-mono text-[12.5px] font-medium text-[var(--text-primary)]">
                            {c.relPath}
                          </span>
                        </div>
                        <div className="mt-1 space-y-0.5 text-[11px] text-[var(--text-muted)]">
                          <div>
                            主文件：{formatBytes(c.localSize)} · 修改于 {formatClock(c.localMtimeMs)}
                          </div>
                          <div className="font-mono">
                            冲突副本：{c.conflictPath} ({formatBytes(c.conflictSize)} ·{" "}
                            {formatClock(c.conflictMtimeMs)})
                          </div>
                        </div>
                      </div>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {c.isText && (
                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() => void handleOpenDiff(c)}
                          >
                            <GitCompareArrows className="h-3 w-3" />
                            {activeDiffId === c.id ? "收起对比" : "对比差异"}
                          </Button>
                        )}
                        <Button
                          size="xs"
                          variant="primary"
                          onClick={() => void handleResolveConflict(c, "keep_local")}
                        >
                          保留主文件
                        </Button>
                        <Button
                          size="xs"
                          variant="secondary"
                          onClick={() => void handleResolveConflict(c, "keep_conflict")}
                        >
                          采用冲突副本
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          onClick={() => void handleResolveConflict(c, "keep_both")}
                        >
                          保留双份
                        </Button>
                      </div>
                    </div>

                    {activeDiffId === c.id && (
                      <div className="mt-3 overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                        {loadingDiff ? (
                          <div className="p-4 text-center text-[11.5px] text-[var(--text-muted)]">
                            正在加载文本差异…
                          </div>
                        ) : diffPayload ? (
                          <ConflictDiffViewer payload={diffPayload} />
                        ) : null}
                      </div>
                    )}
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        )}

        {/* TAB 4: Safety Trash */}
        {tab === "trash" && (
          <SectionCard
            title="安全回收站（存放于应用数据目录，不污染同步文件夹）"
            extra={
              trashItems.length > 0 ? (
                <Button size="xs" variant="danger" onClick={() => void handlePurgeTrash()}>
                  <Trash2 className="h-3 w-3" />
                  清空回收站
                </Button>
              ) : null
            }
          >
            {trashItems.length === 0 ? (
              <EmptyState
                icon={<Trash2 className="h-5 w-5" />}
                title="回收站为空"
                description={`同步触发的删除与覆盖旧版都会自动备份到这里，默认保留 ${syncSettings.trashRetentionDays} 天（上限 ${syncSettings.trashMaxMb} MB）。`}
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                <div className="flex items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3.5 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                  <span>备份文件</span>
                  <span>操作</span>
                </div>
                <VirtualizedTrashList items={trashItems} onRestore={handleRestoreTrash} />
              </div>
            )}
          </SectionCard>
        )}

        {/* TAB 5: Activity Logs */}
        {tab === "logs" && (
          <SectionCard
            title="最近同步活动日志"
            extra={
              <select
                value={logFolderFilter}
                onChange={(e) => setLogFolderFilter(e.target.value)}
                className="h-7 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-7 text-[11.5px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
              >
                <option value="all">全部目录</option>
                {folders.map((f) => (
                  <option key={f.id} value={f.id}>
                    {f.name}
                  </option>
                ))}
              </select>
            }
          >
            {filteredLogs.length === 0 ? (
              <EmptyState
                compact
                icon={<FolderSync className="h-5 w-5" />}
                title="暂无同步日志"
                description="执行一次目录同步后，文件传输与变更记录将显示在这里。"
              />
            ) : (
              <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                <div className="flex items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                  <span>操作与路径</span>
                  <span>大小与时间</span>
                </div>
                <VirtualizedSyncLogs logs={filteredLogs} folderNameMap={folderNameMap} />
              </div>
            )}
          </SectionCard>
        )}

        {/* TAB 6: Guard & Global Settings */}
        {tab === "settings" && (
          <SectionCard
            title="服务与数据保护参数"
            extra={
              <Button
                size="xs"
                variant="primary"
                onClick={() => void handleSaveGlobalSyncSettings()}
              >
                保存参数
              </Button>
            }
          >
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                  本机显示名称
                </label>
                <input
                  type="text"
                  value={deviceNameDraft}
                  onChange={(e) => setDeviceNameDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                  监听端口（仅绑定 Tailscale IP）
                </label>
                <input
                  type="number"
                  min={1024}
                  max={65535}
                  value={portDraft}
                  onChange={(e) => setPortDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                  回收站保留天数
                </label>
                <input
                  type="number"
                  min={1}
                  max={365}
                  value={retentionDraft}
                  onChange={(e) => setRetentionDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                  回收站容量上限 (MB)
                </label>
                <input
                  type="number"
                  min={64}
                  max={51200}
                  value={maxMbDraft}
                  onChange={(e) => setMaxMbDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                  大删除熔断阈值（最少删除文件数）
                </label>
                <input
                  type="number"
                  min={1}
                  max={100000}
                  value={guardCountDraft}
                  onChange={(e) => setGuardCountDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[12px] font-medium text-[var(--text-primary)]">
                  大删除熔断阈值（占比 %）
                </label>
                <input
                  type="number"
                  min={5}
                  max={100}
                  value={guardRatioDraft}
                  onChange={(e) => setGuardRatioDraft(e.target.value)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
            </div>
            <p className="mt-3 text-[11px] text-[var(--text-muted)]">
              设备 ID：<code className="font-mono">{syncSettings.deviceId || "自动生成"}</code> ·
              当单次同步拟删除文件数和占比同时超过阈值时，自动暂停并要求手动放行，防止外置盘掉盘或误清空拖垮对端。
            </p>
          </SectionCard>
        )}
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
