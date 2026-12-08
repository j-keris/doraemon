import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeftRight, Pause, Play, RefreshCw } from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, SegmentedControl, ToolShell } from "@/components/ui";

type UnixUnit = "auto" | "s" | "ms" | "us";

const TIMEZONES = [
  { label: "本地时区", tz: Intl.DateTimeFormat().resolvedOptions().timeZone || "UTC" },
  { label: "UTC / GMT", tz: "UTC" },
  { label: "北京 / 上海", tz: "Asia/Shanghai" },
  { label: "东京", tz: "Asia/Tokyo" },
  { label: "新加坡", tz: "Asia/Singapore" },
  { label: "伦敦", tz: "Europe/London" },
  { label: "纽约", tz: "America/New_York" },
  { label: "洛杉矶", tz: "America/Los_Angeles" },
];

const TZ_FORMATTER_CACHE = new Map<
  string,
  { full: Intl.DateTimeFormat; offset: Intl.DateTimeFormat }
>();

function getTimezoneFormatters(timeZone: string) {
  let cached = TZ_FORMATTER_CACHE.get(timeZone);
  if (!cached) {
    cached = {
      full: new Intl.DateTimeFormat("zh-CN", {
        timeZone,
        year: "numeric",
        month: "2-digit",
        day: "2-digit",
        hour: "2-digit",
        minute: "2-digit",
        second: "2-digit",
        hour12: false,
        weekday: "short",
      }),
      offset: new Intl.DateTimeFormat("en-US", {
        timeZone,
        timeZoneName: "shortOffset",
      }),
    };
    TZ_FORMATTER_CACHE.set(timeZone, cached);
  }
  return cached;
}

function toDateTimeLocalValue(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}T${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function detectUnixMs(raw: string, unit: UnixUnit): { ms: number; detected: "s" | "ms" | "us" } | null {
  const s = raw.trim();
  if (!s || !/^-?\d+(\.\d+)?$/.test(s)) return null;
  const num = Number(s);
  if (!Number.isFinite(num)) return null;

  let effective: "s" | "ms" | "us";
  if (unit === "auto") {
    const abs = Math.abs(num);
    if (abs >= 1e14) effective = "us";
    else if (abs >= 1e11) effective = "ms";
    else effective = "s";
  } else {
    effective = unit;
  }

  const ms =
    effective === "s" ? num * 1000 : effective === "ms" ? num : Math.trunc(num / 1000);
  if (!Number.isFinite(ms) || Math.abs(ms) > 8.64e15) return null;
  return { ms, detected: effective };
}

function parseFlexibleTime(input: string): Date | null {
  const s = input.trim();
  if (!s) return null;
  if (/^-?\d+(\.\d+)?$/.test(s)) {
    const parsed = detectUnixMs(s, "auto");
    return parsed ? new Date(parsed.ms) : null;
  }
  const d = new Date(s);
  return Number.isNaN(d.getTime()) ? null : d;
}

function formatInTimezone(date: Date, timeZone: string): { formatted: string; offset: string } {
  try {
    const { full, offset: offsetFmt } = getTimezoneFormatters(timeZone);
    const formatted = full.format(date);
    const offsetParts = offsetFmt.formatToParts(date);
    const offset = offsetParts.find((p) => p.type === "timeZoneName")?.value ?? "";
    return { formatted, offset };
  } catch {
    return { formatted: date.toISOString(), offset: "UTC" };
  }
}

function useVisibleClock(intervalMs: number, paused: boolean): number {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (paused) return;
    let timer: ReturnType<typeof setInterval> | null = null;

    const start = () => {
      if (timer !== null) return;
      setNowMs(Date.now());
      timer = setInterval(() => setNowMs(Date.now()), intervalMs);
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
  }, [intervalMs, paused]);

  return nowMs;
}

const LiveClockStrip = React.memo(function LiveClockStrip({ paused }: { paused: boolean }) {
  const nowMs = useVisibleClock(200, paused);
  const nowSec = Math.floor(nowMs / 1000);
  const isoStr = new Date(nowMs).toISOString();

  return (
    <div className="shrink-0 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2.5 [box-shadow:var(--card-shadow)]">
      <div className="grid grid-cols-1 gap-2.5 md:grid-cols-[1fr_1fr_1.35fr]">
        {[
          { label: "Unix 秒 (s)", value: String(nowSec) },
          { label: "Unix 毫秒 (ms)", value: String(nowMs) },
          { label: "ISO 8601 (UTC)", value: isoStr },
        ].map((item) => (
          <div
            key={item.label}
            className="flex flex-col justify-between gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
          >
            <div className="flex items-center justify-between gap-2">
              <p className="text-[11px] font-medium text-[var(--text-muted)]">{item.label}</p>
              <CopyButton text={item.value} size="xs" />
            </div>
            <p className="whitespace-nowrap font-mono text-[13.5px] font-semibold tabular-nums text-[var(--text-primary)]">
              {item.value}
            </p>
          </div>
        ))}
      </div>
    </div>
  );
});

const RelativeDiffBadge = React.memo(function RelativeDiffBadge({
  targetMs,
  paused,
}: {
  targetMs: number;
  paused: boolean;
}) {
  const nowMs = useVisibleClock(1000, paused);
  return <Badge tone="neutral">{formatRelativeDiff(targetMs, nowMs)}</Badge>;
});

const StaticTimezoneTableBody = React.memo(function StaticTimezoneTableBody({
  date,
}: {
  date: Date;
}) {
  const timestamp = date.getTime();
  const rows = useMemo(() => {
    const d = new Date(timestamp);
    return TIMEZONES.map((item) => ({
      ...item,
      ...formatInTimezone(d, item.tz),
    }));
  }, [timestamp]);

  return (
    <tbody className="divide-y divide-[var(--border-subtle)]">
      {rows.map((row, idx) => (
        <tr key={`${row.label}-${idx}`} className="transition-colors hover:bg-[var(--bg-hover-soft)]">
          <td className="py-2.5 pr-2.5 font-medium whitespace-nowrap text-[var(--text-primary)]">
            {row.label}
          </td>
          <td className="py-2.5 pr-2.5 font-mono text-[11.5px] text-[var(--text-secondary)]">
            {row.tz}
          </td>
          <td className="py-2.5 pr-2.5">
            <Badge tone="neutral">{row.offset}</Badge>
          </td>
          <td className="py-2.5 pr-2.5 font-mono whitespace-nowrap tabular-nums text-[var(--text-primary)]">
            {row.formatted}
          </td>
          <td className="py-2.5 text-right">
            <CopyButton text={row.formatted} size="xs" />
          </td>
        </tr>
      ))}
    </tbody>
  );
});

const LiveTimezoneTableBody = React.memo(function LiveTimezoneTableBody({
  paused,
}: {
  paused: boolean;
}) {
  const nowMs = useVisibleClock(1000, paused);
  const nowSecMs = Math.floor(nowMs / 1000) * 1000;
  const date = useMemo(() => new Date(nowSecMs), [nowSecMs]);
  return <StaticTimezoneTableBody date={date} />;
});

function formatRelativeDiff(targetMs: number, nowMs: number): string {
  const diffSec = Math.round((targetMs - nowMs) / 1000);
  const abs = Math.abs(diffSec);
  const suffix = diffSec >= 0 ? "后" : "前";
  if (abs < 5) return "就是现在";
  if (abs < 60) return `${abs} 秒${suffix}`;
  const min = Math.floor(abs / 60);
  if (min < 60) return `${min} 分钟${suffix}`;
  const hour = Math.floor(min / 60);
  if (hour < 24) return `${hour} 小时 ${min % 60} 分钟${suffix}`;
  const day = Math.floor(hour / 24);
  if (day < 365) return `${day} 天 ${hour % 24} 小时${suffix}`;
  const year = Math.floor(day / 365);
  return `${year} 年 ${day % 365} 天${suffix}`;
}

export default function TimestampTool() {
  const [paused, setPaused] = useState(false);

  // Unix -> Date
  const [unixInput, setUnixInput] = useState(() => String(Math.floor(Date.now() / 1000)));
  const [unixUnit, setUnixUnit] = useState<UnixUnit>("auto");

  // Date -> Unix
  const [dateInput, setDateInput] = useState(() => toDateTimeLocalValue(new Date()));
  const [isoInput, setIsoInput] = useState(() => new Date().toISOString());

  // Timezone table source
  const [tzSource, setTzSource] = useState<"live" | "converted">("live");

  // Date difference calculator
  const [diffA, setDiffA] = useState(() => toDateTimeLocalValue(new Date()));
  const [diffB, setDiffB] = useState(() =>
    toDateTimeLocalValue(new Date(Date.now() + 86400 * 1000 * 7 + 3661 * 1000)),
  );

  const unixResult = useMemo(() => {
    const parsed = detectUnixMs(unixInput, unixUnit);
    if (!parsed) return null;
    const date = new Date(parsed.ms);
    if (Number.isNaN(date.getTime())) return null;
    return { ...parsed, date };
  }, [unixInput, unixUnit]);

  const dateToUnixResult = useMemo(() => {
    const d = parseFlexibleTime(isoInput);
    if (!d) return null;
    return {
      date: d,
      s: Math.floor(d.getTime() / 1000),
      ms: d.getTime(),
      us: d.getTime() * 1000,
    };
  }, [isoInput]);

  const diffResult = useMemo(() => {
    const a = parseFlexibleTime(diffA);
    const b = parseFlexibleTime(diffB);
    if (!a || !b) return null;
    const rawMs = b.getTime() - a.getTime();
    const absMs = Math.abs(rawMs);
    const totalSec = Math.floor(absMs / 1000);
    const days = Math.floor(totalSec / 86400);
    const hours = Math.floor((totalSec % 86400) / 3600);
    const minutes = Math.floor((totalSec % 3600) / 60);
    const seconds = totalSec % 60;
    const msRem = absMs % 1000;
    return {
      sign: rawMs < 0 ? "-" : "",
      rawMs,
      absMs,
      days,
      hours,
      minutes,
      seconds,
      msRem,
      totalDays: absMs / 86400000,
      totalHours: absMs / 3600000,
      totalMinutes: absMs / 60000,
      totalSeconds: absMs / 1000,
    };
  }, [diffA, diffB]);

  return (
    <ToolShell
      title="时间戳转换"
      description="实时 Unix 时钟、秒/毫秒/微秒互转、多时区对照表与日期差值计算"
      fullHeight
      badge={<Badge tone={paused ? "amber" : "green"}>{paused ? "已暂停" : "实时跳动"}</Badge>}
      actions={
        <Button size="sm" onClick={() => setPaused((p) => !p)}>
          {paused ? <Play className="h-3.5 w-3.5" /> : <Pause className="h-3.5 w-3.5" />}
          {paused ? "恢复计时" : "暂停时钟"}
        </Button>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3.5 overflow-hidden">
        {/* Compact live clock strip (isolated timer state) */}
        <LiveClockStrip paused={paused} />

        {/* Full-height Left converters/diff + Right timezone table */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[minmax(0,1fr)_minmax(0,1.05fr)]">
          {/* Left: scrollable Unix <-> Date + Date Diff */}
          <div className="min-h-0 space-y-3.5 overflow-y-auto pr-0.5">
            <SectionCard
              title="Unix 时间戳 → 日期时间"
              extra={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => setUnixInput(String(Math.floor(Date.now() / 1000)))}
                >
                  <RefreshCw className="h-3 w-3" />
                  当前秒
                </Button>
              }
            >
              <div className="flex gap-2">
                <input
                  type="text"
                  value={unixInput}
                  onChange={(e) => setUnixInput(e.target.value)}
                  placeholder="输入秒 / 毫秒 / 微秒时间戳..."
                  className="h-9 min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[13px] tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
                <select
                  value={unixUnit}
                  onChange={(e) => setUnixUnit(e.target.value as UnixUnit)}
                  className="h-9 shrink-0 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-2.5 pr-8 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                >
                  <option value="auto">自动识别</option>
                  <option value="s">秒 (s)</option>
                  <option value="ms">毫秒 (ms)</option>
                  <option value="us">微秒 (µs)</option>
                </select>
              </div>

              {unixResult ? (
                <div className="mt-3 space-y-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <Badge tone="blue">
                      单位:{" "}
                      {unixResult.detected === "s"
                        ? "秒 (10位)"
                        : unixResult.detected === "ms"
                          ? "毫秒 (13位)"
                          : "微秒 (16位)"}
                    </Badge>
                    <RelativeDiffBadge targetMs={unixResult.ms} paused={paused} />
                  </div>
                  {[
                    {
                      k: "本地时间",
                      v: unixResult.date.toLocaleString("zh-CN", { hour12: false }),
                    },
                    { k: "ISO 8601 (UTC)", v: unixResult.date.toISOString() },
                    { k: "RFC 2822 / GMT", v: unixResult.date.toUTCString() },
                  ].map((row) => (
                    <div
                      key={row.k}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                    >
                      <span className="shrink-0 text-[11.5px] text-[var(--text-muted)]">{row.k}</span>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-[12px] text-[var(--text-primary)]">
                          {row.v}
                        </span>
                        <CopyButton text={row.v} size="xs" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-[12px] text-rose-500">请输入有效的数字时间戳</p>
              )}
            </SectionCard>

            <SectionCard
              title="日期 / ISO → Unix 时间戳"
              extra={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    const d = new Date();
                    setDateInput(toDateTimeLocalValue(d));
                    setIsoInput(d.toISOString());
                  }}
                >
                  <RefreshCw className="h-3 w-3" />
                  当前时间
                </Button>
              }
            >
              <div className="space-y-2">
                <input
                  type="datetime-local"
                  step={1}
                  value={dateInput}
                  onChange={(e) => {
                    setDateInput(e.target.value);
                    const d = new Date(e.target.value);
                    if (!Number.isNaN(d.getTime())) setIsoInput(d.toISOString());
                  }}
                  className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
                <input
                  type="text"
                  value={isoInput}
                  onChange={(e) => {
                    setIsoInput(e.target.value);
                    const d = parseFlexibleTime(e.target.value);
                    if (d) setDateInput(toDateTimeLocalValue(d));
                  }}
                  placeholder="或直接输入 ISO 8601 / RFC 2822 字符串..."
                  className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </div>

              {dateToUnixResult ? (
                <div className="mt-3 space-y-2">
                  {[
                    { k: "Unix 秒 (s)", v: String(dateToUnixResult.s) },
                    { k: "Unix 毫秒 (ms)", v: String(dateToUnixResult.ms) },
                    { k: "Unix 微秒 (µs)", v: String(dateToUnixResult.us) },
                  ].map((row) => (
                    <div
                      key={row.k}
                      className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                    >
                      <span className="shrink-0 text-[11.5px] text-[var(--text-muted)]">{row.k}</span>
                      <div className="flex min-w-0 items-center gap-2">
                        <span className="truncate font-mono text-[12.5px] font-medium tabular-nums text-[var(--text-primary)]">
                          {row.v}
                        </span>
                        <CopyButton text={row.v} size="xs" />
                      </div>
                    </div>
                  ))}
                </div>
              ) : (
                <p className="mt-3 text-[12px] text-rose-500">无法解析该日期字符串</p>
              )}
            </SectionCard>

            <SectionCard
              title="日期 / 时间戳差值计算"
              extra={
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setDiffA(diffB);
                    setDiffB(diffA);
                  }}
                >
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                  交换起止
                </Button>
              }
            >
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    起始时间（ISO 或 Unix）
                  </label>
                  <input
                    type="text"
                    value={diffA}
                    onChange={(e) => setDiffA(e.target.value)}
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                    结束时间（ISO 或 Unix）
                  </label>
                  <input
                    type="text"
                    value={diffB}
                    onChange={(e) => setDiffB(e.target.value)}
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  />
                </div>
              </div>

              {diffResult ? (
                <div className="mt-3 space-y-2.5">
                  <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2.5">
                    <span className="font-mono text-[14px] font-semibold text-[var(--text-primary)]">
                      {diffResult.sign}
                      {diffResult.days} 天 {diffResult.hours} 小时 {diffResult.minutes} 分{" "}
                      {diffResult.seconds} 秒
                      {diffResult.msRem > 0 ? ` ${diffResult.msRem} 毫秒` : ""}
                    </span>
                    <CopyButton
                      text={`${diffResult.sign}${diffResult.days} 天 ${diffResult.hours} 小时 ${diffResult.minutes} 分 ${diffResult.seconds} 秒`}
                      size="xs"
                    />
                  </div>
                  <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 xl:grid-cols-5">
                    {[
                      { label: "总天数", v: diffResult.totalDays.toFixed(2) },
                      { label: "总小时", v: diffResult.totalHours.toFixed(2) },
                      { label: "总分钟", v: diffResult.totalMinutes.toFixed(1) },
                      { label: "总秒数", v: String(Math.round(diffResult.totalSeconds)) },
                      { label: "总毫秒 (ms)", v: String(diffResult.rawMs) },
                    ].map((c) => (
                      <div
                        key={c.label}
                        className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-2"
                      >
                        <p className="text-[10.5px] text-[var(--text-muted)]">{c.label}</p>
                        <p className="truncate font-mono text-[12px] font-medium tabular-nums text-[var(--text-primary)]">
                          {c.v}
                        </p>
                      </div>
                    ))}
                  </div>
                </div>
              ) : (
                <p className="mt-2.5 text-[12px] text-rose-500">请输入有效的起止时间或时间戳</p>
              )}
            </SectionCard>
          </div>

          {/* Right: Full-height multi-timezone comparison */}
          <SectionCard
            title="多时区对照表"
            className="flex h-full min-h-0 flex-col"
            bodyClassName="min-h-0 flex-1 overflow-y-auto"
            extra={
              <SegmentedControl<"live" | "converted">
                size="xs"
                value={tzSource}
                onChange={setTzSource}
                ariaLabel="时区基准来源"
                options={[
                  { value: "live", label: "当前时钟" },
                  { value: "converted", label: "左侧时间戳" },
                ]}
              />
            }
          >
            <div className="overflow-x-auto">
              <table className="w-full text-left text-[12px]">
                <thead>
                  <tr className="border-b border-[var(--border-subtle)] text-[11px] text-[var(--text-muted)]">
                    <th className="py-2 pr-2.5 font-medium">地区</th>
                    <th className="py-2 pr-2.5 font-medium">IANA 时区</th>
                    <th className="py-2 pr-2.5 font-medium">偏移</th>
                    <th className="py-2 pr-2.5 font-medium">时间</th>
                    <th className="py-2 text-right font-medium">操作</th>
                  </tr>
                </thead>
                {tzSource === "converted" && unixResult ? (
                  <StaticTimezoneTableBody date={unixResult.date} />
                ) : (
                  <LiveTimezoneTableBody paused={paused} />
                )}
              </table>
            </div>
          </SectionCard>
        </div>
      </div>
    </ToolShell>
  );
}
