import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  createTwoFilesPatch,
  diffChars,
  diffLines,
  diffWords,
  type Change,
} from "diff";
import { ArrowLeftRight, Check, Copy, Sparkles, Trash2 } from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  SectionCard,
  SegmentedControl,
  ToolShell,
} from "@/components/ui";
import { copyText } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

type DiffGranularity = "lines" | "words" | "chars";
type DiffViewMode = "split" | "unified";

interface SplitRow {
  leftNum?: number;
  leftText?: string;
  leftKind: "same" | "removed" | "empty";
  rightNum?: number;
  rightText?: string;
  rightKind: "same" | "added" | "empty";
}

interface UnifiedRow {
  leftNum?: number;
  rightNum?: number;
  text: string;
  kind: "same" | "removed" | "added";
}

const DIFF_DEBOUNCE_MS = 180;
const CHARS_AUTO_LIMIT = 80 * 1024;
const DIFF_ROW_HEIGHT = 24;
const VIRTUAL_OVERSCAN = 16;

const SAMPLE_LEFT = `name = "doraemon"
version = "0.1.0"
edition = "2021"

[features]
clipboard = true
screenshot = true
legacy_mode = true

[server]
host = "localhost"
port = 1420`;

const SAMPLE_RIGHT = `name = "doraemon"
version = "0.2.0"
edition = "2021"

[features]
clipboard = true
screenshot = true
ocr_vision = true

[server]
host = "127.0.0.1"
port = 1420
timeout_ms = 5000`;

function countLines(text: string): number {
  let count = 1;
  for (let i = 0; i < text.length; i += 1) {
    if (text.charCodeAt(i) === 10) count += 1;
  }
  return count;
}

function countChunkLines(chunkValue: string): number {
  if (!chunkValue) return 0;
  let count = 0;
  for (let i = 0; i < chunkValue.length; i += 1) {
    if (chunkValue.charCodeAt(i) === 10) count += 1;
  }
  return chunkValue.charCodeAt(chunkValue.length - 1) === 10 ? count : count + 1;
}

function splitChunkLines(chunkValue: string): string[] {
  const lines = chunkValue.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeLineChangesSync(
  left: string,
  right: string,
  ignoreWhitespace: boolean,
  ignoreCase: boolean,
): Change[] {
  if (!ignoreCase) {
    return diffLines(left, right, { ignoreWhitespace });
  }
  const rawChanges = diffLines(left.toLowerCase(), right.toLowerCase(), { ignoreWhitespace });
  const origLeft = left.split("\n");
  const origRight = right.split("\n");
  let li = 0;
  let ri = 0;

  return rawChanges.map((ch) => {
    const count = countChunkLines(ch.value) || (ch.value === "" ? 0 : 1);
    const endsNewline = ch.value.endsWith("\n");
    if (ch.removed) {
      const slice = origLeft.slice(li, li + count);
      li += count;
      return { ...ch, value: slice.join("\n") + (endsNewline ? "\n" : "") };
    }
    if (ch.added) {
      const slice = origRight.slice(ri, ri + count);
      ri += count;
      return { ...ch, value: slice.join("\n") + (endsNewline ? "\n" : "") };
    }
    const slice = origRight.slice(ri, ri + count);
    li += count;
    ri += count;
    return { ...ch, value: slice.join("\n") + (endsNewline ? "\n" : "") };
  });
}

function computeDiffSync(
  left: string,
  right: string,
  mode: DiffGranularity,
  ignoreWhitespace: boolean,
  ignoreCase: boolean,
): Change[] {
  if (mode === "lines") {
    return computeLineChangesSync(left, right, ignoreWhitespace, ignoreCase);
  }
  const lNorm = ignoreWhitespace ? left.replace(/[ \t]+/g, " ") : left;
  const rNorm = ignoreWhitespace ? right.replace(/[ \t]+/g, " ") : right;
  if (mode === "words") {
    return diffWords(lNorm, rNorm, { ignoreCase });
  }
  return diffChars(lNorm, rNorm, { ignoreCase });
}

const DIFF_WORKER_SOURCE = `
function tokenizeLines(str) {
  if (!str) return [];
  const tokens = [];
  let start = 0;
  for (let i = 0; i < str.length; i += 1) {
    if (str.charCodeAt(i) === 10) {
      tokens.push(str.slice(start, i + 1));
      start = i + 1;
    }
  }
  if (start < str.length) {
    tokens.push(str.slice(start));
  }
  return tokens;
}

function tokenizeWords(str) {
  if (!str) return [];
  const re = /[A-Za-z0-9_\\u4e00-\\u9fff]+|\\s+|[^A-Za-z0-9_\\u4e00-\\u9fff\\s]/g;
  const out = [];
  let m;
  while ((m = re.exec(str)) !== null) {
    out.push(m[0]);
  }
  return out;
}

function tokenizeChars(str) {
  if (!str) return [];
  const out = new Array(str.length);
  for (let i = 0; i < str.length; i += 1) {
    out[i] = str[i];
  }
  return out;
}

function myersDiff(aNorm, bNorm, aOrig, bOrig) {
  let prefix = 0;
  const minLen = Math.min(aNorm.length, bNorm.length);
  while (prefix < minLen && aNorm[prefix] === bNorm[prefix]) {
    prefix += 1;
  }

  let aEnd = aNorm.length;
  let bEnd = bNorm.length;
  while (aEnd > prefix && bEnd > prefix && aNorm[aEnd - 1] === bNorm[bEnd - 1]) {
    aEnd -= 1;
    bEnd -= 1;
  }

  const changes = [];
  function pushChange(kind, text) {
    if (!text) return;
    const prev = changes.length > 0 ? changes[changes.length - 1] : null;
    if (prev && prev.kind === kind) {
      prev.parts.push(text);
    } else {
      changes.push({ kind, parts: [text] });
    }
  }

  for (let i = 0; i < prefix; i += 1) {
    pushChange(0, bOrig[i]);
  }

  const n = aEnd - prefix;
  const m = bEnd - prefix;

  if (n === 0 && m > 0) {
    for (let j = prefix; j < bEnd; j += 1) pushChange(1, bOrig[j]);
  } else if (m === 0 && n > 0) {
    for (let i = prefix; i < aEnd; i += 1) pushChange(-1, aOrig[i]);
  } else if (n > 0 && m > 0) {
    const maxD = Math.min(n + m, 2500);
    const offset = maxD;
    const v = new Int32Array(2 * maxD + 1);
    const trace = [];
    let foundD = -1;

    for (let d = 0; d <= maxD; d += 1) {
      const snap = new Int32Array(2 * d + 1);
      for (let k = -d; k <= d; k += 2) {
        let x;
        if (k === -d || (k !== d && v[offset + k - 1] < v[offset + k + 1])) {
          x = v[offset + k + 1];
        } else {
          x = v[offset + k - 1] + 1;
        }
        let y = x - k;
        while (x < n && y < m && aNorm[prefix + x] === bNorm[prefix + y]) {
          x += 1;
          y += 1;
        }
        v[offset + k] = x;
        snap[k + d] = x;
        if (x >= n && y >= m) {
          foundD = d;
          break;
        }
      }
      trace.push(snap);
      if (foundD !== -1) break;
    }

    if (foundD === -1) {
      // Fallback for huge high-divergence middle regions to avoid OOM/hang
      for (let i = prefix; i < aEnd; i += 1) pushChange(-1, aOrig[i]);
      for (let j = prefix; j < bEnd; j += 1) pushChange(1, bOrig[j]);
    } else {
      const ops = [];
      let x = n;
      let y = m;
      for (let d = foundD; d > 0; d -= 1) {
        const prevSnap = trace[d - 1];
        const prevD = d - 1;
        const k = x - y;
        let prevK;
        if (k === -d || (k !== d && prevSnap[k - 1 + prevD] < prevSnap[k + 1 + prevD])) {
          prevK = k + 1;
        } else {
          prevK = k - 1;
        }
        const prevX = prevSnap[prevK + prevD];
        const prevY = prevX - prevK;
        while (x > prevX && y > prevY) {
          x -= 1;
          y -= 1;
          ops.push([0, bOrig[prefix + y]]);
        }
        if (x === prevX) {
          y -= 1;
          ops.push([1, bOrig[prefix + y]]);
        } else {
          x -= 1;
          ops.push([-1, aOrig[prefix + x]]);
        }
      }
      while (x > 0 && y > 0) {
        x -= 1;
        y -= 1;
        ops.push([0, bOrig[prefix + y]]);
      }
      for (let idx = ops.length - 1; idx >= 0; idx -= 1) {
        pushChange(ops[idx][0], ops[idx][1]);
      }
    }
  }

  for (let j = bEnd; j < bOrig.length; j += 1) {
    pushChange(0, bOrig[j]);
  }

  return changes.map(function (c) {
    return {
      value: c.parts.join(""),
      added: c.kind === 1 ? true : undefined,
      removed: c.kind === -1 ? true : undefined,
    };
  });
}

self.onmessage = function (ev) {
  const { seq, left, right, mode, ignoreWhitespace, ignoreCase } = ev.data;
  try {
    let aOrig;
    let bOrig;
    let aNorm;
    let bNorm;

    if (mode === "lines") {
      aOrig = tokenizeLines(left);
      bOrig = tokenizeLines(right);
      aNorm = aOrig.map(function (line) {
        let s = line;
        if (ignoreWhitespace) s = s.trim();
        if (ignoreCase) s = s.toLowerCase();
        return s;
      });
      bNorm = bOrig.map(function (line) {
        let s = line;
        if (ignoreWhitespace) s = s.trim();
        if (ignoreCase) s = s.toLowerCase();
        return s;
      });
    } else {
      const lStr = ignoreWhitespace ? left.replace(/[ \\t]+/g, " ") : left;
      const rStr = ignoreWhitespace ? right.replace(/[ \\t]+/g, " ") : right;
      aOrig = mode === "words" ? tokenizeWords(lStr) : tokenizeChars(lStr);
      bOrig = mode === "words" ? tokenizeWords(rStr) : tokenizeChars(rStr);
      if (ignoreCase) {
        aNorm = aOrig.map(function (t) { return t.toLowerCase(); });
        bNorm = bOrig.map(function (t) { return t.toLowerCase(); });
      } else {
        aNorm = aOrig;
        bNorm = bOrig;
      }
    }

    const changes = myersDiff(aNorm, bNorm, aOrig, bOrig);
    self.postMessage({ seq, ok: true, changes });
  } catch (err) {
    self.postMessage({
      seq,
      ok: false,
      error: err && err.message ? err.message : String(err),
    });
  }
};
`;

function buildSplitRows(changes: Change[]): SplitRow[] {
  const split: SplitRow[] = [];
  let leftNum = 1;
  let rightNum = 1;

  for (let i = 0; i < changes.length; i += 1) {
    const cur = changes[i];
    if (cur.removed && i + 1 < changes.length && changes[i + 1].added) {
      const remLines = splitChunkLines(cur.value);
      const addLines = splitChunkLines(changes[i + 1].value);
      const maxLen = Math.max(remLines.length, addLines.length);

      for (let k = 0; k < maxLen; k += 1) {
        const hasL = k < remLines.length;
        const hasR = k < addLines.length;
        split.push({
          leftNum: hasL ? leftNum + k : undefined,
          leftText: hasL ? remLines[k] : undefined,
          leftKind: hasL ? "removed" : "empty",
          rightNum: hasR ? rightNum + k : undefined,
          rightText: hasR ? addLines[k] : undefined,
          rightKind: hasR ? "added" : "empty",
        });
      }

      leftNum += remLines.length;
      rightNum += addLines.length;
      i += 1;
      continue;
    }

    const lines = splitChunkLines(cur.value);
    if (cur.removed) {
      for (const l of lines) {
        split.push({
          leftNum,
          leftText: l,
          leftKind: "removed",
          rightKind: "empty",
        });
        leftNum += 1;
      }
    } else if (cur.added) {
      for (const l of lines) {
        split.push({
          leftKind: "empty",
          rightNum,
          rightText: l,
          rightKind: "added",
        });
        rightNum += 1;
      }
    } else {
      for (const l of lines) {
        split.push({
          leftNum,
          leftText: l,
          leftKind: "same",
          rightNum,
          rightText: l,
          rightKind: "same",
        });
        leftNum += 1;
        rightNum += 1;
      }
    }
  }

  return split;
}

function buildUnifiedRows(changes: Change[]): UnifiedRow[] {
  const unified: UnifiedRow[] = [];
  let leftNum = 1;
  let rightNum = 1;

  for (let i = 0; i < changes.length; i += 1) {
    const cur = changes[i];
    const lines = splitChunkLines(cur.value);
    if (cur.removed) {
      for (const l of lines) {
        unified.push({ leftNum, text: l, kind: "removed" });
        leftNum += 1;
      }
    } else if (cur.added) {
      for (const l of lines) {
        unified.push({ rightNum, text: l, kind: "added" });
        rightNum += 1;
      }
    } else {
      for (const l of lines) {
        unified.push({ leftNum, rightNum, text: l, kind: "same" });
        leftNum += 1;
        rightNum += 1;
      }
    }
  }

  return unified;
}

function useVirtualWindow(totalCount: number, rowHeight: number) {
  const containerRef = useRef<HTMLDivElement>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(480);

  useEffect(() => {
    const el = containerRef.current;
    if (!el) return;
    setViewportHeight(el.clientHeight || 480);
    if (typeof ResizeObserver === "undefined") return;
    const ro = new ResizeObserver((entries) => {
      const nextH = entries[0]?.contentRect.height;
      if (nextH && nextH > 0) setViewportHeight(nextH);
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  const handleScroll = useCallback((e: React.UIEvent<HTMLDivElement>) => {
    setScrollTop(e.currentTarget.scrollTop);
  }, []);

  const totalHeight = totalCount * rowHeight;
  const startIdx = Math.max(0, Math.floor(scrollTop / rowHeight) - VIRTUAL_OVERSCAN);
  const visibleCount = Math.ceil(viewportHeight / rowHeight) + VIRTUAL_OVERSCAN * 2;
  const endIdx = Math.min(totalCount, startIdx + visibleCount);

  return { containerRef, handleScroll, totalHeight, startIdx, endIdx };
}

const VirtualSplitDiffView = React.memo(function VirtualSplitDiffView({
  rows,
}: {
  rows: SplitRow[];
}) {
  const { containerRef, handleScroll, totalHeight, startIdx, endIdx } = useVirtualWindow(
    rows.length,
    DIFF_ROW_HEIGHT,
  );
  const visibleRows = rows.slice(startIdx, endIdx);

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] font-mono text-[12px]"
    >
      <div style={{ height: `${totalHeight}px`, position: "relative" }}>
        <div
          style={{
            transform: `translateY(${startIdx * DIFF_ROW_HEIGHT}px)`,
            willChange: "transform",
          }}
        >
          {visibleRows.map((row, offset) => {
            const idx = startIdx + offset;
            return (
              <div
                key={idx}
                style={{ height: `${DIFF_ROW_HEIGHT}px`, lineHeight: `${DIFF_ROW_HEIGHT}px` }}
                className="grid grid-cols-[36px_minmax(0,1fr)_36px_minmax(0,1fr)] border-b border-[var(--border-subtle)] last:border-b-0"
              >
                <div className="select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-1.5 text-right text-[11px] text-[var(--text-muted)]">
                  {row.leftNum ?? ""}
                </div>
                <div
                  title={row.leftText}
                  className={`overflow-hidden border-r border-[var(--border-color)] px-2.5 whitespace-pre text-ellipsis ${
                    row.leftKind === "removed"
                      ? "bg-rose-500/15 text-rose-800 dark:text-rose-200"
                      : row.leftKind === "empty"
                        ? "bg-[var(--bg-subtle)]/40"
                        : "text-[var(--text-primary)]"
                  }`}
                >
                  {row.leftKind === "removed" && (
                    <span className="mr-1.5 select-none text-rose-500">-</span>
                  )}
                  {row.leftText ?? ""}
                </div>
                <div className="select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-1.5 text-right text-[11px] text-[var(--text-muted)]">
                  {row.rightNum ?? ""}
                </div>
                <div
                  title={row.rightText}
                  className={`overflow-hidden px-2.5 whitespace-pre text-ellipsis ${
                    row.rightKind === "added"
                      ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
                      : row.rightKind === "empty"
                        ? "bg-[var(--bg-subtle)]/40"
                        : "text-[var(--text-primary)]"
                  }`}
                >
                  {row.rightKind === "added" && (
                    <span className="mr-1.5 select-none text-emerald-500">+</span>
                  )}
                  {row.rightText ?? ""}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});

const VirtualUnifiedDiffView = React.memo(function VirtualUnifiedDiffView({
  rows,
}: {
  rows: UnifiedRow[];
}) {
  const { containerRef, handleScroll, totalHeight, startIdx, endIdx } = useVirtualWindow(
    rows.length,
    DIFF_ROW_HEIGHT,
  );
  const visibleRows = rows.slice(startIdx, endIdx);

  return (
    <div
      ref={containerRef}
      onScroll={handleScroll}
      className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] font-mono text-[12px]"
    >
      <div style={{ height: `${totalHeight}px`, position: "relative" }} className="min-w-full">
        <div
          style={{
            transform: `translateY(${startIdx * DIFF_ROW_HEIGHT}px)`,
            willChange: "transform",
          }}
        >
          {visibleRows.map((row, offset) => {
            const idx = startIdx + offset;
            return (
              <div
                key={idx}
                style={{ height: `${DIFF_ROW_HEIGHT}px`, lineHeight: `${DIFF_ROW_HEIGHT}px` }}
                className={`grid grid-cols-[36px_36px_24px_minmax(0,1fr)] border-b border-[var(--border-subtle)] last:border-b-0 ${
                  row.kind === "added"
                    ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
                    : row.kind === "removed"
                      ? "bg-rose-500/15 text-rose-800 dark:text-rose-200"
                      : "text-[var(--text-primary)]"
                }`}
              >
                <div className="select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-1.5 text-right text-[11px] text-[var(--text-muted)]">
                  {row.leftNum ?? ""}
                </div>
                <div className="select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-1.5 text-right text-[11px] text-[var(--text-muted)]">
                  {row.rightNum ?? ""}
                </div>
                <div className="select-none px-1.5 text-center font-bold">
                  {row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " "}
                </div>
                <div title={row.text} className="overflow-hidden px-2 whitespace-pre text-ellipsis">
                  {row.text}
                </div>
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
});

export default function TextDiffTool() {
  const [left, setLeft] = useState(SAMPLE_LEFT);
  const [right, setRight] = useState(SAMPLE_RIGHT);
  const [mode, setMode] = useState<DiffGranularity>("lines");
  const [view, setView] = useState<DiffViewMode>("split");
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(false);

  const [changes, setChanges] = useState<Change[]>(() =>
    computeDiffSync(SAMPLE_LEFT, SAMPLE_RIGHT, "lines", false, false),
  );
  const [isDiffing, setIsDiffing] = useState(false);
  const [manualCharsNonce, setManualCharsNonce] = useState(0);
  const [patchCopied, setPatchCopied] = useState(false);

  const workerRef = useRef<Worker | null>(null);
  const blobUrlRef = useRef<string | null>(null);
  const workerBusyRef = useRef(false);
  const seqRef = useRef(0);
  const isFirstRunRef = useRef(true);
  const patchTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const toast = useAppStore((s) => s.toast);

  useEffect(() => {
    const item = consumeHandoff("text-diff");
    if (item?.text) {
      setLeft(item.text);
      toast("已将文本填入原始文本区", "info");
    }
  }, [handoff, consumeHandoff, toast]);

  const disposeWorker = useCallback(() => {
    if (workerRef.current) {
      workerRef.current.terminate();
      workerRef.current = null;
    }
    if (blobUrlRef.current) {
      URL.revokeObjectURL(blobUrlRef.current);
      blobUrlRef.current = null;
    }
    workerBusyRef.current = false;
  }, []);

  useEffect(() => {
    return () => {
      disposeWorker();
      if (patchTimerRef.current !== null) clearTimeout(patchTimerRef.current);
    };
  }, [disposeWorker]);

  const charsExceedsAutoLimit = mode === "chars" && left.length + right.length > CHARS_AUTO_LIMIT;
  const lastManualNonceRef = useRef(0);

  useEffect(() => {
    // Skip redundant initial run since state was initialized synchronously for the sample.
    if (isFirstRunRef.current) {
      isFirstRunRef.current = false;
      return;
    }

    const forcedManual = manualCharsNonce !== lastManualNonceRef.current;
    lastManualNonceRef.current = manualCharsNonce;

    if (charsExceedsAutoLimit && !forcedManual) {
      setIsDiffing(false);
      return;
    }

    const seq = ++seqRef.current;
    const debounceMs = forcedManual ? 0 : DIFF_DEBOUNCE_MS;

    const timer = setTimeout(() => {
      if (seq !== seqRef.current) return;

      const canUseWorker =
        typeof Worker !== "undefined" &&
        typeof URL !== "undefined" &&
        typeof URL.createObjectURL === "function";

      if (!canUseWorker) {
        setChanges(computeDiffSync(left, right, mode, ignoreWhitespace, ignoreCase));
        setIsDiffing(false);
        return;
      }

      try {
        // If worker is still busy on a stale large diff, cancel & recreate cleanly.
        if (workerBusyRef.current && workerRef.current) {
          disposeWorker();
        }
        if (!workerRef.current) {
          const blob = new Blob([DIFF_WORKER_SOURCE], { type: "application/javascript" });
          const url = URL.createObjectURL(blob);
          blobUrlRef.current = url;
          workerRef.current = new Worker(url);
        }

        const worker = workerRef.current;
        workerBusyRef.current = true;
        setIsDiffing(true);

        worker.onmessage = (
          ev: MessageEvent<
            { seq: number; ok: true; changes: Change[] } | { seq: number; ok: false; error: string }
          >,
        ) => {
          const data = ev.data;
          workerBusyRef.current = false;
          if (!data || data.seq !== seqRef.current) return;
          setIsDiffing(false);
          if (data.ok) {
            setChanges(data.changes);
          } else {
            setChanges(computeDiffSync(left, right, mode, ignoreWhitespace, ignoreCase));
          }
        };

        worker.onerror = () => {
          disposeWorker();
          if (seq !== seqRef.current) return;
          setIsDiffing(false);
          setChanges(computeDiffSync(left, right, mode, ignoreWhitespace, ignoreCase));
        };

        worker.postMessage({
          seq,
          left,
          right,
          mode,
          ignoreWhitespace,
          ignoreCase,
        });
      } catch {
        disposeWorker();
        setIsDiffing(false);
        setChanges(computeDiffSync(left, right, mode, ignoreWhitespace, ignoreCase));
      }
    }, debounceMs);

    return () => {
      clearTimeout(timer);
    };
  }, [left, right, mode, ignoreWhitespace, ignoreCase, charsExceedsAutoLimit, manualCharsNonce, disposeWorker]);

  const splitRows = useMemo(
    () => (mode === "lines" && view === "split" ? buildSplitRows(changes) : []),
    [changes, mode, view],
  );

  const unifiedRows = useMemo(
    () => (mode === "lines" && view === "unified" ? buildUnifiedRows(changes) : []),
    [changes, mode, view],
  );

  const leftLineCount = useMemo(() => countLines(left), [left]);
  const rightLineCount = useMemo(() => countLines(right), [right]);

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const ch of changes) {
      if (mode === "lines") {
        const n = countChunkLines(ch.value);
        if (ch.added) added += n;
        else if (ch.removed) removed += n;
      } else {
        const n =
          mode === "words" ? ch.value.trim().split(/\s+/).filter(Boolean).length : ch.value.length;
        if (ch.added) added += n;
        else if (ch.removed) removed += n;
      }
    }
    return { added, removed };
  }, [changes, mode]);

  const handleCopyPatch = useCallback(async () => {
    try {
      const patch = createTwoFilesPatch("original.txt", "target.txt", left, right, "", "", {
        context: 3,
        ignoreWhitespace,
      });
      await copyText(patch);
      setPatchCopied(true);
      if (patchTimerRef.current !== null) clearTimeout(patchTimerRef.current);
      patchTimerRef.current = setTimeout(() => {
        patchTimerRef.current = null;
        setPatchCopied(false);
      }, 1400);
    } catch (e) {
      toast(`复制 Patch 失败: ${String(e)}`, "error");
    }
  }, [left, right, ignoreWhitespace, toast]);

  const unitLabel = mode === "lines" ? "行" : mode === "words" ? "词" : "字符";

  return (
    <ToolShell
      title="文本对比 (Diff)"
      description="逐行、逐词或逐字符高亮差异，支持分栏 / 统一视图与 Unified Patch 导出"
      fullHeight
      actions={
        <>
          <Button
            size="sm"
            onClick={() => {
              setLeft(right);
              setRight(left);
            }}
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
            交换左右
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setLeft(SAMPLE_LEFT);
              setRight(SAMPLE_RIGHT);
            }}
          >
            <Sparkles className="h-3.5 w-3.5" />
            示例
          </Button>
          <Button
            size="sm"
            variant="ghost"
            onClick={() => {
              setLeft("");
              setRight("");
            }}
          >
            <Trash2 className="h-3.5 w-3.5" />
            清空
          </Button>
          <Button size="sm" onClick={() => void handleCopyPatch()}>
            {patchCopied ? (
              <Check className="h-3.5 w-3.5 text-emerald-500" />
            ) : (
              <Copy className="h-3.5 w-3.5 opacity-80" />
            )}
            <span>{patchCopied ? "已复制" : "复制 Patch"}</span>
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3 overflow-hidden">
        {/* Controls bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2.5 [box-shadow:var(--card-shadow)]">
          <div className="flex flex-wrap items-center gap-3">
            <SegmentedControl<DiffGranularity>
              size="xs"
              value={mode}
              onChange={setMode}
              ariaLabel="对比粒度"
              options={[
                { value: "lines", label: "行级" },
                { value: "words", label: "词级" },
                { value: "chars", label: "字符级" },
              ]}
            />

            <SegmentedControl<DiffViewMode>
              size="xs"
              value={view}
              onChange={setView}
              ariaLabel="对比视图"
              options={[
                { value: "split", label: "分栏 Side-by-Side" },
                { value: "unified", label: "统一 Unified" },
              ]}
            />

            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={ignoreWhitespace}
                onChange={(e) => setIgnoreWhitespace(e.target.checked)}
              />
              忽略空白
            </label>
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
              <input
                type="checkbox"
                checked={ignoreCase}
                onChange={(e) => setIgnoreCase(e.target.checked)}
              />
              忽略大小写
            </label>
          </div>

          <div className="flex items-center gap-2">
            {isDiffing && <Badge tone="blue">对比计算中...</Badge>}
            <Badge tone="green">
              +{stats.added} 新增{unitLabel}
            </Badge>
            <Badge tone="red">
              -{stats.removed} 删除{unitLabel}
            </Badge>
          </div>
        </div>

        {/* Full-height Top-Bottom: Side-by-side inputs on top + full-width Diff result below */}
        <div className="flex min-h-0 flex-1 flex-col gap-3">
          {/* Top: Original & Target side-by-side */}
          <div className="grid h-[34%] min-h-[156px] shrink-0 grid-cols-1 gap-3 sm:grid-cols-2">
            <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">原始文本</span>
                <Badge tone="neutral">{leftLineCount} 行</Badge>
              </div>
              <textarea
                value={left}
                onChange={(e) => setLeft(e.target.value)}
                spellCheck={false}
                placeholder="粘贴原始文本..."
                className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-[12px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
            <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-3.5 py-2">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">目标文本</span>
                <Badge tone="neutral">{rightLineCount} 行</Badge>
              </div>
              <textarea
                value={right}
                onChange={(e) => setRight(e.target.value)}
                spellCheck={false}
                placeholder="粘贴目标文本..."
                className="min-h-0 flex-1 resize-none bg-transparent p-3 font-mono text-[12px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] outline-none"
              />
            </div>
          </div>

          {/* Bottom: Full-width Diff result filling remaining height */}
          <SectionCard
            title="对比结果"
            className="flex min-h-0 flex-1 flex-col"
            bodyClassName="flex min-h-0 flex-1 flex-col gap-2.5 overflow-hidden"
            extra={
              !isDiffing && stats.added === 0 && stats.removed === 0 ? (
                <Badge tone="green">两段文本完全一致</Badge>
              ) : null
            }
          >
            {charsExceedsAutoLimit && (
              <AlertBanner
                tone="warning"
                className="shrink-0"
                action={
                  <div className="flex items-center gap-1.5">
                    <Button size="xs" variant="secondary" onClick={() => setMode("lines")}>
                      切到行级
                    </Button>
                    <Button
                      size="xs"
                      variant="primary"
                      onClick={() => setManualCharsNonce((n) => n + 1)}
                    >
                      手动计算
                    </Button>
                  </div>
                }
              >
                文本总量超过 80KB，字符级模式已暂停自动实时计算，避免输入卡顿。
              </AlertBanner>
            )}

            {mode === "lines" && view === "split" && <VirtualSplitDiffView rows={splitRows} />}

            {mode === "lines" && view === "unified" && (
              <VirtualUnifiedDiffView rows={unifiedRows} />
            )}

            {mode !== "lines" && view === "unified" && (
              <pre className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-all">
                {changes.map((ch, idx) => {
                  if (ch.added) {
                    return (
                      <mark
                        key={idx}
                        className="rounded bg-emerald-500/25 px-0.5 text-emerald-900 dark:text-emerald-200"
                      >
                        {ch.value}
                      </mark>
                    );
                  }
                  if (ch.removed) {
                    return (
                      <del
                        key={idx}
                        className="rounded bg-rose-500/25 px-0.5 text-rose-900 dark:text-rose-200"
                      >
                        {ch.value}
                      </del>
                    );
                  }
                  return <span key={idx}>{ch.value}</span>;
                })}
              </pre>
            )}

            {mode !== "lines" && view === "split" && (
              <div className="grid min-h-0 flex-1 grid-cols-1 gap-3 sm:grid-cols-2">
                <pre className="h-full min-h-0 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-all">
                  {changes
                    .filter((ch) => !ch.added)
                    .map((ch, idx) =>
                      ch.removed ? (
                        <del
                          key={idx}
                          className="rounded bg-rose-500/25 px-0.5 text-rose-900 dark:text-rose-200"
                        >
                          {ch.value}
                        </del>
                      ) : (
                        <span key={idx}>{ch.value}</span>
                      ),
                    )}
                </pre>
                <pre className="h-full min-h-0 overflow-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 font-mono text-[12.5px] leading-relaxed whitespace-pre-wrap break-all">
                  {changes
                    .filter((ch) => !ch.removed)
                    .map((ch, idx) =>
                      ch.added ? (
                        <mark
                          key={idx}
                          className="rounded bg-emerald-500/25 px-0.5 text-emerald-900 dark:text-emerald-200"
                        >
                          {ch.value}
                        </mark>
                      ) : (
                        <span key={idx}>{ch.value}</span>
                      ),
                    )}
                </pre>
              </div>
            )}
          </SectionCard>
        </div>
      </div>
    </ToolShell>
  );
}
