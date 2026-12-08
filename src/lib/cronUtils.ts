// Pure 5-field and 6-field (with seconds) Cron parser, Chinese describer & scheduler

export interface CronField {
  raw: string;
  values: number[];
  isWildcard: boolean;
}

export interface CronFields {
  second: CronField;
  minute: CronField;
  hour: CronField;
  dayOfMonth: CronField;
  month: CronField;
  dayOfWeek: CronField;
}

export type CronParseResult =
  | {
      valid: true;
      hasSeconds: boolean;
      rawFields: string[];
      fields: CronFields;
    }
  | {
      valid: false;
      hasSeconds: boolean;
      fields: null;
      error: string;
    };

export interface CronPreset {
  label: string;
  expr: string;
  hasSeconds: boolean;
  note: string;
}

export const CRON_PRESETS: CronPreset[] = [
  { label: "每分钟", expr: "* * * * *", hasSeconds: false, note: "每 1 分钟触发" },
  { label: "每 5 分钟", expr: "*/5 * * * *", hasSeconds: false, note: "00, 05, 10..." },
  { label: "每 15 分钟", expr: "*/15 * * * *", hasSeconds: false, note: "每刻钟" },
  { label: "每 30 分钟", expr: "*/30 * * * *", hasSeconds: false, note: "整点与半点" },
  { label: "每小时整点", expr: "0 * * * *", hasSeconds: false, note: "xx:00" },
  { label: "每天零点", expr: "0 0 * * *", hasSeconds: false, note: "00:00" },
  { label: "每天 09:00", expr: "0 9 * * *", hasSeconds: false, note: "早间提醒" },
  { label: "工作日 09:30", expr: "30 9 * * 1-5", hasSeconds: false, note: "周一至周五" },
  { label: "每周一 09:00", expr: "0 9 * * MON", hasSeconds: false, note: "周报/例会" },
  { label: "每月 1 日零点", expr: "0 0 1 * *", hasSeconds: false, note: "月度任务" },
  { label: "每年 1 月 1 日", expr: "0 0 1 1 *", hasSeconds: false, note: "年度任务" },
  { label: "每 10 秒 (6位)", expr: "*/10 * * * * *", hasSeconds: true, note: "含秒字段" },
  { label: "每 30 秒 (6位)", expr: "*/30 * * * * *", hasSeconds: true, note: "含秒字段" },
];

const MONTH_NAMES: Record<string, number> = {
  JAN: 1,
  FEB: 2,
  MAR: 3,
  APR: 4,
  MAY: 5,
  JUN: 6,
  JUL: 7,
  AUG: 8,
  SEP: 9,
  OCT: 10,
  NOV: 11,
  DEC: 12,
};

const DOW_NAMES: Record<string, number> = {
  SUN: 0,
  MON: 1,
  TUE: 2,
  WED: 3,
  THU: 4,
  FRI: 5,
  SAT: 6,
};

const DOW_ZH = ["周日", "周一", "周二", "周三", "周四", "周五", "周六"];

interface FieldSpec {
  label: string;
  min: number;
  max: number;
  allowQuestion?: boolean;
  isDow?: boolean;
  names?: Record<string, number>;
}

const SECOND_SPEC: FieldSpec = { label: "秒", min: 0, max: 59 };
const MINUTE_SPEC: FieldSpec = { label: "分", min: 0, max: 59 };
const HOUR_SPEC: FieldSpec = { label: "时", min: 0, max: 23 };
const DOM_SPEC: FieldSpec = { label: "日", min: 1, max: 31, allowQuestion: true };
const MONTH_SPEC: FieldSpec = { label: "月", min: 1, max: 12, names: MONTH_NAMES };
const DOW_SPEC: FieldSpec = {
  label: "周",
  min: 0,
  max: 7,
  allowQuestion: true,
  isDow: true,
  names: DOW_NAMES,
};

function parseAtom(raw: string, spec: FieldSpec): number | null {
  const upper = raw.toUpperCase();
  if (spec.names && upper in spec.names) {
    return spec.names[upper];
  }
  if (!/^\d+$/.test(upper)) return null;
  const num = Number(upper);
  if (num < spec.min || num > spec.max) return null;
  return num;
}

function parseField(raw: string, spec: FieldSpec): { ok: true; field: CronField } | { ok: false; error: string } {
  const trimmed = raw.trim();
  if (!trimmed) {
    return { ok: false, error: `${spec.label}字段为空` };
  }

  if (trimmed === "*" || (spec.allowQuestion && trimmed === "?")) {
    const maxVal = spec.isDow ? 6 : spec.max;
    const values: number[] = [];
    for (let v = spec.min; v <= maxVal; v += 1) values.push(v);
    return { ok: true, field: { raw: trimmed, values, isWildcard: true } };
  }

  const out = new Set<number>();
  const parts = trimmed.split(",");
  for (const part of parts) {
    if (!part) {
      return { ok: false, error: `${spec.label}字段包含空的列表项 '${trimmed}'` };
    }
    const stepSplit = part.split("/");
    if (stepSplit.length > 2) {
      return { ok: false, error: `${spec.label}字段步长语法错误 '${part}'` };
    }

    const base = stepSplit[0];
    let step = 1;
    if (stepSplit.length === 2) {
      if (!/^\d+$/.test(stepSplit[1]) || Number(stepSplit[1]) <= 0) {
        return { ok: false, error: `${spec.label}字段步长必须为正整数 '${part}'` };
      }
      step = Number(stepSplit[1]);
    }

    const upperBound = spec.isDow ? 6 : spec.max;

    if (base === "*" || (spec.allowQuestion && base === "?")) {
      for (let v = spec.min; v <= upperBound; v += step) out.add(v);
      continue;
    }

    const rangeSplit = base.split("-");
    if (rangeSplit.length > 2) {
      return { ok: false, error: `${spec.label}字段范围语法错误 '${part}'` };
    }

    if (rangeSplit.length === 1) {
      const start = parseAtom(rangeSplit[0], spec);
      if (start === null) {
        return { ok: false, error: `${spec.label}字段值 '${rangeSplit[0]}' 超出范围或无效` };
      }
      if (stepSplit.length === 2) {
        const normalizedStart = spec.isDow && start === 7 ? 0 : start;
        for (let v = normalizedStart; v <= upperBound; v += step) out.add(v);
      } else {
        out.add(spec.isDow && start === 7 ? 0 : start);
      }
      continue;
    }

    const startRaw = parseAtom(rangeSplit[0], spec);
    const endRaw = parseAtom(rangeSplit[1], spec);
    if (startRaw === null || endRaw === null) {
      return { ok: false, error: `${spec.label}字段范围 '${base}' 无效` };
    }

    if (spec.isDow) {
      // Normalize 7 -> 0 for both endpoints so 7-7 matches only Sunday ([0]),
      // while supporting wrap-around ranges like 5-7 (FRI-SUN -> 5,6,0) and 6-1 (SAT-MON -> 6,0,1)
      const start = startRaw === 7 ? 0 : startRaw;
      const end = endRaw === 7 ? 0 : endRaw;
      if (start <= end) {
        for (let v = start; v <= end; v += step) {
          out.add(v);
        }
      } else {
        const wrappedEnd = end + 7;
        for (let v = start; v <= wrappedEnd; v += step) {
          out.add(v % 7);
        }
      }
    } else {
      if (startRaw > endRaw) {
        return { ok: false, error: `${spec.label}字段范围起点不能大于终点 '${base}'` };
      }
      for (let v = startRaw; v <= endRaw; v += step) {
        out.add(v);
      }
    }
  }

  const values = Array.from(out).sort((a, b) => a - b);
  if (values.length === 0) {
    return { ok: false, error: `${spec.label}字段未匹配任何有效值` };
  }

  return { ok: true, field: { raw: trimmed, values, isWildcard: false } };
}

export function parseCron(expr: string): CronParseResult {
  const parts = expr.trim().split(/\s+/).filter(Boolean);
  if (parts.length !== 5 && parts.length !== 6) {
    return {
      valid: false,
      hasSeconds: parts.length === 6,
      fields: null,
      error: `Cron 表达式需要 5 位（分 时 日 月 周）或 6 位（秒 分 时 日 月 周），当前为 ${parts.length} 位`,
    };
  }

  const hasSeconds = parts.length === 6;
  const secRes: { ok: true; field: CronField } | { ok: false; error: string } = hasSeconds
    ? parseField(parts[0], SECOND_SPEC)
    : { ok: true, field: { raw: "0", values: [0], isWildcard: false } };
  if (!secRes.ok) return { valid: false, hasSeconds, fields: null, error: secRes.error };

  const offset = hasSeconds ? 1 : 0;
  const minRes = parseField(parts[offset], MINUTE_SPEC);
  if (!minRes.ok) return { valid: false, hasSeconds, fields: null, error: minRes.error };

  const hourRes = parseField(parts[offset + 1], HOUR_SPEC);
  if (!hourRes.ok) return { valid: false, hasSeconds, fields: null, error: hourRes.error };

  const domRes = parseField(parts[offset + 2], DOM_SPEC);
  if (!domRes.ok) return { valid: false, hasSeconds, fields: null, error: domRes.error };

  const monRes = parseField(parts[offset + 3], MONTH_SPEC);
  if (!monRes.ok) return { valid: false, hasSeconds, fields: null, error: monRes.error };

  const dowRes = parseField(parts[offset + 4], DOW_SPEC);
  if (!dowRes.ok) return { valid: false, hasSeconds, fields: null, error: dowRes.error };

  return {
    valid: true,
    hasSeconds,
    rawFields: parts,
    fields: {
      second: secRes.field,
      minute: minRes.field,
      hour: hourRes.field,
      dayOfMonth: domRes.field,
      month: monRes.field,
      dayOfWeek: dowRes.field,
    },
  };
}

function pad2(n: number): string {
  return String(n).padStart(2, "0");
}

function describeStepOrList(field: CronField, unit: string, formatVal = (v: number) => String(v)): string {
  const stepMatch = field.raw.match(/^\*\/(\d+)$/);
  if (stepMatch) {
    const step = Number(stepMatch[1]);
    return step === 1 ? `每${unit}` : `每 ${step} ${unit}`;
  }
  const rangeStepMatch = field.raw.match(/^(\d+)-(\d+)\/(\d+)$/);
  if (rangeStepMatch) {
    return `${rangeStepMatch[1]}–${rangeStepMatch[2]} ${unit}内每 ${rangeStepMatch[3]} ${unit}`;
  }
  if (field.values.length === 1) {
    return `第 ${formatVal(field.values[0])} ${unit}`;
  }
  // Check contiguous range
  const isContiguous =
    field.values.length >= 3 &&
    field.values.every((v, i) => i === 0 || v === field.values[i - 1] + 1);
  if (isContiguous) {
    return `${formatVal(field.values[0])} 至 ${formatVal(field.values[field.values.length - 1])} ${unit}`;
  }
  return field.values.map(formatVal).join("、") + ` ${unit}`;
}

function describeDow(field: CronField): string {
  const vals = field.values;
  if (vals.length === 7) return "每天";
  if (vals.length === 5 && vals.join(",") === "1,2,3,4,5") return "每个工作日（周一至周五）";
  if (vals.length === 2 && vals.join(",") === "0,6") return "每周末（周六、周日）";
  if (vals.length === 1) return `每${DOW_ZH[vals[0]]}`;
  const isContiguous = vals.length >= 3 && vals.every((v, i) => i === 0 || v === vals[i - 1] + 1);
  if (isContiguous) return `每${DOW_ZH[vals[0]]}至${DOW_ZH[vals[vals.length - 1]]}`;
  return `每${vals.map((v) => DOW_ZH[v]).join("、")}`;
}

export function describeParsedCronZh(parsed: CronParseResult): string {
  if (!parsed.valid) return `无效表达式：${parsed.error}`;

  const { second, minute, hour, dayOfMonth, month, dayOfWeek } = parsed.fields;
  const allDates = dayOfMonth.isWildcard && month.isWildcard && dayOfWeek.isWildcard;

  // Date prefix
  const dateParts: string[] = [];
  if (!month.isWildcard) {
    dateParts.push(`每年 ${describeStepOrList(month, "月")}`);
  }
  if (!dayOfMonth.isWildcard && !dayOfWeek.isWildcard) {
    const joiner = isVixieWildcard(dayOfMonth) || isVixieWildcard(dayOfWeek) ? "且" : "或";
    dateParts.push(`${describeStepOrList(dayOfMonth, "日")}${joiner}${describeDow(dayOfWeek)}`);
  } else if (!dayOfMonth.isWildcard) {
    dateParts.push(month.isWildcard ? `每月 ${describeStepOrList(dayOfMonth, "日")}` : describeStepOrList(dayOfMonth, "日"));
  } else if (!dayOfWeek.isWildcard) {
    dateParts.push(describeDow(dayOfWeek));
  }

  // Exact daily time shortcuts
  const singleSec = !parsed.hasSeconds || second.values.length === 1;
  const singleMin = minute.values.length === 1;
  const singleHour = hour.values.length === 1;

  if (singleHour && singleMin && singleSec) {
    const timeStr = parsed.hasSeconds
      ? `${pad2(hour.values[0])}:${pad2(minute.values[0])}:${pad2(second.values[0])}`
      : `${pad2(hour.values[0])}:${pad2(minute.values[0])}`;
    if (allDates) return `每天 ${timeStr} 执行`;
    return `${dateParts.join(" ")} ${timeStr} 执行`;
  }

  // Common interval shortcuts
  if (allDates) {
    if (parsed.hasSeconds && minute.isWildcard && hour.isWildcard) {
      if (second.isWildcard) return "每秒执行";
      const s = second.raw.match(/^\*\/(\d+)$/);
      if (s) return `每 ${s[1]} 秒执行`;
    }
    if ((!parsed.hasSeconds || (second.values.length === 1 && second.values[0] === 0)) && hour.isWildcard) {
      if (minute.isWildcard) return "每分钟执行";
      const m = minute.raw.match(/^\*\/(\d+)$/);
      if (m) return `每 ${m[1]} 分钟执行`;
      if (singleMin) {
        return minute.values[0] === 0 ? "每小时整点执行" : `每小时第 ${pad2(minute.values[0])} 分执行`;
      }
    }
  }

  // General composition
  const timeParts: string[] = [];
  if (hour.isWildcard) {
    timeParts.push("每小时");
  } else {
    const hStep = hour.raw.match(/^\*\/(\d+)$/);
    timeParts.push(hStep ? `每 ${hStep[1]} 小时` : `${describeStepOrList(hour, "点", pad2)}`);
  }

  if (minute.isWildcard) {
    timeParts.push("每分钟");
  } else if (singleMin && minute.values[0] === 0 && !hour.isWildcard) {
    timeParts.push("整");
  } else {
    timeParts.push(describeStepOrList(minute, "分"));
  }

  if (parsed.hasSeconds) {
    if (second.isWildcard) {
      timeParts.push("每秒");
    } else if (!(singleSec && second.values[0] === 0)) {
      timeParts.push(describeStepOrList(second, "秒"));
    }
  }

  const prefix = dateParts.length > 0 ? `${dateParts.join(" ")} ` : "";
  return `${prefix}${timeParts.join(" ")} 执行`.replace(/\s+/g, " ").trim();
}

export function describeCronZh(expr: string): string {
  return describeParsedCronZh(parseCron(expr));
}

function nextValue(sorted: number[], target: number): number | null {
  for (let i = 0; i < sorted.length; i += 1) {
    if (sorted[i] >= target) return sorted[i];
  }
  return null;
}

function isVixieWildcard(field: CronField): boolean {
  return field.isWildcard || field.raw.startsWith("*") || field.raw.startsWith("?");
}

function matchesDay(date: Date, dom: CronField, dow: CronField): boolean {
  const d = date.getDate();
  const w = date.getDay();
  const domMatch = dom.values.includes(d);
  const dowMatch = dow.values.includes(w);
  // Standard Vixie cron: if either DOM or DOW starts with '*' or '?' (incl. stepped '*/n'),
  // intersect (AND) both restrictions; only when both are explicit do we union (OR).
  if (isVixieWildcard(dom) || isVixieWildcard(dow)) {
    return domMatch && dowMatch;
  }
  return domMatch || dowMatch;
}

export function getNextCronRunsFromParsed(
  parsed: CronParseResult,
  count = 10,
  fromDate: Date = new Date(),
): Date[] {
  if (!parsed.valid || count <= 0) return [];

  const safeCount = Math.min(200, Math.floor(count));
  const { second, minute, hour, dayOfMonth, month, dayOfWeek } = parsed.fields;

  // Quick check for impossible day-of-month across all selected months when AND semantics apply
  if (isVixieWildcard(dayOfWeek) && !dayOfMonth.isWildcard) {
    const maxDaysPerMonth: Record<number, number> = {
      1: 31,
      2: 29,
      3: 31,
      4: 30,
      5: 31,
      6: 30,
      7: 31,
      8: 31,
      9: 30,
      10: 31,
      11: 30,
      12: 31,
    };
    const possible = month.values.some((m) =>
      dayOfMonth.values.some((d) => d <= maxDaysPerMonth[m]),
    );
    if (!possible) return [];
  }

  const results: Date[] = [];
  const cursor = new Date(fromDate.getTime());
  cursor.setMilliseconds(0);
  if (parsed.hasSeconds) {
    cursor.setSeconds(cursor.getSeconds() + 1);
  } else {
    cursor.setSeconds(0);
    cursor.setMinutes(cursor.getMinutes() + 1);
  }

  const maxYear = fromDate.getFullYear() + 12;
  const maxIterations = 25000;

  for (let iter = 0; iter < maxIterations && results.length < safeCount; iter += 1) {
    const y = cursor.getFullYear();
    if (y > maxYear) break;

    const m = cursor.getMonth() + 1;
    const nm = nextValue(month.values, m);
    if (nm === null) {
      cursor.setFullYear(y + 1, month.values[0] - 1, 1);
      cursor.setHours(hour.values[0], minute.values[0], second.values[0], 0);
      continue;
    }
    if (nm !== m) {
      cursor.setMonth(nm - 1, 1);
      cursor.setHours(hour.values[0], minute.values[0], second.values[0], 0);
      continue;
    }

    if (!matchesDay(cursor, dayOfMonth, dayOfWeek)) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(hour.values[0], minute.values[0], second.values[0], 0);
      continue;
    }

    const h = cursor.getHours();
    const nh = nextValue(hour.values, h);
    if (nh === null) {
      cursor.setDate(cursor.getDate() + 1);
      cursor.setHours(hour.values[0], minute.values[0], second.values[0], 0);
      continue;
    }
    if (nh !== h) {
      cursor.setHours(nh, minute.values[0], second.values[0], 0);
      continue;
    }

    const min = cursor.getMinutes();
    const nmin = nextValue(minute.values, min);
    if (nmin === null) {
      cursor.setHours(h + 1, minute.values[0], second.values[0], 0);
      continue;
    }
    if (nmin !== min) {
      cursor.setMinutes(nmin, second.values[0], 0);
      continue;
    }

    const sec = cursor.getSeconds();
    const nsec = nextValue(second.values, sec);
    if (nsec === null) {
      cursor.setMinutes(min + 1, second.values[0], 0);
      continue;
    }
    if (nsec !== sec) {
      cursor.setSeconds(nsec, 0);
      continue;
    }

    results.push(new Date(cursor.getTime()));
    if (parsed.hasSeconds) {
      cursor.setSeconds(cursor.getSeconds() + 1);
    } else {
      cursor.setMinutes(cursor.getMinutes() + 1, 0, 0);
    }
  }

  return results;
}

export function getNextCronRuns(
  expr: string,
  count = 10,
  fromDate: Date = new Date(),
): Date[] {
  return getNextCronRunsFromParsed(parseCron(expr), count, fromDate);
}
