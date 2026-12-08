import type { ClipboardItem } from "@/types/tools";

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });

export type DisplayClipKind = "text" | "code" | "link" | "color" | "image" | "file";

export const KIND_LABELS: Record<DisplayClipKind, string> = {
  text: "纯文本",
  code: "代码",
  link: "链接",
  color: "颜色",
  image: "图片",
  file: "文件",
};

export interface KindBadgeStyle {
  label: string;
  bgLight: string;
  textLight: string;
  bgDark: string;
  textDark: string;
}

const TEXT_BADGE_STYLE: KindBadgeStyle = {
  label: "文本",
  bgLight: "rgba(16, 185, 129, 0.13)",
  textLight: "#047857",
  bgDark: "rgba(16, 185, 129, 0.20)",
  textDark: "#6EE7B7",
};

export const KIND_BADGE_STYLES: Record<DisplayClipKind, KindBadgeStyle> = {
  text: TEXT_BADGE_STYLE,
  code: TEXT_BADGE_STYLE,
  link: {
    label: "链接",
    bgLight: "rgba(65, 124, 221, 0.13)",
    textLight: "#2B59A8",
    bgDark: "rgba(65, 124, 221, 0.22)",
    textDark: "#7CA8F0",
  },
  color: {
    label: "颜色",
    bgLight: "rgba(244, 63, 94, 0.12)",
    textLight: "#BE123C",
    bgDark: "rgba(244, 63, 94, 0.20)",
    textDark: "#FDA4AF",
  },
  image: {
    label: "图片",
    bgLight: "rgba(245, 158, 11, 0.15)",
    textLight: "#B45309",
    bgDark: "rgba(245, 158, 11, 0.20)",
    textDark: "#FCD34D",
  },
  file: {
    label: "文件",
    bgLight: "rgba(139, 92, 246, 0.12)",
    textLight: "#6D28D9",
    bgDark: "rgba(139, 92, 246, 0.22)",
    textDark: "#C4B5FD",
  },
};

export const CLIP_CARD_HEIGHT = 82;

export interface DeveloperTransformOption {
  id:
    | "json-pretty"
    | "json-minify"
    | "base64-encode"
    | "base64-decode"
    | "url-encode"
    | "url-decode"
    | "trim"
    | "single-line"
    | "uppercase"
    | "lowercase"
    | "timestamp-convert";
  label: string;
  shortLabel: string;
  group: "code" | "encode" | "text" | "dev";
}

export const DEVELOPER_TRANSFORMS: readonly DeveloperTransformOption[] = [
  { id: "json-pretty", label: "JSON 格式化", shortLabel: "JSON 美化", group: "code" },
  { id: "json-minify", label: "JSON 压缩", shortLabel: "JSON 压缩", group: "code" },
  { id: "base64-encode", label: "Base64 编码", shortLabel: "B64 编码", group: "encode" },
  { id: "base64-decode", label: "Base64 解码", shortLabel: "B64 解码", group: "encode" },
  { id: "url-encode", label: "URL 编码", shortLabel: "URL 编码", group: "encode" },
  { id: "url-decode", label: "URL 解码", shortLabel: "URL 解码", group: "encode" },
  { id: "trim", label: "去首尾与行尾空白", shortLabel: "去空白", group: "text" },
  { id: "single-line", label: "合并为单行", shortLabel: "转单行", group: "text" },
  { id: "uppercase", label: "转为大写", shortLabel: "大写", group: "text" },
  { id: "lowercase", label: "转为小写", shortLabel: "小写", group: "text" },
  { id: "timestamp-convert", label: "时间戳 ↔ 日期时间", shortLabel: "时间戳转换", group: "dev" },
] as const;

export type TransformId = DeveloperTransformOption["id"];

export interface ParsedColor {
  colorHex: string;
  colorCss: string;
  format: "hex" | "hexa" | "rgb" | "rgba" | "hsl" | "hsla";
}

function clampByte(n: number): number {
  return Math.max(0, Math.min(255, Math.round(n)));
}

function toHexByte(n: number): string {
  return clampByte(n).toString(16).padStart(2, "0").toUpperCase();
}

function hslToRgb(h: number, s: number, l: number): [number, number, number] {
  const hue = ((h % 360) + 360) % 360;
  const sat = Math.max(0, Math.min(100, s)) / 100;
  const light = Math.max(0, Math.min(100, l)) / 100;
  const c = (1 - Math.abs(2 * light - 1)) * sat;
  const x = c * (1 - Math.abs(((hue / 60) % 2) - 1));
  const m = light - c / 2;
  let r1 = 0;
  let g1 = 0;
  let b1 = 0;
  if (hue < 60) [r1, g1, b1] = [c, x, 0];
  else if (hue < 120) [r1, g1, b1] = [x, c, 0];
  else if (hue < 180) [r1, g1, b1] = [0, c, x];
  else if (hue < 240) [r1, g1, b1] = [0, x, c];
  else if (hue < 300) [r1, g1, b1] = [x, 0, c];
  else [r1, g1, b1] = [c, 0, x];
  return [
    clampByte((r1 + m) * 255),
    clampByte((g1 + m) * 255),
    clampByte((b1 + m) * 255),
  ];
}

/**
 * Matches devoo classifier.js color parsing (#RRGGBB, #RRGGBBAA, rgb/rgba, hsl/hsla).
 * Intentionally ignores short #RGB to avoid misclassifying issue/PR IDs like #123.
 */
export function parseColorString(raw: string): ParsedColor | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 64 || /\r|\n/.test(trimmed)) return null;

  const hexMatch = /^#([0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.exec(trimmed);
  if (hexMatch) {
    const hex = hexMatch[1].toUpperCase();
    return {
      colorHex: `#${hex}`,
      colorCss: `#${hex}`,
      format: hex.length === 8 ? "hexa" : "hex",
    };
  }

  const rgbMatch =
    /^rgba?\(\s*(\d{1,3})\s*(?:,|\s)\s*(\d{1,3})\s*(?:,|\s)\s*(\d{1,3})(?:\s*(?:,|\/)\s*([0-9.]+%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (rgbMatch) {
    const r = Number(rgbMatch[1]);
    const g = Number(rgbMatch[2]);
    const b = Number(rgbMatch[3]);
    if (r > 255 || g > 255 || b > 255) return null;
    let alpha = 1;
    if (rgbMatch[4] !== undefined) {
      const rawA = rgbMatch[4];
      alpha = rawA.endsWith("%") ? parseFloat(rawA) / 100 : parseFloat(rawA);
      if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) return null;
    }
    const baseHex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    const colorHex = alpha < 1 ? `${baseHex}${toHexByte(alpha * 255)}` : baseHex;
    const colorCss =
      alpha < 1 ? `rgba(${r}, ${g}, ${b}, ${Number(alpha.toFixed(3))})` : `rgb(${r}, ${g}, ${b})`;
    return { colorHex, colorCss, format: alpha < 1 ? "rgba" : "rgb" };
  }

  const hslMatch =
    /^hsla?\(\s*(-?[0-9.]+)(?:deg)?\s*(?:,|\s)\s*([0-9.]+)%\s*(?:,|\s)\s*([0-9.]+)%(?:\s*(?:,|\/)\s*([0-9.]+%?))?\s*\)$/i.exec(
      trimmed,
    );
  if (hslMatch) {
    const h = parseFloat(hslMatch[1]);
    const s = parseFloat(hslMatch[2]);
    const l = parseFloat(hslMatch[3]);
    if (!Number.isFinite(h) || !Number.isFinite(s) || !Number.isFinite(l) || s > 100 || l > 100) {
      return null;
    }
    let alpha = 1;
    if (hslMatch[4] !== undefined) {
      const rawA = hslMatch[4];
      alpha = rawA.endsWith("%") ? parseFloat(rawA) / 100 : parseFloat(rawA);
      if (!Number.isFinite(alpha) || alpha < 0 || alpha > 1) return null;
    }
    const [r, g, b] = hslToRgb(h, s, l);
    const baseHex = `#${toHexByte(r)}${toHexByte(g)}${toHexByte(b)}`;
    const colorHex = alpha < 1 ? `${baseHex}${toHexByte(alpha * 255)}` : baseHex;
    const colorCss =
      alpha < 1
        ? `hsla(${h}, ${s}%, ${l}%, ${Number(alpha.toFixed(3))})`
        : `hsl(${h}, ${s}%, ${l}%)`;
    return { colorHex, colorCss, format: alpha < 1 ? "hsla" : "hsl" };
  }

  return null;
}

export function isSingleHttpUrl(raw: string): boolean {
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 2048 || /\s/.test(trimmed)) return false;
  return /^https?:\/\/[^\s/$.?#].[^\s]*$/i.test(trimmed);
}

export function inferDisplayKind(item: ClipboardItem): DisplayClipKind {
  if (item.kind === "image") return "image";
  if (item.kind === "file") return "file";
  if (item.kind === "code") return "code";
  const text = item.content || item.preview || "";
  if (parseColorString(text)) return "color";
  if (isSingleHttpUrl(text)) return "link";
  return "text";
}

export function splitFilePaths(content: string): string[] {
  return content
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

export function formatByteMetric(bytes?: number | null): string {
  if (!bytes || !Number.isFinite(bytes) || bytes <= 0) return "0 B";
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(1) : Math.round(mb)} MB`;
  return `${(mb / 1024).toFixed(1)} GB`;
}

export function estimateItemByteSize(item: ClipboardItem): number {
  if (item.byteSize && item.byteSize > 0) return item.byteSize;
  if (item.kind === "image") return 0;
  return UTF8_ENCODER.encode(item.content || "").byteLength;
}

export function formatItemMetric(item: ClipboardItem, displayKind: DisplayClipKind): string {
  if (displayKind === "image") {
    if (item.byteSize && item.byteSize > 0) return formatByteMetric(item.byteSize);
    if (item.imageWidth && item.imageHeight) return `${item.imageWidth}×${item.imageHeight}`;
    return "PNG";
  }
  if (displayKind === "file") {
    const paths = splitFilePaths(item.content);
    return `${Math.max(1, paths.length)} 个文件`;
  }
  const chars = item.charCount || item.content.length;
  return chars > 0 ? `${chars} 个字符` : formatByteMetric(item.byteSize);
}

export function formatCardTimestamp(ts: number, nowTs = Date.now()): string {
  if (!ts) return "";
  const now = new Date(nowTs);
  const date = new Date(ts);
  const diffSec = Math.max(0, Math.floor((nowTs - ts) / 1000));
  if (diffSec < 20) return "刚刚";
  if (diffSec < 60) return `${diffSec}秒前`;
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}分钟前`;

  const pad = (n: number) => String(n).padStart(2, "0");
  const hours = pad(date.getHours());
  const minutes = pad(date.getMinutes());

  const isToday =
    now.getFullYear() === date.getFullYear() &&
    now.getMonth() === date.getMonth() &&
    now.getDate() === date.getDate();
  if (isToday) return `今天 ${hours}:${minutes}`;

  const yesterday = new Date(now);
  yesterday.setDate(now.getDate() - 1);
  const isYesterday =
    yesterday.getFullYear() === date.getFullYear() &&
    yesterday.getMonth() === date.getMonth() &&
    yesterday.getDate() === date.getDate();
  if (isYesterday) return `昨天 ${hours}:${minutes}`;

  const month = pad(date.getMonth() + 1);
  const day = pad(date.getDate());
  if (now.getFullYear() === date.getFullYear()) return `${month}月${day}日`;
  return `${date.getFullYear()}年${month}月${day}日`;
}

function utf8ToBase64(str: string): string {
  const bytes = UTF8_ENCODER.encode(str);
  const CHUNK = 0x8000;
  const parts: string[] = [];
  for (let i = 0; i < bytes.length; i += CHUNK) {
    parts.push(String.fromCharCode(...bytes.subarray(i, i + CHUNK)));
  }
  return btoa(parts.join(""));
}

function base64ToUtf8(b64: string): string {
  const cleaned = b64.trim().replace(/\s+/g, "");
  if (!cleaned) return "";
  const normalized = cleaned.replace(/-/g, "+").replace(/_/g, "/");
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(normalized) || normalized.length % 4 === 1) {
    throw new Error("无效的 Base64 编码格式");
  }
  const padded =
    normalized.length % 4 === 0
      ? normalized
      : normalized + "=".repeat(4 - (normalized.length % 4));
  let binary: string;
  try {
    binary = atob(padded);
  } catch {
    throw new Error("无效的 Base64 编码格式");
  }
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  try {
    return UTF8_DECODER_FATAL.decode(bytes);
  } catch {
    throw new Error("Base64 解码结果不是有效的 UTF-8 文本");
  }
}

function formatLocalDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

export function applyTextTransform(input: string, transformId: string): string {
  const text = typeof input === "string" ? input : "";
  switch (transformId) {
    case "json-pretty":
      return JSON.stringify(JSON.parse(text.trim()), null, 2);
    case "json-minify":
      return JSON.stringify(JSON.parse(text.trim()));
    case "base64-encode":
      return utf8ToBase64(text);
    case "base64-decode":
      return base64ToUtf8(text);
    case "url-encode":
      return encodeURIComponent(text);
    case "url-decode":
      return decodeURIComponent(text.trim());
    case "trim":
      return text
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .join("\n")
        .trim();
    case "single-line":
      return text.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
    case "uppercase":
      return text.toUpperCase();
    case "lowercase":
      return text.toLowerCase();
    case "timestamp-convert": {
      const trimmed = text.trim();
      if (/^\d{10}$/.test(trimmed)) {
        const d = new Date(Number(trimmed) * 1000);
        if (!Number.isNaN(d.getTime())) return formatLocalDateTime(d);
      }
      if (/^\d{13}$/.test(trimmed)) {
        const d = new Date(Number(trimmed));
        if (!Number.isNaN(d.getTime())) return formatLocalDateTime(d);
      }
      const parsedDate = new Date(trimmed);
      if (!Number.isNaN(parsedDate.getTime())) {
        return String(parsedDate.getTime());
      }
      throw new Error("当前文本不是有效的时间戳 (10/13 位) 或日期格式");
    }
    default:
      throw new Error(`未知的转换类型: ${transformId}`);
  }
}

export function previewTextTransform(
  input: string,
  transformId: string,
): { ok: true; output: string } | { ok: false; error: string } {
  try {
    return { ok: true, output: applyTextTransform(input, transformId) };
  } catch (err: unknown) {
    return {
      ok: false,
      error: err instanceof Error && err.message ? err.message : "转换失败，请检查输入格式",
    };
  }
}
