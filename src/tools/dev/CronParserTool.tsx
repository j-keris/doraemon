import React, { useEffect, useMemo, useRef, useState } from "react";
import { AlertCircle, CheckCircle2, RefreshCw } from "lucide-react";
import { AlertBanner, Badge, Button, CopyButton, SectionCard, SegmentedControl, ToolShell } from "@/components/ui";
import {
  CRON_PRESETS,
  describeParsedCronZh,
  getNextCronRunsFromParsed,
  parseCron,
  type CronParseResult,
} from "@/lib/cronUtils";

interface FieldMeta {
  key: string;
  label: string;
  range: string;
  quick: { label: string; value: string }[];
}

const FIVE_FIELDS: FieldMeta[] = [
  {
    key: "min",
    label: "分钟 (min)",
    range: "0–59",
    quick: [
      { label: "每分 *", value: "*" },
      { label: "整点 0", value: "0" },
      { label: "半点 30", value: "30" },
      { label: "每5分 */5", value: "*/5" },
      { label: "每15分 */15", value: "*/15" },
      { label: "0,30", value: "0,30" },
    ],
  },
  {
    key: "hour",
    label: "小时 (hour)",
    range: "0–23",
    quick: [
      { label: "每时 *", value: "*" },
      { label: "零点 0", value: "0" },
      { label: "9点 9", value: "9" },
      { label: "18点 18", value: "18" },
      { label: "工作时 9-18", value: "9-18" },
      { label: "每2时 */2", value: "*/2" },
    ],
  },
  {
    key: "dom",
    label: "日期 (day)",
    range: "1–31",
    quick: [
      { label: "每日 *", value: "*" },
      { label: "1日 1", value: "1" },
      { label: "15日 15", value: "15" },
      { label: "1,15", value: "1,15" },
      { label: "每2天 */2", value: "*/2" },
    ],
  },
  {
    key: "month",
    label: "月份 (month)",
    range: "1–12 / JAN-DEC",
    quick: [
      { label: "每月 *", value: "*" },
      { label: "1月 1", value: "1" },
      { label: "每季度 */3", value: "*/3" },
      { label: "半年 1,7", value: "1,7" },
      { label: "JAN-JUN", value: "JAN-JUN" },
    ],
  },
  {
    key: "dow",
    label: "星期 (week)",
    range: "0–7 / SUN-SAT",
    quick: [
      { label: "任意 *", value: "*" },
      { label: "工作日 1-5", value: "1-5" },
      { label: "周末 0,6", value: "0,6" },
      { label: "周一 MON", value: "MON" },
      { label: "周五 FRI", value: "FRI" },
    ],
  },
];

const SECOND_FIELD: FieldMeta = {
  key: "sec",
  label: "秒 (sec)",
  range: "0–59",
  quick: [
    { label: "0秒 0", value: "0" },
    { label: "每秒 *", value: "*" },
    { label: "每5秒 */5", value: "*/5" },
    { label: "每10秒 */10", value: "*/10" },
    { label: "每30秒 */30", value: "*/30" },
  ],
};

function formatCountdown(target: Date, nowMs: number): string {
  const diffSec = Math.max(0, Math.round((target.getTime() - nowMs) / 1000));
  if (diffSec < 60) return `${diffSec} 秒后`;
  const min = Math.floor(diffSec / 60);
  const sec = diffSec % 60;
  if (min < 60) return `${min} 分 ${sec} 秒后`;
  const hour = Math.floor(min / 60);
  const remMin = min % 60;
  if (hour < 24) return `${hour} 小时 ${remMin} 分后`;
  const day = Math.floor(hour / 24);
  const remHour = hour % 24;
  if (day < 365) return `${day} 天 ${remHour} 小时后`;
  const year = Math.floor(day / 365);
  return `${year} 年 ${day % 365} 天后`;
}

function formatRunDate(date: Date, hasSeconds: boolean): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  const dow = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"][date.getDay()];
  const base = `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}`;
  return `${hasSeconds ? `${base}:${pad(date.getSeconds())}` : base} (${dow})`;
}

const CronRunsSection = React.memo(function CronRunsSection({
  parsed,
  runCount,
  onChangeRunCount,
}: {
  parsed: CronParseResult;
  runCount: 10 | 20 | 50;
  onChangeRunCount: (next: 10 | 20 | 50) => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());
  const [refreshSeed, setRefreshSeed] = useState(0);
  const runsCacheRef = useRef<{
    parsed: CronParseResult;
    runCount: number;
    refreshSeed: number;
    runs: Date[];
  } | null>(null);

  useEffect(() => {
    let timer: ReturnType<typeof setInterval> | null = null;
    const start = () => {
      if (timer !== null) return;
      setNowMs(Date.now());
      timer = setInterval(() => setNowMs(Date.now()), 1000);
    };
    const stop = () => {
      if (timer !== null) {
        clearInterval(timer);
        timer = null;
      }
    };
    const handleVisibility = () => {
      if (document.hidden) stop();
      else start();
    };
    if (!document.hidden) start();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, []);

  // Recompute next runs only when parsed expr / runCount / manual refresh changes,
  // or when the earliest scheduled run has elapsed (nowMs >= firstRunMs).
  const nextRuns = useMemo(() => {
    if (!parsed.valid) {
      runsCacheRef.current = null;
      return [];
    }
    const cached = runsCacheRef.current;
    if (
      cached &&
      cached.parsed === parsed &&
      cached.runCount === runCount &&
      cached.refreshSeed === refreshSeed
    ) {
      if (cached.runs.length === 0 || nowMs < cached.runs[0].getTime()) {
        return cached.runs;
      }
    }
    const computed = getNextCronRunsFromParsed(parsed, runCount, new Date(nowMs));
    runsCacheRef.current = { parsed, runCount, refreshSeed, runs: computed };
    return computed;
  }, [parsed, runCount, refreshSeed, nowMs]);

  const allRunsText = useMemo(
    () => nextRuns.map((d) => formatRunDate(d, parsed.hasSeconds)).join("\n"),
    [nextRuns, parsed.hasSeconds],
  );

  return (
    <SectionCard
      title={`未来 ${runCount} 次执行时间`}
      className="flex h-full min-h-0 flex-col"
      bodyClassName="min-h-0 flex-1 overflow-y-auto"
      extra={
        <>
          <SegmentedControl<"10" | "20" | "50">
            size="xs"
            value={String(runCount) as "10" | "20" | "50"}
            onChange={(v) => onChangeRunCount(Number(v) as 10 | 20 | 50)}
            ariaLabel="预测次数"
            options={[
              { value: "10", label: <span className="font-mono">10</span> },
              { value: "20", label: <span className="font-mono">20</span> },
              { value: "50", label: <span className="font-mono">50</span> },
            ]}
          />
          <Button
            size="xs"
            variant="ghost"
            onClick={() => {
              setNowMs(Date.now());
              setRefreshSeed((s) => s + 1);
            }}
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </Button>
          <CopyButton
            text={allRunsText}
            label="复制全部"
            size="xs"
            disabled={nextRuns.length === 0}
          />
        </>
      }
    >
      {!parsed.valid ? (
        <p className="text-[12px] text-[var(--text-muted)]">请先修正 Cron 表达式语法错误。</p>
      ) : nextRuns.length === 0 ? (
        <AlertBanner tone="warning">
          未来 12 年内没有符合条件的日期（例如 2 月 31 日不会出现）。
        </AlertBanner>
      ) : (
        <div className="space-y-1.5">
          {nextRuns.map((date, idx) => (
            <div
              key={date.getTime()}
              className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 text-[12.5px]"
            >
              <div className="flex items-center gap-2.5">
                <span className="w-6 font-mono text-[11px] text-[var(--text-muted)]">
                  #{idx + 1}
                </span>
                <span className="font-mono tabular-nums text-[var(--text-primary)]">
                  {formatRunDate(date, parsed.hasSeconds)}
                </span>
              </div>
              <Badge tone={idx === 0 ? "blue" : "neutral"}>
                {formatCountdown(date, nowMs)}
              </Badge>
            </div>
          ))}
        </div>
      )}
    </SectionCard>
  );
});

export default function CronParserTool() {
  const [hasSeconds, setHasSeconds] = useState(false);
  const [expr, setExpr] = useState("30 9 * * 1-5");
  const [activeFieldIdx, setActiveFieldIdx] = useState(0);
  const [runCount, setRunCount] = useState<10 | 20 | 50>(10);

  const fieldMetas = useMemo(
    () => (hasSeconds ? [SECOND_FIELD, ...FIVE_FIELDS] : FIVE_FIELDS),
    [hasSeconds],
  );

  const tokens = useMemo(() => {
    const parts = expr.trim().split(/\s+/).filter(Boolean);
    const targetLen = hasSeconds ? 6 : 5;
    return Array.from({ length: targetLen }, (_, i) => parts[i] ?? "*");
  }, [expr, hasSeconds]);

  const parsed = useMemo(() => parseCron(expr), [expr]);
  const description = useMemo(() => describeParsedCronZh(parsed), [parsed]);

  const switchMode = (nextSix: boolean) => {
    if (nextSix === hasSeconds) return;
    const parts = expr.trim().split(/\s+/).filter(Boolean);
    if (nextSix) {
      setExpr(parts.length === 5 ? `0 ${parts.join(" ")}` : "0 * * * * *");
    } else {
      setExpr(parts.length === 6 ? parts.slice(1).join(" ") : "* * * * *");
    }
    setHasSeconds(nextSix);
    setActiveFieldIdx(0);
  };

  const updateFieldAt = (index: number, val: string) => {
    const next = [...tokens];
    next[index] = val || "*";
    setExpr(next.join(" "));
  };

  const safeActiveIdx = Math.min(activeFieldIdx, fieldMetas.length - 1);
  const activeMeta = fieldMetas[safeActiveIdx];

  return (
    <ToolShell
      title="Cron 解析"
      description="5/6 位 Cron 表达式中文解读、可视化构建与未来执行时间预测"
      fullHeight
      actions={
        <>
          <SegmentedControl<"5" | "6">
            size="xs"
            value={hasSeconds ? "6" : "5"}
            onChange={(v) => switchMode(v === "6")}
            ariaLabel="Cron 格式位数"
            options={[
              { value: "5", label: "5 位标准" },
              { value: "6", label: "6 位含秒" },
            ]}
          />
          <CopyButton text={expr.trim()} label="复制表达式" size="sm" />
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3.5 overflow-hidden">
        {/* Compact expression input + Chinese description strip */}
        <div className="shrink-0 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2.5 [box-shadow:var(--card-shadow)]">
          <div className="grid grid-cols-1 items-center gap-2.5 md:grid-cols-[minmax(0,0.88fr)_minmax(0,1.12fr)]">
            <input
              type="text"
              value={expr}
              onChange={(e) => {
                const v = e.target.value;
                setExpr(v);
                const count = v.trim().split(/\s+/).filter(Boolean).length;
                if (count === 6 && !hasSeconds) setHasSeconds(true);
                if (count === 5 && hasSeconds) setHasSeconds(false);
              }}
              spellCheck={false}
              placeholder={hasSeconds ? "0 30 9 * * 1-5" : "30 9 * * 1-5"}
              className="h-11 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 text-center font-mono text-[18px] font-semibold tracking-[0.1em] text-[var(--text-primary)] outline-none transition focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
            />
            <div
              className={`flex min-h-[44px] items-center gap-2 rounded-xl border px-3.5 py-2 text-[13px] font-medium ${
                parsed.valid
                  ? "border-emerald-500/28 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200"
                  : "border-rose-500/28 bg-rose-500/10 text-rose-800 dark:text-rose-200"
              }`}
            >
              {parsed.valid ? (
                <CheckCircle2 className="h-4 w-4 shrink-0 text-emerald-600 dark:text-emerald-400" />
              ) : (
                <AlertCircle className="h-4 w-4 shrink-0 text-rose-600 dark:text-rose-400" />
              )}
              <span className="leading-snug">{description}</span>
            </div>
          </div>
        </div>

        {/* Full-height Left builder+presets & Right execution preview */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[minmax(0,1.15fr)_minmax(0,1fr)]">
          {/* Left: scrollable visual field builder + presets */}
          <div className="min-h-0 space-y-3.5 overflow-y-auto pr-0.5">
            <SectionCard title="字段可视化构建">
              <div
                className={`grid gap-2 ${
                  hasSeconds ? "grid-cols-2 sm:grid-cols-3" : "grid-cols-2 sm:grid-cols-5"
                }`}
              >
                {fieldMetas.map((meta, idx) => {
                  const active = idx === safeActiveIdx;
                  return (
                    <div
                      key={meta.key}
                      onClick={() => setActiveFieldIdx(idx)}
                      className={`cursor-pointer rounded-xl border p-2.5 transition ${
                        active
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--border-color)]"
                      }`}
                    >
                      <p className="truncate text-[11px] font-medium text-[var(--text-primary)]">
                        {meta.label}
                      </p>
                      <input
                        type="text"
                        value={tokens[idx] ?? "*"}
                        onFocus={() => setActiveFieldIdx(idx)}
                        onChange={(e) => updateFieldAt(idx, e.target.value.replace(/\s+/g, ""))}
                        spellCheck={false}
                        className="mt-1.5 h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-center font-mono text-[13px] font-semibold text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                      <p className="mt-1 truncate text-center text-[10px] text-[var(--text-muted)]">
                        {meta.range}
                      </p>
                    </div>
                  );
                })}
              </div>

              {activeMeta && (
                <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2">
                  <span className="mr-1 text-[11px] font-medium text-[var(--text-secondary)]">
                    快捷「{activeMeta.label}」:
                  </span>
                  {activeMeta.quick.map((q) => (
                    <button
                      key={q.value}
                      type="button"
                      onClick={() => updateFieldAt(safeActiveIdx, q.value)}
                      className={`cursor-pointer rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium transition ${
                        tokens[safeActiveIdx] === q.value
                          ? "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                          : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {q.label}
                    </button>
                  ))}
                  <span className="ml-auto text-[10.5px] text-[var(--text-muted)]">
                    支持 <code className="font-mono">*</code>、<code className="font-mono">a-b</code>、
                    <code className="font-mono">*/n</code>、<code className="font-mono">a,b</code>
                  </span>
                </div>
              )}
            </SectionCard>

            <SectionCard title="常用预设模板">
              <div className="grid grid-cols-1 gap-1.5 xl:grid-cols-2">
                {CRON_PRESETS.map((preset) => (
                  <button
                    key={preset.expr}
                    type="button"
                    onClick={() => {
                      setHasSeconds(preset.hasSeconds);
                      setExpr(preset.expr);
                    }}
                    className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-3 py-2 text-left transition ${
                      expr.trim() === preset.expr
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--border-color)]"
                    }`}
                  >
                    <div className="min-w-0">
                      <p className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                        {preset.label}
                      </p>
                      <p className="truncate text-[10.5px] text-[var(--text-muted)]">{preset.note}</p>
                    </div>
                    <code className="shrink-0 rounded-md border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2 py-0.5 font-mono text-[11px] text-[var(--text-secondary)]">
                      {preset.expr}
                    </code>
                  </button>
                ))}
              </div>
            </SectionCard>
          </div>

          {/* Right: Full-height Next N execution runs (isolated 1s tick & visibility pause) */}
          <CronRunsSection
            parsed={parsed}
            runCount={runCount}
            onChangeRunCount={setRunCount}
          />
        </div>
      </div>
    </ToolShell>
  );
}
