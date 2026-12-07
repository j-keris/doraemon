import React, { useEffect, useMemo, useState } from "react";
import {
  createTwoFilesPatch,
  diffChars,
  diffLines,
  diffWords,
  type Change,
} from "diff";
import { ArrowLeftRight, Sparkles, Trash2 } from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, SegmentedControl, ToolShell } from "@/components/ui";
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

function splitChunkLines(chunkValue: string): string[] {
  const lines = chunkValue.split("\n");
  if (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }
  return lines;
}

function computeLineChanges(
  left: string,
  right: string,
  ignoreWhitespace: boolean,
  ignoreCase: boolean,
): Change[] {
  if (!ignoreCase) {
    return diffLines(left, right, { ignoreWhitespace });
  }
  // Compare lowercased lines while mapping chunks back to original line casing
  const rawChanges = diffLines(left.toLowerCase(), right.toLowerCase(), { ignoreWhitespace });
  const origLeft = left.split("\n");
  const origRight = right.split("\n");
  let li = 0;
  let ri = 0;

  return rawChanges.map((ch) => {
    const count = splitChunkLines(ch.value).length || (ch.value === "" ? 0 : 1);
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

function buildLineRows(changes: Change[]): { split: SplitRow[]; unified: UnifiedRow[] } {
  const split: SplitRow[] = [];
  const unified: UnifiedRow[] = [];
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
      remLines.forEach((l, k) => {
        unified.push({ leftNum: leftNum + k, text: l, kind: "removed" });
      });
      addLines.forEach((l, k) => {
        unified.push({ rightNum: rightNum + k, text: l, kind: "added" });
      });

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
        unified.push({ leftNum, text: l, kind: "removed" });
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
        unified.push({ rightNum, text: l, kind: "added" });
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
        unified.push({ leftNum, rightNum, text: l, kind: "same" });
        leftNum += 1;
        rightNum += 1;
      }
    }
  }

  return { split, unified };
}

export default function TextDiffTool() {
  const [left, setLeft] = useState(SAMPLE_LEFT);
  const [right, setRight] = useState(SAMPLE_RIGHT);
  const [mode, setMode] = useState<DiffGranularity>("lines");
  const [view, setView] = useState<DiffViewMode>("split");
  const [ignoreWhitespace, setIgnoreWhitespace] = useState(false);
  const [ignoreCase, setIgnoreCase] = useState(false);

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

  const changes = useMemo<Change[]>(() => {
    if (mode === "lines") {
      return computeLineChanges(left, right, ignoreWhitespace, ignoreCase);
    }
    const lNorm = ignoreWhitespace ? left.replace(/[ \t]+/g, " ") : left;
    const rNorm = ignoreWhitespace ? right.replace(/[ \t]+/g, " ") : right;
    if (mode === "words") {
      return diffWords(lNorm, rNorm, { ignoreCase });
    }
    return diffChars(lNorm, rNorm, { ignoreCase });
  }, [left, right, mode, ignoreWhitespace, ignoreCase]);

  const lineRows = useMemo(
    () => (mode === "lines" ? buildLineRows(changes) : { split: [], unified: [] }),
    [changes, mode],
  );

  const stats = useMemo(() => {
    let added = 0;
    let removed = 0;
    for (const ch of changes) {
      if (mode === "lines") {
        const n = splitChunkLines(ch.value).length;
        if (ch.added) added += n;
        else if (ch.removed) removed += n;
      } else {
        const n = mode === "words" ? ch.value.trim().split(/\s+/).filter(Boolean).length : ch.value.length;
        if (ch.added) added += n;
        else if (ch.removed) removed += n;
      }
    }
    return { added, removed };
  }, [changes, mode]);

  const patchText = useMemo(
    () =>
      createTwoFilesPatch("original.txt", "target.txt", left, right, "", "", {
        context: 3,
        ignoreWhitespace,
      }),
    [left, right, ignoreWhitespace],
  );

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
          <CopyButton text={patchText} label="复制 Patch" size="sm" />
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
                <Badge tone="neutral">{left.split("\n").length} 行</Badge>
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
                <Badge tone="neutral">{right.split("\n").length} 行</Badge>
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
            bodyClassName="flex min-h-0 flex-1 flex-col overflow-hidden"
            extra={
              stats.added === 0 && stats.removed === 0 ? (
                <Badge tone="green">两段文本完全一致</Badge>
              ) : null
            }
          >
            {mode === "lines" && view === "split" && (
              <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] font-mono text-[12px]">
                <table className="w-full table-fixed border-collapse">
                  <tbody>
                    {lineRows.split.map((row, idx) => (
                      <tr key={idx} className="border-b border-[var(--border-subtle)] last:border-b-0">
                        <td className="w-9 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-1.5 py-0.5 text-right text-[11px] text-[var(--text-muted)]">
                          {row.leftNum ?? ""}
                        </td>
                        <td
                          className={`w-1/2 border-r border-[var(--border-color)] px-2.5 py-0.5 whitespace-pre-wrap break-words ${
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
                        </td>
                        <td className="w-9 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-1.5 py-0.5 text-right text-[11px] text-[var(--text-muted)]">
                          {row.rightNum ?? ""}
                        </td>
                        <td
                          className={`w-1/2 px-2.5 py-0.5 whitespace-pre-wrap break-words ${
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
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            )}

            {mode === "lines" && view === "unified" && (
              <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] font-mono text-[12px]">
                <table className="w-full border-collapse">
                  <tbody>
                    {lineRows.unified.map((row, idx) => (
                      <tr
                        key={idx}
                        className={`border-b border-[var(--border-subtle)] last:border-b-0 ${
                          row.kind === "added"
                            ? "bg-emerald-500/15 text-emerald-800 dark:text-emerald-200"
                            : row.kind === "removed"
                              ? "bg-rose-500/15 text-rose-800 dark:text-rose-200"
                              : "text-[var(--text-primary)]"
                        }`}
                      >
                        <td className="w-9 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-1.5 py-0.5 text-right text-[11px] text-[var(--text-muted)]">
                          {row.leftNum ?? ""}
                        </td>
                        <td className="w-9 select-none border-r border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-1.5 py-0.5 text-right text-[11px] text-[var(--text-muted)]">
                          {row.rightNum ?? ""}
                        </td>
                        <td className="w-6 select-none px-1.5 py-0.5 text-center font-bold">
                          {row.kind === "added" ? "+" : row.kind === "removed" ? "-" : " "}
                        </td>
                        <td className="px-2 py-0.5 whitespace-pre-wrap break-words">{row.text}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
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
