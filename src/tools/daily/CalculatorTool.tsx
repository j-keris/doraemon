import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  Calculator as CalcIcon,
  Check,
  Delete,
  Eraser,
  History,
  Keyboard,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Badge, Button, CopyButton, EmptyState, SideDrawer, ToolShell } from "@/components/ui";
import { evaluateExpression, formatCalcNumber, type CalcResult } from "@/lib/calculator";
import { copyText } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

interface HistoryEntry {
  id: string;
  expr: string;
  formatted: string;
  unit?: string;
}

const SCRATCHPAD_KEY = "doraemon.calculator.scratchpad.v1";
const HISTORY_KEY = "doraemon.calculator.history.v1";

const DEFAULT_SCRATCHPAD = `# 像 Soulver / Numi 一样逐行计算，支持变量与单位换算
price = 199
qty = 3
subtotal = price * qty
subtotal * 0.85

# 百分比与单位换算
100 + 20%
100 km to mi
2.5 gb to mb`;

const TEMPLATES: { label: string; content: string }[] = [
  {
    label: "折扣计算",
    content: `# 购物折扣与税费计算
price = 299
qty = 3
discount = 15%
tax = 0.08
subtotal = price * qty
after_discount = subtotal - 15%
total = after_discount * (1 + tax)
round(total, 2)`,
  },
  {
    label: "单位换算",
    content: `# 长度 / 重量 / 温度 / 时间 / 数据 (1 KB = 1024 B)
100 km to mi
12 in to cm
72.5 kg to lb
0 c to f
32 f to c
2.5 h in min
2.5 gb to mb`,
  },
  {
    label: "进制运算",
    content: `# 十六进制 / 二进制 / 八进制与下划线分隔
0xff
0xFF_00 + 0x2a
0b1010_1100
0o755
1_000_000 / 2^10`,
  },
  {
    label: "复利公式",
    content: `# 年化复利计算
principal = 100_000
rate = 0.06
years = 10
final = principal * (1 + rate)^years
round(final, 2)
round(final - principal, 2)`,
  },
];

const KEYPAD_ROWS: { label: string; insert: string; tone?: "fn" | "op" | "eq" }[][] = [
  [
    { label: "sin", insert: "sin(", tone: "fn" },
    { label: "cos", insert: "cos(", tone: "fn" },
    { label: "tan", insert: "tan(", tone: "fn" },
    { label: "sqrt", insert: "sqrt(", tone: "fn" },
    { label: "ln", insert: "ln(", tone: "fn" },
    { label: "log", insert: "log(", tone: "fn" },
  ],
  [
    { label: "pi", insert: "pi", tone: "fn" },
    { label: "e", insert: "e", tone: "fn" },
    { label: "(", insert: "(", tone: "op" },
    { label: ")", insert: ")", tone: "op" },
    { label: "^", insert: "^", tone: "op" },
    { label: "!", insert: "!", tone: "op" },
  ],
  [
    { label: "7", insert: "7" },
    { label: "8", insert: "8" },
    { label: "9", insert: "9" },
    { label: "÷", insert: " / ", tone: "op" },
    { label: "%", insert: "%", tone: "op" },
    { label: "0x", insert: "0x", tone: "fn" },
  ],
  [
    { label: "4", insert: "4" },
    { label: "5", insert: "5" },
    { label: "6", insert: "6" },
    { label: "×", insert: " * ", tone: "op" },
    { label: "avg", insert: "avg(", tone: "fn" },
    { label: "0b", insert: "0b", tone: "fn" },
  ],
  [
    { label: "1", insert: "1" },
    { label: "2", insert: "2" },
    { label: "3", insert: "3" },
    { label: "−", insert: " - ", tone: "op" },
    { label: "sum", insert: "sum(", tone: "fn" },
    { label: "round", insert: "round(", tone: "fn" },
  ],
  [
    { label: "0", insert: "0" },
    { label: ".", insert: "." },
    { label: ",", insert: ", " },
    { label: "+", insert: " + ", tone: "op" },
    { label: "to", insert: " to ", tone: "fn" },
    { label: "=", insert: "__EVAL__", tone: "eq" },
  ],
];

const QUICK_INSERTS: { label: string; insert: string }[] = [
  { label: "sqrt()", insert: "sqrt(" },
  { label: "round()", insert: "round(" },
  { label: "sin()", insert: "sin(" },
  { label: "cos()", insert: "cos(" },
  { label: "ln()", insert: "ln(" },
  { label: "log()", insert: "log(" },
  { label: "avg()", insert: "avg(" },
  { label: "sum()", insert: "sum(" },
  { label: "km→mi", insert: " km to mi" },
  { label: "gb→mb", insert: " gb to mb" },
  { label: "c→f", insert: " c to f" },
  { label: "0x", insert: "0x" },
];

function loadScratchpad(): string {
  try {
    return localStorage.getItem(SCRATCHPAD_KEY) ?? DEFAULT_SCRATCHPAD;
  } catch {
    return DEFAULT_SCRATCHPAD;
  }
}

function loadHistory(): HistoryEntry[] {
  try {
    const raw = localStorage.getItem(HISTORY_KEY);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as HistoryEntry[];
    return Array.isArray(parsed) ? parsed : [];
  } catch {
    return [];
  }
}

function formatSignedRadix(n: number, radix: 2 | 8 | 16, prefix: string): string {
  const sign = n < 0 ? "-" : "";
  const absStr = Math.abs(n).toString(radix);
  if (radix === 2) {
    const grouped = absStr.replace(/\B(?=(\d{4})+(?!\d))/g, "_");
    return `${sign}${prefix}${grouped}`;
  }
  if (radix === 16) {
    return `${sign}${prefix}${absStr.toUpperCase()}`;
  }
  return `${sign}${prefix}${absStr}`;
}

export default function CalculatorTool() {
  const toast = useAppStore((s) => s.toast);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);

  const [quickExpr, setQuickExpr] = useState("");
  const [scratchpad, setScratchpad] = useState(loadScratchpad);
  const [keypadOpen, setKeypadOpen] = useState(false);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [history, setHistory] = useState<HistoryEntry[]>(loadHistory);
  const [focusTarget, setFocusTarget] = useState<"quick" | "pad">("pad");
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const quickInputRef = useRef<HTMLInputElement | null>(null);
  const padRef = useRef<HTMLTextAreaElement | null>(null);
  const resultsScrollRef = useRef<HTMLDivElement | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const latestScratchpadRef = useRef(scratchpad);
  latestScratchpadRef.current = scratchpad;

  useEffect(() => {
    const id = window.setTimeout(() => {
      try {
        localStorage.setItem(SCRATCHPAD_KEY, scratchpad);
      } catch {
        // ignore storage quota
      }
    }, 300);
    return () => window.clearTimeout(id);
  }, [scratchpad]);

  // Flush latest scratchpad and clean up copy timer on unmount
  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      try {
        localStorage.setItem(SCRATCHPAD_KEY, latestScratchpadRef.current);
      } catch {
        // ignore storage quota
      }
    };
  }, []);

  useEffect(() => {
    const id = window.setTimeout(() => {
      try {
        localStorage.setItem(HISTORY_KEY, JSON.stringify(history.slice(0, 40)));
      } catch {
        // ignore storage quota
      }
    }, 300);
    return () => window.clearTimeout(id);
  }, [history]);

  useEffect(() => {
    if (handoff?.target !== "calculator") return;
    const item = consumeHandoff("calculator");
    if (item?.text) {
      setQuickExpr(item.text.trim());
      setFocusTarget("quick");
    }
  }, [handoff, consumeHandoff]);

  // Evaluate scratchpad line-by-line with immutable variable propagation
  const scratchpadEval = useMemo(() => {
    const lines = scratchpad.split("\n");
    const vars: Record<string, number> = {};
    const rows: {
      raw: string;
      kind: "blank" | "comment" | "result" | "error";
      result?: CalcResult;
    }[] = [];
    let lastValid: Extract<CalcResult, { ok: true }> | null = null;
    let sum = 0;
    let count = 0;

    for (const raw of lines) {
      const trimmed = raw.trim();
      if (!trimmed) {
        rows.push({ raw, kind: "blank" });
        continue;
      }
      if (trimmed.startsWith("#") || trimmed.startsWith("//")) {
        rows.push({ raw, kind: "comment" });
        continue;
      }
      const res = evaluateExpression(trimmed, vars);
      if (res.ok) {
        if (res.assignedVar) {
          vars[res.assignedVar] = res.value;
        }
        lastValid = res;
        sum += res.value;
        count += 1;
        rows.push({ raw, kind: "result", result: res });
      } else {
        rows.push({ raw, kind: "error", result: res });
      }
    }

    return { rows, vars, lastValid, sum, count };
  }, [scratchpad]);

  const quickResult = useMemo(() => {
    if (!quickExpr.trim()) return null;
    return evaluateExpression(quickExpr, scratchpadEval.vars);
  }, [quickExpr, scratchpadEval.vars]);

  const activeNumericResult =
    focusTarget === "quick" && quickResult?.ok
      ? quickResult
      : quickResult?.ok && quickExpr.trim()
        ? quickResult
        : scratchpadEval.lastValid;

  const isSafeInt =
    activeNumericResult !== null && Number.isSafeInteger(activeNumericResult.value);

  const handleCopyValue = async (text: string, key: string) => {
    try {
      await copyText(text);
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((cur) => (cur === key ? null : cur));
      }, 1200);
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  const commitQuickToHistory = () => {
    const expr = quickExpr.trim();
    if (!expr || !quickResult?.ok) return;
    setHistory((prev) => [
      {
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
        expr,
        formatted: quickResult.formatted,
        unit: quickResult.unit,
      },
      ...prev.filter((h) => h.expr !== expr).slice(0, 39),
    ]);
    void handleCopyValue(
      quickResult.unit ? `${quickResult.formatted} ${quickResult.unit}` : quickResult.formatted,
      "quick",
    );
    toast(`已复制并记录：${quickResult.formatted}${quickResult.unit ? ` ${quickResult.unit}` : ""}`, "success");
  };

  const insertToken = (token: string) => {
    if (token === "__EVAL__") {
      if (focusTarget === "quick") {
        commitQuickToHistory();
      } else {
        insertToken("\n");
      }
      return;
    }

    if (focusTarget === "quick") {
      const el = quickInputRef.current;
      const start = el?.selectionStart ?? quickExpr.length;
      const end = el?.selectionEnd ?? quickExpr.length;
      const next = quickExpr.slice(0, start) + token + quickExpr.slice(end);
      setQuickExpr(next);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(start + token.length, start + token.length);
      });
    } else {
      const el = padRef.current;
      const start = el?.selectionStart ?? scratchpad.length;
      const end = el?.selectionEnd ?? scratchpad.length;
      const next = scratchpad.slice(0, start) + token + scratchpad.slice(end);
      setScratchpad(next);
      requestAnimationFrame(() => {
        el?.focus();
        el?.setSelectionRange(start + token.length, start + token.length);
      });
    }
  };

  const handleBackspace = () => {
    if (focusTarget === "quick") {
      setQuickExpr((v) => v.slice(0, -1));
    } else {
      const el = padRef.current;
      const start = el?.selectionStart ?? scratchpad.length;
      const end = el?.selectionEnd ?? scratchpad.length;
      if (start !== end) {
        const next = scratchpad.slice(0, start) + scratchpad.slice(end);
        setScratchpad(next);
        requestAnimationFrame(() => {
          el?.focus();
          el?.setSelectionRange(start, start);
        });
      } else if (start > 0) {
        const next = scratchpad.slice(0, start - 1) + scratchpad.slice(start);
        setScratchpad(next);
        requestAnimationFrame(() => {
          el?.focus();
          el?.setSelectionRange(start - 1, start - 1);
        });
      }
    }
  };

  const handlePadScroll = () => {
    if (padRef.current && resultsScrollRef.current) {
      resultsScrollRef.current.scrollTop = padRef.current.scrollTop;
    }
  };

  const varEntries = Object.entries(scratchpadEval.vars);

  return (
    <ToolShell
      title="表达式计算器"
      description="安全递归下降引擎（零 eval），支持多行便签计算、变量赋值、科学函数、进制字面量与单位换算"
      fullHeight
      actions={
        <>
          <Button
            size="sm"
            variant={keypadOpen ? "primary" : "secondary"}
            onClick={() => {
              const next = !keypadOpen;
              setKeypadOpen(next);
              if (next) setHistoryOpen(false);
            }}
          >
            <Keyboard className="h-3.5 w-3.5" />
            科学键盘
          </Button>
          <Button
            size="sm"
            variant={historyOpen ? "primary" : "secondary"}
            onClick={() => {
              const next = !historyOpen;
              setHistoryOpen(next);
              if (next) setKeypadOpen(false);
            }}
          >
            <History className="h-3.5 w-3.5" />
            历史 ({history.length})
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3.5">
        {/* Top Compact Zone: Quick-Input Bar + Radix Preview Strip */}
        <div className="flex shrink-0 flex-col gap-2.5">
          {/* Single Quick-Input Bar */}
          <div className="flex flex-col gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-3 [box-shadow:var(--card-shadow)] transition-[border-color,box-shadow] duration-150 focus-within:border-[var(--accent)] focus-within:shadow-[0_0_0_3px_var(--accent-soft)] sm:flex-row sm:items-center">
            <div className="flex min-w-0 flex-1 items-center gap-2.5">
              <div className="flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-color)] bg-[var(--bg-chip)] text-[var(--text-primary)]">
                <CalcIcon className="h-4 w-4" />
              </div>
              <input
                ref={quickInputRef}
                type="text"
                value={quickExpr}
                onFocus={() => setFocusTarget("quick")}
                onChange={(e) => setQuickExpr(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.preventDefault();
                    commitQuickToHistory();
                  }
                }}
                placeholder="快速计算：如 2^10、200 * 15%、sin(rad(30))、0xff、100 km to mi（按回车复制并入历史）"
                className="min-w-0 flex-1 bg-transparent font-mono text-[13.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
              />
            </div>

            <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] pt-2 sm:border-t-0 sm:pt-0">
              {quickResult ? (
                quickResult.ok ? (
                  <button
                    type="button"
                    onClick={() => commitQuickToHistory()}
                    title="点击复制结果并保存到历史"
                    className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-1 font-mono text-[14px] font-semibold text-[var(--accent-text)] transition hover:bg-[var(--accent)]/18"
                  >
                    <span>
                      = {quickResult.formatted}
                      {quickResult.unit ? ` ${quickResult.unit}` : ""}
                    </span>
                    {copiedKey === "quick" && <Check className="h-3.5 w-3.5 text-emerald-500" />}
                  </button>
                ) : (
                  <span className="max-w-[220px] truncate text-[11.5px] text-rose-500">
                    {quickResult.error}
                  </span>
                )
              ) : (
                <span className="text-[11px] text-[var(--text-muted)]">可引用下方变量</span>
              )}
              {quickExpr && (
                <Button size="xs" variant="ghost" onClick={() => setQuickExpr("")} title="清空">
                  <Eraser className="h-3.5 w-3.5" />
                </Button>
              )}
            </div>
          </div>

          {/* Binary / Hex / Octal Representation Strip for Safe Integers */}
          {activeNumericResult && isSafeInt && (
            <div className="flex flex-wrap items-center gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 py-2 text-[11.5px]">
              <span className="font-medium text-[var(--text-muted)]">整数进制预览:</span>
              {[
                { label: "DEC", val: String(activeNumericResult.value) },
                { label: "HEX", val: formatSignedRadix(activeNumericResult.value, 16, "0x") },
                { label: "OCT", val: formatSignedRadix(activeNumericResult.value, 8, "0o") },
                { label: "BIN", val: formatSignedRadix(activeNumericResult.value, 2, "0b") },
              ].map((item) => (
                <button
                  key={item.label}
                  type="button"
                  onClick={() => void handleCopyValue(item.val.replaceAll("_", ""), item.label)}
                  title={`点击复制 ${item.label}`}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1 font-mono text-[11.5px] text-[var(--text-primary)] [box-shadow:var(--btn-secondary-shadow)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent-text)]"
                >
                  <span className="text-[10px] font-semibold text-[var(--text-muted)]">
                    {item.label}
                  </span>
                  <span>{item.val}</span>
                  {copiedKey === item.label && <Check className="h-3 w-3 text-emerald-500" />}
                </button>
              ))}
            </div>
          )}
        </div>

        {/* Bottom Full-Height Scratchpad Card */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-4 py-2.5">
            <div className="flex items-center gap-2">
              <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                Scratchpad 计算便签
              </span>
              <Badge tone="neutral">点击右侧结果可复制</Badge>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              <Sparkles className="h-3.5 w-3.5 text-[var(--text-muted)]" />
              {TEMPLATES.map((tpl) => (
                <button
                  key={tpl.label}
                  type="button"
                  onClick={() => setScratchpad(tpl.content)}
                  className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                >
                  {tpl.label}
                </button>
              ))}
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setScratchpad("")}
                title="清空便签"
              >
                <Eraser className="h-3.5 w-3.5" />
              </Button>
            </div>
          </div>

          <div className="grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_210px] divide-x divide-[var(--border-subtle)] sm:grid-cols-[minmax(0,1fr)_260px]">
            <textarea
              ref={padRef}
              value={scratchpad}
              onFocus={() => setFocusTarget("pad")}
              onChange={(e) => setScratchpad(e.target.value)}
              onScroll={handlePadScroll}
              wrap="off"
              spellCheck={false}
              placeholder={"# 每行输入一条表达式\nprice = 199\nprice * 3 * 0.85"}
              className="h-full min-h-0 w-full resize-none overflow-auto bg-transparent px-4 py-3 font-mono text-[13.5px] leading-8 text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />
            <div
              ref={resultsScrollRef}
              className="h-full min-h-0 overflow-hidden bg-[var(--bg-subtle)] px-3 py-3 font-mono text-[13px] leading-8"
            >
              {scratchpadEval.rows.map((row, idx) => {
                if (row.kind === "blank" || row.kind === "comment") {
                  return (
                    <div key={idx} className="h-8 select-none text-right text-[11px] text-transparent">
                      ·
                    </div>
                  );
                }
                if (row.kind === "result" && row.result?.ok) {
                  const display = row.result.unit
                    ? `${row.result.formatted} ${row.result.unit}`
                    : row.result.formatted;
                  const copyId = `row-${idx}`;
                  return (
                    <div key={idx} className="flex h-8 items-center justify-end">
                      <button
                        type="button"
                        onClick={() => void handleCopyValue(display, copyId)}
                        title={
                          row.result.assignedVar
                            ? `变量 ${row.result.assignedVar} = ${display}（点击复制）`
                            : `点击复制 ${display}`
                        }
                        className="inline-flex max-w-full cursor-pointer items-center gap-1 truncate rounded-full px-2 py-0.5 text-right font-semibold text-emerald-600 transition hover:bg-emerald-500/12 dark:text-emerald-400"
                      >
                        {row.result.assignedVar && (
                          <span className="text-[10.5px] font-normal text-[var(--text-muted)]">
                            {row.result.assignedVar} →
                          </span>
                        )}
                        <span className="truncate tabular-nums">{display}</span>
                        {copiedKey === copyId && <Check className="h-3 w-3 shrink-0" />}
                      </button>
                    </div>
                  );
                }
                return (
                  <div
                    key={idx}
                    title={row.result && !row.result.ok ? row.result.error : ""}
                    className="h-8 truncate text-right text-[11px] text-rose-500/90"
                  >
                    {row.result && !row.result.ok ? row.result.error : ""}
                  </div>
                );
              })}
            </div>
          </div>

          {/* Quick Functions & Unit Conversion Strip */}
          <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-[var(--border-subtle)] bg-[var(--bg-surface)] px-4 py-2">
            <span className="mr-0.5 text-[11px] font-medium text-[var(--text-muted)]">常用速插:</span>
            {QUICK_INSERTS.map((item) => (
              <button
                key={item.label}
                type="button"
                onClick={() => insertToken(item.insert)}
                className="h-6 cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[11px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] active:scale-[0.97]"
              >
                {item.label}
              </button>
            ))}
          </div>

          {/* Bottom Summary Bar */}
          <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-2 text-[11.5px]">
            <div className="flex flex-wrap items-center gap-1.5 text-[var(--text-muted)]">
              <span>已定义变量:</span>
              {varEntries.length === 0 ? (
                <span>无</span>
              ) : (
                varEntries.map(([name, val]) => (
                  <button
                    key={name}
                    type="button"
                    onClick={() => insertToken(name)}
                    className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent-border)] hover:text-[var(--accent-text)]"
                  >
                    {name}={formatCalcNumber(val)}
                  </button>
                ))
              )}
            </div>
            {scratchpadEval.count > 0 && (
              <div className="flex items-center gap-3 font-mono text-[11.5px]">
                <span className="text-[var(--text-muted)]">
                  有效行合计:{" "}
                  <strong className="text-[var(--text-primary)] tabular-nums">
                    {formatCalcNumber(scratchpadEval.sum)}
                  </strong>
                </span>
                <CopyButton
                  text={formatCalcNumber(scratchpadEval.sum)}
                  label="复制合计"
                  size="xs"
                />
              </div>
            )}
          </div>
        </div>

        {/* Scientific Keypad Side Drawer (non-blocking so you can switch focus live) */}
        <SideDrawer
          open={keypadOpen}
          onClose={() => setKeypadOpen(false)}
          title="科学键盘"
          description={`当前输入到：${focusTarget === "quick" ? "顶部快速栏" : "Scratchpad 便签"}`}
          icon={<Keyboard className="h-4 w-4" />}
          width="sm"
          backdrop="none"
          headerExtra={
            <Button size="xs" variant="secondary" onClick={handleBackspace}>
              <Delete className="h-3.5 w-3.5" />
              退格
            </Button>
          }
        >
          {keypadOpen && (
            <div className="grid gap-1.5">
              {KEYPAD_ROWS.map((row, rIdx) => (
                <div key={rIdx} className="grid grid-cols-6 gap-1.5">
                  {row.map((key) => {
                    const toneStyle =
                      key.tone === "eq"
                        ? "bg-[var(--cta-bg)] text-[var(--cta-fg)] border-transparent [box-shadow:var(--cta-shadow)] hover:bg-[var(--cta-bg-hover)] active:bg-[var(--cta-bg-active)]"
                        : key.tone === "op"
                          ? "bg-[var(--accent-soft)] text-[var(--accent-text)] border-[var(--accent-border)] hover:bg-[var(--accent)]/18"
                          : key.tone === "fn"
                            ? "bg-[var(--bg-subtle)] text-[var(--text-secondary)] border-[var(--border-color)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                            : "bg-[var(--bg-surface)] text-[var(--text-primary)] border-[var(--border-color)] [box-shadow:var(--btn-secondary-shadow)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]";
                    return (
                      <button
                        key={key.label}
                        type="button"
                        onClick={() => insertToken(key.insert)}
                        className={`cursor-pointer rounded-full border py-2 font-mono text-[12px] font-medium transition active:scale-[0.97] ${toneStyle}`}
                      >
                        {key.label}
                      </button>
                    );
                  })}
                </div>
              ))}
            </div>
          )}
        </SideDrawer>

        {/* History Side Drawer */}
        <SideDrawer
          open={historyOpen}
          onClose={() => setHistoryOpen(false)}
          title={`计算历史 (${history.length})`}
          description="点击任意表达式回填到顶部快速输入栏"
          icon={<History className="h-4 w-4" />}
          width="md"
          headerExtra={
            history.length > 0 ? (
              <Button
                size="xs"
                variant="ghost"
                onClick={() => setHistory([])}
                className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
              >
                <Trash2 className="h-3.5 w-3.5" />
                清空
              </Button>
            ) : undefined
          }
        >
          {historyOpen &&
            (history.length === 0 ? (
              <EmptyState
                compact
                icon={<History className="h-5 w-5" />}
                title="暂无计算历史"
                description="在顶部快速输入栏按回车即可记录计算历史"
              />
            ) : (
              <div className="space-y-1.5">
                {history.map((item) => {
                  const fullVal = item.unit ? `${item.formatted} ${item.unit}` : item.formatted;
                  return (
                    <div
                      key={item.id}
                      onClick={() => {
                        setQuickExpr(item.expr);
                        setFocusTarget("quick");
                        setHistoryOpen(false);
                      }}
                      className="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[12px] transition hover:border-[var(--accent-border)] hover:bg-[var(--bg-surface)]"
                    >
                      <span className="truncate text-[var(--text-secondary)]">{item.expr}</span>
                      <div className="flex shrink-0 items-center gap-2">
                        <span className="font-semibold text-[var(--text-primary)] tabular-nums">
                          = {fullVal}
                        </span>
                        <span onClick={(e) => e.stopPropagation()}>
                          <CopyButton text={fullVal} size="xs" />
                        </span>
                      </div>
                    </div>
                  );
                })}
              </div>
            ))}
        </SideDrawer>
      </div>
    </ToolShell>
  );
}
