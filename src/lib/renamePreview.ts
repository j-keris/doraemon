import type { FileEntryInfo } from "@/types/tools";

export type SeqMode = "prefix" | "suffix" | "replace";

export type CaseMode = "none" | "lower" | "upper" | "title" | "kebab" | "snake";

export interface RenameRule {
  prefix: string;
  suffix: string;
  find: string;
  replace: string;
  useRegex: boolean;
  caseSensitive: boolean;
  replaceAll: boolean;
  seqEnabled: boolean;
  seqMode: SeqMode;
  seqStart: number;
  seqStep: number;
  seqPad: number;
  seqSeparator: string;
  caseMode: CaseMode;
  extOverride: string;
}

export const DEFAULT_RENAME_RULE: RenameRule = {
  prefix: "",
  suffix: "",
  find: "",
  replace: "",
  useRegex: false,
  caseSensitive: false,
  replaceAll: true,
  seqEnabled: false,
  seqMode: "suffix",
  seqStart: 1,
  seqStep: 1,
  seqPad: 3,
  seqSeparator: "_",
  caseMode: "none",
  extOverride: "",
};

export interface RenamePreviewRow {
  entry: FileEntryInfo;
  newName: string;
  newPath: string;
  changed: boolean;
  conflict: boolean;
  error: string | null;
}

export interface RenamePreviewResult {
  rows: RenamePreviewRow[];
  regexError: string | null;
  totalCount: number;
  changedCount: number;
  conflictCount: number;
  errorCount: number;
}

const INVALID_FILENAME_CHAR = /[\\/\0]/;
const MAX_FILENAME_BYTES = 255;
const UTF8_ENCODER = new TextEncoder();

function escapeRegExp(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function splitWords(input: string): string[] {
  const spaced = input
    .replace(/([\p{Ll}\p{Nd}])(\p{Lu})/gu, "$1 $2")
    .replace(/(\p{Lu}+)(\p{Lu}\p{Ll})/gu, "$1 $2")
    .replace(/[\s_\-.]+/g, " ")
    .trim();
  if (!spaced) return [];
  return spaced.split(" ").filter(Boolean);
}

export function transformCase(input: string, mode: CaseMode): string {
  if (!input || mode === "none") return input;
  switch (mode) {
    case "lower":
      return input.toLowerCase();
    case "upper":
      return input.toUpperCase();
    case "title":
      return input
        .toLowerCase()
        .replace(/(^|[\s_\-.]+)(\p{L})/gu, (_, sep: string, ch: string) => sep + ch.toUpperCase());
    case "kebab":
      return splitWords(input)
        .map((w) => w.toLowerCase())
        .join("-");
    case "snake":
      return splitWords(input)
        .map((w) => w.toLowerCase())
        .join("_");
    default:
      return input;
  }
}

function formatSeq(index: number, rule: RenameRule): string {
  const start = Number.isFinite(rule.seqStart) ? Math.trunc(rule.seqStart) : 1;
  const step = Number.isFinite(rule.seqStep) ? Math.trunc(rule.seqStep) : 1;
  const pad = Math.max(0, Math.min(12, Math.trunc(Number.isFinite(rule.seqPad) ? rule.seqPad : 0)));
  const value = start + index * step;
  const abs = String(Math.abs(value)).padStart(pad, "0");
  return value < 0 ? `-${abs}` : abs;
}

function joinDirAndName(dir: string, name: string): string {
  if (!dir) return name;
  const usesBackslash = dir.includes("\\") && !dir.includes("/");
  const sep = usesBackslash ? "\\" : "/";
  if (dir === "/" || /^[A-Za-z]:\\$/.test(dir)) {
    return `${dir}${name}`;
  }
  const trimmed = dir.replace(/[\\/]+$/, "");
  return `${trimmed}${sep}${name}`;
}

export function computeRenamePreview(
  entries: FileEntryInfo[],
  rule: RenameRule,
  precomputedStems?: readonly string[],
): RenamePreviewResult {
  let matcher: RegExp | null = null;
  let regexError: string | null = null;

  if (!precomputedStems && rule.find.length > 0) {
    const flags = `${rule.replaceAll ? "g" : ""}${rule.caseSensitive ? "" : "i"}`;
    if (rule.useRegex) {
      try {
        matcher = new RegExp(rule.find, flags);
      } catch (err) {
        regexError = err instanceof Error ? err.message : String(err);
      }
    } else {
      matcher = new RegExp(escapeRegExp(rule.find), flags);
    }
  }

  if (regexError) {
    const rows: RenamePreviewRow[] = entries.map((entry) => ({
      entry,
      newName: entry.name,
      newPath: entry.path,
      changed: false,
      conflict: false,
      error: `正则表达式无效: ${regexError}`,
    }));
    return {
      rows,
      regexError,
      totalCount: entries.length,
      changedCount: 0,
      conflictCount: 0,
      errorCount: entries.length,
    };
  }

  const extOverrideRaw = rule.extOverride.trim();
  const hasExtOverride = extOverrideRaw.length > 0;
  const extOverrideInvalid = hasExtOverride && INVALID_FILENAME_CHAR.test(extOverrideRaw);
  const normalizedExtOverride = extOverrideRaw.replace(/^\.+/, "");

  const rows: RenamePreviewRow[] = entries.map((entry, index) => {
    const origExt = entry.ext.replace(/^\.+/, "");
    let stem = entry.stem;

    if (precomputedStems) {
      stem = precomputedStems[index] ?? entry.stem;
    } else if (matcher) {
      stem = rule.useRegex
        ? stem.replace(matcher, rule.replace)
        : stem.replace(matcher, () => rule.replace);
    }

    stem = transformCase(stem, rule.caseMode);

    if (rule.seqEnabled) {
      const seq = formatSeq(index, rule);
      const sep = rule.seqSeparator;
      if (rule.seqMode === "replace") {
        stem = `${rule.prefix}${seq}${rule.suffix}`;
      } else {
        const aff = `${rule.prefix}${stem}${rule.suffix}`;
        if (rule.seqMode === "prefix") {
          stem = aff ? `${seq}${sep}${aff}` : seq;
        } else {
          stem = aff ? `${aff}${sep}${seq}` : seq;
        }
      }
    } else {
      stem = `${rule.prefix}${stem}${rule.suffix}`;
    }

    const finalExt = hasExtOverride ? normalizedExtOverride : origExt;
    const newName = finalExt ? `${stem}.${finalExt}` : stem;
    const newPath = joinDirAndName(entry.dir, newName);

    let error: string | null = null;
    if (extOverrideInvalid || INVALID_FILENAME_CHAR.test(newName)) {
      error = "文件名包含非法字符（/、\\ 或空字节）";
    } else if (newName.length === 0 || newName === "." || newName === "..") {
      error = "文件名不能为空或为 . / ..";
    } else if (stem.length === 0 && entry.stem.length > 0) {
      error = "文件名主体不能为空";
    } else if (UTF8_ENCODER.encode(newName).length > MAX_FILENAME_BYTES) {
      error = "文件名超过 255 字节上限";
    }

    return {
      entry,
      newName,
      newPath,
      changed: newName !== entry.name,
      conflict: false,
      error,
    };
  });

  // Detect duplicate target paths (case-folded so macOS/Windows case-insensitive FS collisions are caught,
  // while still allowing a single file to perform a case-only rename such as foo.png -> FOO.png).
  const targetCounts = new Map<string, number>();
  for (const row of rows) {
    if (row.error) continue;
    const key = row.newPath.toLowerCase();
    targetCounts.set(key, (targetCounts.get(key) ?? 0) + 1);
  }

  let changedCount = 0;
  let conflictCount = 0;
  let errorCount = 0;

  for (const row of rows) {
    if (!row.error) {
      const key = row.newPath.toLowerCase();
      if ((targetCounts.get(key) ?? 0) > 1) {
        row.conflict = true;
        row.error = "目标文件名与其他文件冲突";
      }
    }
    if (row.changed) changedCount += 1;
    if (row.conflict) conflictCount += 1;
    if (row.error) errorCount += 1;
  }

  return {
    rows,
    regexError: null,
    totalCount: rows.length,
    changedCount,
    conflictCount,
    errorCount,
  };
}

/** Build a FileEntryInfo from a raw file path (used when picking individual files). */
export function pathToFileEntry(filePath: string, size = 0): FileEntryInfo {
  const usesBackslash = filePath.includes("\\") && !filePath.includes("/");
  const lastSep = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  const dir =
    lastSep < 0
      ? ""
      : lastSep === 0
        ? "/"
        : usesBackslash && lastSep === 2 && filePath[1] === ":"
          ? filePath.slice(0, 3)
          : filePath.slice(0, lastSep);
  const name = lastSep < 0 ? filePath : filePath.slice(lastSep + 1);
  const dotIdx = name.lastIndexOf(".");
  // Treat dotfiles like ".gitignore" as extensionless stems.
  const hasExt = dotIdx > 0 && dotIdx < name.length - 1;
  const stem = hasExt ? name.slice(0, dotIdx) : name;
  const ext = hasExt ? name.slice(dotIdx + 1) : "";
  return { path: filePath, dir, name, stem, ext, size };
}
