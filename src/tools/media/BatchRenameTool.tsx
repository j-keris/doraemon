import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertCircle,
  ArrowDownAZ,
  ArrowRight,
  ArrowUpZA,
  FilePlus,
  FolderOpen,
  FolderPen,
  Loader2,
  Play,
  RotateCcw,
  Sparkles,
  Trash2,
  Undo2,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  NativeOnlyNotice,
  SectionCard,
  SegmentedControl,
  Toggle,
  ToolShell,
} from "@/components/ui";
import {
  DEFAULT_RENAME_RULE,
  computeRenamePreview,
  pathToFileEntry,
  type CaseMode,
  type RenamePreviewResult,
  type RenameRule,
  type SeqMode,
} from "@/lib/renamePreview";
import { api, isTauri, pickFiles } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { FileEntryInfo, RenamePair } from "@/types/tools";

type RowFilter = "all" | "changed" | "issues";

const REGEX_TIMEOUT_MS = 250;
const REGEX_DEBOUNCE_MS = 80;
const RENAME_VIRTUALIZE_THRESHOLD = 100;
const RENAME_OVERSCAN = 12;
const RENAME_ROW_HEIGHT_SINGLE = 42;
const RENAME_ROW_HEIGHT_MULTI = 56;

const RENAME_REGEX_WORKER_SOURCE = `
self.onmessage = function (e) {
  const { seq, pattern, flags, replace, stems } = e.data;
  try {
    const rx = new RegExp(pattern, flags);
    const out = stems.map(function (s) { return s.replace(rx, replace); });
    self.postMessage({ seq, ok: true, stems: out });
  } catch (err) {
    self.postMessage({ seq, ok: false, error: err && err.message ? err.message : String(err) });
  }
};
`;

const SAMPLE_FILES: FileEntryInfo[] = [
  "/Users/demo/Pictures/IMG_20260501_Vacation Photo.JPG",
  "/Users/demo/Pictures/IMG_20260502_Beach Sunset.JPG",
  "/Users/demo/Pictures/IMG_20260503_Mountain View.JPG",
  "/Users/demo/Pictures/draft_report_v1.pdf",
  "/Users/demo/Pictures/draft_report_v2.pdf",
  "/Users/demo/Pictures/myAwesomeComponent.tsx",
  "/Users/demo/Pictures/Screenshot 2026-05-04 at 10.30.png",
  "/Users/demo/Pictures/NOTES_Final_Copy.txt",
].map((p, i) => pathToFileEntry(p, (i + 1) * 145_000));

const CASE_OPTIONS: { value: CaseMode; label: string }[] = [
  { value: "none", label: "保持不变" },
  { value: "lower", label: "全小写 lower" },
  { value: "upper", label: "全大写 UPPER" },
  { value: "title", label: "首字母 Title" },
  { value: "kebab", label: "kebab-case" },
  { value: "snake", label: "snake_case" },
];

export default function BatchRenameTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);

  const [entries, setEntries] = useState<FileEntryInfo[]>([]);
  const [recursive, setRecursive] = useState(false);
  const [rule, setRule] = useState<RenameRule>({ ...DEFAULT_RENAME_RULE });
  const [filter, setFilter] = useState<RowFilter>("all");
  const [sortAsc, setSortAsc] = useState(true);

  const [running, setRunning] = useState(false);
  const [canUndo, setCanUndo] = useState(false);
  const [lastPairs, setLastPairs] = useState<RenamePair[] | null>(null);
  const [lastFolder, setLastFolder] = useState<{ folder: string; recursive: boolean } | null>(null);
  const [listScrollTop, setListScrollTop] = useState(0);
  const [listViewportHeight, setListViewportHeight] = useState(460);
  const tableContainerRef = useRef<HTMLDivElement>(null);
  const tableScrollRafRef = useRef<number | null>(null);

  const deferredRule = useDeferredValue(rule);

  useEffect(() => {
    if (!native) return;
    void api
      .hasUndoBatchRename()
      .then((flag) => setCanUndo(flag))
      .catch(() => setCanUndo(false));
  }, [native]);

  const updateRule = <K extends keyof RenameRule>(key: K, value: RenameRule[K]) => {
    setRule((prev) => ({ ...prev, [key]: value }));
  };

  const mergeEntries = (incoming: FileEntryInfo[]) => {
    setEntries((prev) => {
      const seen = new Set(prev.map((e) => e.path));
      const next = [...prev];
      for (const item of incoming) {
        if (!seen.has(item.path)) {
          seen.add(item.path);
          next.push(item);
        }
      }
      return next;
    });
  };

  const handleAddFolder = async () => {
    const picked = await pickFiles({ directory: true, title: "选择要批量重命名的文件夹" });
    const folder = picked?.[0];
    if (!folder) return;
    try {
      const list = await api.listFolderFiles(folder, recursive);
      if (list.length === 0) {
        toast("该文件夹下没有可处理的文件", "info");
        return;
      }
      setLastFolder(entries.length === 0 ? { folder, recursive } : null);
      mergeEntries(list);
      toast(`已加载 ${list.length} 个文件`, "success");
    } catch (err) {
      toast(`读取文件夹失败: ${String(err)}`, "error");
    }
  };

  const handleAddFiles = async () => {
    const picked = await pickFiles({ multiple: true, title: "选择要重命名的文件" });
    if (!picked || picked.length === 0) return;
    setLastFolder(null);
    mergeEntries(picked.map((p) => pathToFileEntry(p)));
  };

  const handleLoadSamples = () => {
    setEntries(SAMPLE_FILES);
    setLastFolder(null);
    toast(`已加载 ${SAMPLE_FILES.length} 个示例文件，可实时调试规则`, "info");
  };

  const handleToggleSort = () => {
    const nextAsc = !sortAsc;
    setSortAsc(nextAsc);
    setEntries((prev) =>
      [...prev].sort((a, b) =>
        nextAsc
          ? a.name.localeCompare(b.name, undefined, { numeric: true })
          : b.name.localeCompare(a.name, undefined, { numeric: true }),
      ),
    );
  };

  const regexFlags = `${rule.replaceAll ? "g" : ""}${rule.caseSensitive ? "" : "i"}`;
  const needsRegexWorker = rule.useRegex && rule.find.length > 0 && entries.length > 0;
  const regexSyntaxError = useMemo(() => {
    if (!rule.useRegex || rule.find.length === 0) return null;
    try {
      // eslint-disable-next-line no-new
      new RegExp(rule.find, regexFlags);
      return null;
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }
  }, [regexFlags, rule.find, rule.useRegex]);

  const workerReq = useMemo(
    () => ({ entries, find: rule.find, replace: rule.replace, flags: regexFlags }),
    [entries, regexFlags, rule.find, rule.replace],
  );
  const [workerResult, setWorkerResult] = useState<{
    req: typeof workerReq | null;
    stems: string[] | null;
    error: string | null;
  }>({ req: null, stems: null, error: null });
  const [regexPending, setRegexPending] = useState(false);
  const regexSeqRef = useRef(0);

  useEffect(() => {
    const seq = ++regexSeqRef.current;
    if (!needsRegexWorker || regexSyntaxError) {
      setRegexPending(false);
      return;
    }
    if (typeof Worker === "undefined" || typeof URL === "undefined" || !URL.createObjectURL) {
      setRegexPending(false);
      setWorkerResult({
        req: workerReq,
        stems: null,
        error: "当前环境不支持 Web Worker，已暂停正则预览以避免界面卡死",
      });
      return;
    }

    let worker: Worker | null = null;
    let blobUrl: string | null = null;
    let timeoutId: ReturnType<typeof setTimeout> | null = null;
    let disposed = false;

    const cleanupWorker = () => {
      if (timeoutId !== null) {
        clearTimeout(timeoutId);
        timeoutId = null;
      }
      if (worker) {
        worker.terminate();
        worker = null;
      }
      if (blobUrl) {
        URL.revokeObjectURL(blobUrl);
        blobUrl = null;
      }
    };

    setRegexPending(true);
    const debounceId = setTimeout(() => {
      if (disposed || seq !== regexSeqRef.current) return;
      try {
        blobUrl = URL.createObjectURL(
          new Blob([RENAME_REGEX_WORKER_SOURCE], { type: "application/javascript" }),
        );
        worker = new Worker(blobUrl);
        worker.onmessage = (
          ev: MessageEvent<
            | { seq: number; ok: true; stems: string[] }
            | { seq: number; ok: false; error: string }
          >,
        ) => {
          const data = ev.data;
          if (disposed || !data || data.seq !== regexSeqRef.current) return;
          cleanupWorker();
          setRegexPending(false);
          setWorkerResult(
            data.ok
              ? { req: workerReq, stems: data.stems, error: null }
              : { req: workerReq, stems: null, error: data.error },
          );
        };
        worker.onerror = (ev) => {
          if (disposed || seq !== regexSeqRef.current) return;
          cleanupWorker();
          setRegexPending(false);
          setWorkerResult({
            req: workerReq,
            stems: null,
            error: ev.message ? `正则 Worker 错误: ${ev.message}` : "正则 Worker 执行失败",
          });
        };
        timeoutId = setTimeout(() => {
          if (disposed || seq !== regexSeqRef.current) return;
          cleanupWorker();
          setRegexPending(false);
          setWorkerResult({
            req: workerReq,
            stems: null,
            error: `正则匹配超时（>${REGEX_TIMEOUT_MS}ms），可能存在灾难性回溯 (ReDoS)`,
          });
        }, REGEX_TIMEOUT_MS);
        worker.postMessage({
          seq,
          pattern: workerReq.find,
          flags: workerReq.flags,
          replace: workerReq.replace,
          stems: workerReq.entries.map((e) => e.stem),
        });
      } catch (err) {
        cleanupWorker();
        setRegexPending(false);
        setWorkerResult({
          req: workerReq,
          stems: null,
          error: `无法启动安全正则 Worker（${err instanceof Error ? err.message : String(err)}），已暂停预览以避免卡死`,
        });
      }
    }, REGEX_DEBOUNCE_MS);

    return () => {
      disposed = true;
      clearTimeout(debounceId);
      cleanupWorker();
    };
  }, [needsRegexWorker, regexSyntaxError, workerReq]);

  const isWorkerStale = needsRegexWorker && !regexSyntaxError && workerResult.req !== workerReq;
  const isDeferredStale = !needsRegexWorker && deferredRule !== rule;

  const preview = useMemo<RenamePreviewResult>(() => {
    if (!needsRegexWorker || regexSyntaxError) {
      return computeRenamePreview(entries, deferredRule);
    }
    if (workerResult.req === workerReq && workerResult.stems) {
      return computeRenamePreview(entries, rule, workerResult.stems);
    }
    if (workerResult.req === workerReq && workerResult.error) {
      return {
        rows: entries.map((entry) => ({
          entry,
          newName: entry.name,
          newPath: entry.path,
          changed: false,
          conflict: false,
          error: workerResult.error,
        })),
        regexError: workerResult.error,
        totalCount: entries.length,
        changedCount: 0,
        conflictCount: 0,
        errorCount: entries.length,
      };
    }
    return {
      rows: entries.map((entry) => ({
        entry,
        newName: entry.name,
        newPath: entry.path,
        changed: false,
        conflict: false,
        error: null,
      })),
      regexError: null,
      totalCount: entries.length,
      changedCount: 0,
      conflictCount: 0,
      errorCount: 0,
    };
  }, [deferredRule, entries, needsRegexWorker, regexSyntaxError, rule, workerReq, workerResult]);

  const visibleRows = useMemo(() => {
    if (filter === "changed") return preview.rows.filter((r) => r.changed);
    if (filter === "issues") return preview.rows.filter((r) => r.conflict || Boolean(r.error));
    return preview.rows;
  }, [preview.rows, filter]);

  const multiDir = useMemo(() => {
    const dirs = new Set(entries.map((e) => e.dir));
    return dirs.size > 1;
  }, [entries]);

  const rowHeight = multiDir ? RENAME_ROW_HEIGHT_MULTI : RENAME_ROW_HEIGHT_SINGLE;
  const isVirtualized = visibleRows.length > RENAME_VIRTUALIZE_THRESHOLD;

  useEffect(() => {
    const el = tableContainerRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientHeight > 0) {
        setListViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [visibleRows.length]);

  useEffect(() => {
    return () => {
      if (tableScrollRafRef.current !== null) cancelAnimationFrame(tableScrollRafRef.current);
    };
  }, []);

  const handleTableScroll = useCallback(() => {
    if (!isVirtualized || !tableContainerRef.current) return;
    const nextTop = tableContainerRef.current.scrollTop;
    if (tableScrollRafRef.current !== null) return;
    tableScrollRafRef.current = requestAnimationFrame(() => {
      tableScrollRafRef.current = null;
      const latest = tableContainerRef.current?.scrollTop ?? nextTop;
      setListScrollTop((prev) => (prev === latest ? prev : latest));
    });
  }, [isVirtualized]);

  const virtualSlice = useMemo(() => {
    if (!isVirtualized || visibleRows.length === 0) {
      return { start: 0, end: visibleRows.length, topSpacer: 0, bottomSpacer: 0 };
    }
    const first = Math.max(0, Math.floor(Math.max(0, listScrollTop) / rowHeight));
    const last = Math.min(
      visibleRows.length - 1,
      Math.floor(Math.max(0, listScrollTop + listViewportHeight) / rowHeight),
    );
    const start = Math.max(0, first - RENAME_OVERSCAN);
    const end = Math.min(visibleRows.length, last + RENAME_OVERSCAN + 1);
    return {
      start,
      end,
      topSpacer: start * rowHeight,
      bottomSpacer: Math.max(0, (visibleRows.length - end) * rowHeight),
    };
  }, [isVirtualized, listScrollTop, listViewportHeight, rowHeight, visibleRows.length]);

  const renderedRows = useMemo(
    () => (isVirtualized ? visibleRows.slice(virtualSlice.start, virtualSlice.end) : visibleRows),
    [isVirtualized, virtualSlice.end, virtualSlice.start, visibleRows],
  );

  const hasIssues = preview.conflictCount > 0 || preview.errorCount > 0 || Boolean(preview.regexError);
  const canExecute =
    native &&
    !running &&
    !regexPending &&
    !isWorkerStale &&
    !isDeferredStale &&
    preview.changedCount > 0 &&
    !hasIssues;

  const handleExecute = async () => {
    if (!canExecute) return;
    const pairs: RenamePair[] = preview.rows
      .filter((r) => r.changed)
      .map((r) => ({ from: r.entry.path, to: r.newPath }));

    setRunning(true);
    try {
      const res = await api.executeBatchRename(pairs);
      setCanUndo(res.canUndo);
      setLastPairs(res.errors.length === 0 ? pairs : null);

      if (res.errors.length === 0) {
        const renamedMap = new Map(pairs.map((p) => [p.from, p.to]));
        setEntries((prev) =>
          prev.map((e) => {
            const target = renamedMap.get(e.path);
            return target ? pathToFileEntry(target, e.size) : e;
          }),
        );
        toast(`重命名完成：成功 ${res.renamed} 个，跳过 ${res.skipped} 个`, "success");
      } else {
        if (lastFolder) {
          const refreshed = await api.listFolderFiles(lastFolder.folder, lastFolder.recursive);
          setEntries(refreshed);
        }
        toast(
          `成功 ${res.renamed} 个，失败 ${res.errors.length} 个（${res.errors[0]}）`,
          "error",
        );
      }
    } catch (err) {
      toast(`执行批量重命名失败: ${String(err)}`, "error");
    } finally {
      setRunning(false);
    }
  };

  const handleUndo = async () => {
    if (!native || !canUndo || running) return;
    setRunning(true);
    try {
      const res = await api.undoLastBatchRename();
      setCanUndo(res.canUndo);
      if (lastFolder) {
        try {
          const refreshed = await api.listFolderFiles(lastFolder.folder, lastFolder.recursive);
          setEntries(refreshed);
        } catch {
          // ignore refresh failure
        }
      } else if (lastPairs && res.errors.length === 0) {
        const reverseMap = new Map(lastPairs.map((p) => [p.to, p.from]));
        setEntries((prev) =>
          prev.map((e) => {
            const original = reverseMap.get(e.path);
            return original ? pathToFileEntry(original, e.size) : e;
          }),
        );
      }
      setLastPairs(null);
      if (res.errors.length === 0) {
        toast(`已撤销上次批量重命名（恢复 ${res.renamed} 个文件）`, "success");
      } else {
        toast(`撤销恢复 ${res.renamed} 个，错误 ${res.errors.length} 个`, "error");
      }
    } catch (err) {
      toast(`撤销失败: ${String(err)}`, "error");
    } finally {
      setRunning(false);
    }
  };

  return (
    <ToolShell
      title="批量文件重命名"
      description="前后缀、序号、正则替换与大小写规则，实时预览、冲突检测与一键撤销"
      fullHeight
      actions={
        <>
          {canUndo && native && (
            <Button size="sm" variant="secondary" onClick={() => void handleUndo()} disabled={running}>
              <Undo2 className="h-3.5 w-3.5" />
              撤销上次批量重命名
            </Button>
          )}
          <Button size="sm" variant="primary" onClick={() => void handleExecute()} disabled={!canExecute}>
            {running ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Play className="h-3.5 w-3.5" />
            )}
            执行重命名 {preview.changedCount > 0 ? `(${preview.changedCount})` : ""}
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        <NativeOnlyNotice message="浏览器预览模式支持加载示例文件并实时测试所有重命名与冲突检测规则；实际磁盘重命名与撤销需在桌面端使用。" />

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[320px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
          {/* Left: Rule Builder */}
          <SectionCard
            title="重命名规则"
            extra={
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setRule({ ...DEFAULT_RENAME_RULE })}
              >
                <RotateCcw className="h-3 w-3" />
                重置
              </Button>
            }
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex-1 min-h-0 overflow-y-auto"
          >
          <div className="space-y-4">
            {/* Prefix / Suffix */}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  前缀
                </label>
                <input
                  type="text"
                  value={rule.prefix}
                  onChange={(e) => updateRule("prefix", e.target.value)}
                  placeholder="例如 2026_"
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  后缀
                </label>
                <input
                  type="text"
                  value={rule.suffix}
                  onChange={(e) => updateRule("suffix", e.target.value)}
                  placeholder="例如 _final"
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
            </div>

            {/* Find / Replace */}
            <div className="space-y-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <span className="block text-[11.5px] font-medium text-[var(--text-secondary)]">
                查找与替换（仅作用于文件名主体）
              </span>
              <input
                type="text"
                value={rule.find}
                onChange={(e) => updateRule("find", e.target.value)}
                placeholder={rule.useRegex ? "正则表达式，如 ^IMG_(\\d+)_(.+)$" : "查找文本..."}
                className={`h-8 w-full rounded-lg border bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors ${
                  preview.regexError
                    ? "border-rose-500 focus:border-rose-500"
                    : "border-[var(--border-color)] focus:border-[var(--accent)]"
                }`}
              />
              <input
                type="text"
                value={rule.replace}
                onChange={(e) => updateRule("replace", e.target.value)}
                placeholder={rule.useRegex ? "替换为（支持 $1, $2 捕获组）" : "替换为..."}
                className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)]"
              />
              <div className="flex flex-wrap gap-x-3 gap-y-1.5 pt-0.5 text-[11.5px] text-[var(--text-secondary)]">
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={rule.useRegex}
                    onChange={(e) => updateRule("useRegex", e.target.checked)}
                    className="rounded accent-[var(--accent)]"
                  />
                  正则
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={rule.caseSensitive}
                    onChange={(e) => updateRule("caseSensitive", e.target.checked)}
                    className="rounded accent-[var(--accent)]"
                  />
                  区分大小写
                </label>
                <label className="flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={rule.replaceAll}
                    onChange={(e) => updateRule("replaceAll", e.target.checked)}
                    className="rounded accent-[var(--accent)]"
                  />
                  全部替换
                </label>
              </div>
              {preview.regexError && (
                <p className="flex items-start gap-1 text-[11px] text-rose-500">
                  <AlertCircle className="mt-0.5 h-3 w-3 shrink-0" />
                  <span>{preview.regexError}</span>
                </p>
              )}
            </div>

            {/* Sequential numbering */}
            <div className="space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
              <div className="flex items-center justify-between text-[12px] font-medium text-[var(--text-primary)]">
                <span>自动序号编号</span>
                <Toggle
                  size="sm"
                  label="自动序号编号"
                  checked={rule.seqEnabled}
                  onChange={(v) => updateRule("seqEnabled", v)}
                />
              </div>

              {rule.seqEnabled && (
                <div className="space-y-2.5 pt-1">
                  <SegmentedControl<SeqMode>
                    ariaLabel="序号位置"
                    size="xs"
                    fullWidth
                    value={rule.seqMode}
                    onChange={(mode) => updateRule("seqMode", mode)}
                    options={[
                      { value: "prefix", label: "作为前缀" },
                      { value: "suffix", label: "作为后缀" },
                      { value: "replace", label: "替换主体" },
                    ]}
                  />
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <span className="mb-1 block text-[10.5px] text-[var(--text-muted)]">起始值</span>
                      <input
                        type="number"
                        value={rule.seqStart}
                        onChange={(e) => updateRule("seqStart", Number(e.target.value))}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <span className="mb-1 block text-[10.5px] text-[var(--text-muted)]">步长</span>
                      <input
                        type="number"
                        value={rule.seqStep}
                        onChange={(e) => updateRule("seqStep", Number(e.target.value))}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <span className="mb-1 block text-[10.5px] text-[var(--text-muted)]">补零位数</span>
                      <input
                        type="number"
                        min={0}
                        max={12}
                        value={rule.seqPad}
                        onChange={(e) => updateRule("seqPad", Number(e.target.value))}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <span className="mb-1 block text-[10.5px] text-[var(--text-muted)]">分隔符</span>
                      <input
                        type="text"
                        value={rule.seqSeparator}
                        disabled={rule.seqMode === "replace"}
                        onChange={(e) => updateRule("seqSeparator", e.target.value)}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] disabled:opacity-40"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>

            {/* Case & Extension */}
            <div className="grid grid-cols-2 gap-2">
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  大小写转换
                </label>
                <select
                  value={rule.caseMode}
                  onChange={(e) => updateRule("caseMode", e.target.value as CaseMode)}
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-7 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                >
                  {CASE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className="mb-1 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                  覆盖扩展名（不含点）
                </label>
                <input
                  type="text"
                  value={rule.extOverride}
                  onChange={(e) => updateRule("extOverride", e.target.value)}
                  placeholder="留空则保持"
                  className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>
            </div>
          </div>
        </SectionCard>

        {/* Right: File Import & Real-Time Diff Table */}
        <SectionCard
          title="实时预览对照"
          className="flex h-full min-h-0 flex-col"
          bodyClassName="flex flex-1 min-h-0 flex-col"
          extra={
            <div className="flex flex-wrap items-center gap-1.5">
              {native && (
                <>
                  <label className="mr-1 flex cursor-pointer items-center gap-1 text-[11px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={recursive}
                      onChange={(e) => setRecursive(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    含子目录
                  </label>
                  <Button size="xs" variant="secondary" onClick={() => void handleAddFolder()}>
                    <FolderOpen className="h-3.5 w-3.5" />
                    添加文件夹
                  </Button>
                  <Button size="xs" variant="secondary" onClick={() => void handleAddFiles()}>
                    <FilePlus className="h-3.5 w-3.5" />
                    添加文件
                  </Button>
                </>
              )}
              {!native && (
                <Button size="xs" variant="secondary" onClick={handleLoadSamples}>
                  <Sparkles className="h-3.5 w-3.5" />
                  加载示例文件
                </Button>
              )}
              {entries.length > 0 && (
                <>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={handleToggleSort}
                    title={sortAsc ? "切换为倒序" : "切换为正序"}
                  >
                    {sortAsc ? (
                      <ArrowDownAZ className="h-3.5 w-3.5" />
                    ) : (
                      <ArrowUpZA className="h-3.5 w-3.5" />
                    )}
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    onClick={() => {
                      setEntries([]);
                      setLastFolder(null);
                    }}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    清空
                  </Button>
                </>
              )}
            </div>
          }
        >
          {/* Stats & Filter bar */}
          <div className="mb-3 flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3 py-2 text-[12px]">
            <div className="flex flex-wrap items-center gap-2">
              <Badge tone="neutral">共 {preview.totalCount} 个</Badge>
              <Badge tone={preview.changedCount > 0 ? "blue" : "neutral"}>
                变更 {preview.changedCount} 个
              </Badge>
              <Badge tone={preview.conflictCount > 0 ? "red" : "neutral"}>
                冲突 {preview.conflictCount} 个
              </Badge>
              {preview.errorCount > preview.conflictCount && (
                <Badge tone="red">
                  错误 {preview.errorCount - preview.conflictCount} 个
                </Badge>
              )}
            </div>
            <SegmentedControl<RowFilter>
              ariaLabel="预览筛选"
              size="xs"
              value={filter}
              onChange={setFilter}
              options={[
                { value: "all", label: "全部" },
                { value: "changed", label: "仅变更" },
                { value: "issues", label: "仅异常", warn: hasIssues },
              ]}
            />
          </div>

          {entries.length === 0 ? (
            <EmptyState
              className="flex-1"
              icon={<FolderPen className="h-5 w-5" />}
              title="还没有待重命名的文件"
              description={
                native
                  ? "点击上方“添加文件夹”或“添加文件”导入本地文件，也可先加载示例文件测试规则"
                  : "点击下方按钮加载示例文件，立即体验正则捕获组、序号补零、大小写与冲突检测"
              }
              action={
                <div className="flex items-center gap-2">
                  {native && (
                    <Button size="sm" variant="primary" onClick={() => void handleAddFolder()}>
                      <FolderOpen className="h-3.5 w-3.5" />
                      添加文件夹
                    </Button>
                  )}
                  <Button
                    size="sm"
                    variant={native ? "secondary" : "primary"}
                    onClick={handleLoadSamples}
                  >
                    <Sparkles className="h-3.5 w-3.5" />
                    加载示例文件
                  </Button>
                </div>
              }
            />
          ) : visibleRows.length === 0 ? (
            <EmptyState
              compact
              className="flex-1"
              icon={<FolderPen className="h-5 w-5" />}
              title="当前筛选条件下没有匹配项"
              description="尝试切换上方筛选条件或调整左侧重命名规则"
            />
          ) : (
            <div
              ref={tableContainerRef}
              onScroll={handleTableScroll}
              className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]"
            >
              {/* Sticky fixed-grid header */}
              <div className="sticky top-0 z-10 grid grid-cols-[44px_minmax(0,1fr)_28px_minmax(0,1fr)_40px] items-center border-b border-[var(--border-color)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--text-muted)]">
                <div className="px-3 py-2">#</div>
                <div className="px-3 py-2">原文件名</div>
                <div className="py-2" />
                <div className="px-3 py-2">新文件名</div>
                <div className="px-2 py-2" />
              </div>

              <div className="divide-y divide-[var(--border-subtle)] text-[12px]">
                {virtualSlice.topSpacer > 0 && (
                  <div aria-hidden="true" style={{ height: virtualSlice.topSpacer }} />
                )}
                {renderedRows.map((row, localIdx) => {
                  const idx = virtualSlice.start + localIdx;
                  const isBad = row.conflict || Boolean(row.error);
                  return (
                    <div
                      key={row.entry.path}
                      style={{ height: rowHeight }}
                      className={`grid grid-cols-[44px_minmax(0,1fr)_28px_minmax(0,1fr)_40px] items-center transition-colors ${
                        isBad
                          ? "bg-rose-500/8 hover:bg-rose-500/12"
                          : row.changed
                            ? "bg-[var(--accent-soft)]/45 hover:bg-[var(--accent-soft)]/65"
                            : "hover:bg-[var(--bg-hover-soft)]"
                      }`}
                    >
                      <div className="truncate px-3 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                        {idx + 1}
                      </div>
                      <div className="min-w-0 px-3">
                        <p className="truncate font-mono text-[11.5px] text-[var(--text-secondary)]">
                          {row.entry.name}
                        </p>
                        {multiDir && (
                          <p className="truncate font-mono text-[10px] text-[var(--text-muted)]">
                            {row.entry.dir}
                          </p>
                        )}
                      </div>
                      <div className="text-center text-[var(--text-muted)]">
                        <ArrowRight className="inline h-3.5 w-3.5 opacity-60" />
                      </div>
                      <div className="min-w-0 px-3">
                        <p
                          className={`truncate font-mono text-[11.5px] ${
                            isBad
                              ? "font-semibold text-rose-600 dark:text-rose-400"
                              : row.changed
                                ? "font-semibold text-[var(--accent-text)]"
                                : "text-[var(--text-muted)]"
                          }`}
                          title={row.newName}
                        >
                          {row.newName || "(空)"}
                        </p>
                        {row.error && (
                          <p className="mt-0.5 flex items-center gap-1 truncate text-[10.5px] text-rose-600 dark:text-rose-400">
                            <AlertCircle className="h-3 w-3 shrink-0" />
                            <span className="truncate">{row.error}</span>
                          </p>
                        )}
                      </div>
                      <div className="px-2 text-right">
                        <button
                          type="button"
                          title="移除"
                          aria-label="移除文件"
                          onClick={() =>
                            setEntries((prev) => prev.filter((e) => e.path !== row.entry.path))
                          }
                          className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-500"
                        >
                          <X className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
                {virtualSlice.bottomSpacer > 0 && (
                  <div aria-hidden="true" style={{ height: virtualSlice.bottomSpacer }} />
                )}
              </div>
            </div>
          )}
        </SectionCard>
      </div>
      </div>
    </ToolShell>
  );
}
