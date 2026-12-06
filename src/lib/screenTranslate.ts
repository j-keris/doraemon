import type { AiChatMessage, OcrBlock } from "@/types/tools";

export type ScreenTranslateLang = "auto" | "zh-CN" | "en" | "ja" | "ko" | "zh-TW";

export const SCREEN_TRANSLATE_LANGS: ReadonlyArray<{
  code: ScreenTranslateLang;
  label: string;
  promptName: string;
}> = [
  { code: "auto", label: "自动", promptName: "auto" },
  { code: "zh-CN", label: "简体中文", promptName: "Simplified Chinese (简体中文)" },
  { code: "en", label: "English", promptName: "natural, idiomatic English" },
  { code: "ja", label: "日本語", promptName: "natural Japanese (日本語)" },
  { code: "ko", label: "한국어", promptName: "natural Korean (한국어)" },
  { code: "zh-TW", label: "繁體中文", promptName: "Traditional Chinese (繁體中文)" },
];

export const SCREEN_TRANSLATE_OCR_LANGUAGES: string[] = [
  "zh-Hans",
  "zh-Hant",
  "en-US",
  "ja-JP",
  "ko-KR",
  "fr-FR",
  "de-DE",
  "es-ES",
];

export interface TranslateCluster {
  id: number;
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  lineCount: number;
  avgLineHeight: number;
  skip: boolean;
}

export interface ClusterColors {
  bg: string;
  fg: string;
  isDark: boolean;
}

export interface ParsedTranslationEntry {
  id: number;
  text: string;
}

interface LineSegment {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
  avgHeight: number;
}

interface ParagraphAcc {
  lines: LineSegment[];
  x: number;
  y: number;
  right: number;
  bottom: number;
  heightSum: number;
}

const HAN_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const KANA_RE = /[\u3040-\u30ff\u31f0-\u31ff]/g;
const HANGUL_RE = /[\uac00-\ud7af\u1100-\u11ff]/g;
const LETTER_RE = /\p{L}/gu;
const ASCII_WORD_RE = /[A-Za-z]{2,}/g;
const NON_ASCII_LETTER_RE = /[^\x00-\x7f]/g;
const CJK_BOUNDARY_RE = /[\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff\uff00-\uffef]/;
const BULLET_PREFIX_RE = /^(?:[•●○▪▫▸▹►▶‣⁃–—·★☆✓✔✕✗]|\d{1,3}[.)、]|[-*+]\s+\S)/;
const URL_OR_PATH_RE = /^(?:https?:\/\/\S+|www\.\S+|[\w.+-]+@[\w.-]+\.[A-Za-z]{2,}|(?:\/[\w.-]+){2,}|[A-Za-z]:\\[\w\\.-]+)$/;
const VERSION_OR_CODE_RE = /^v?\d+(?:\.\d+){1,4}(?:[-+][\w.]+)?$/i;

function countMatches(text: string, re: RegExp): number {
  const m = text.match(re);
  return m ? m.length : 0;
}

function joinTokens(prev: string, next: string, stripHyphen: boolean): string {
  const a = prev.trimEnd();
  const b = next.trimStart();
  if (!a) return b;
  if (!b) return a;
  if (stripHyphen && /[A-Za-z]-$/.test(a) && /^[a-z]/.test(b)) {
    return `${a.slice(0, -1)}${b}`;
  }
  const lastChar = a.slice(-1);
  const firstChar = b.slice(0, 1);
  if (CJK_BOUNDARY_RE.test(lastChar) && CJK_BOUNDARY_RE.test(firstChar)) {
    return `${a}${b}`;
  }
  return `${a} ${b}`;
}

/** Decide the effective target language across the whole page when `requested === "auto"`. */
export function resolveEffectiveTargetLang(
  texts: readonly string[],
  requested: ScreenTranslateLang,
): Exclude<ScreenTranslateLang, "auto"> {
  if (requested !== "auto") return requested;
  let han = 0;
  let kana = 0;
  let hangul = 0;
  let totalLetters = 0;
  for (const raw of texts) {
    han += countMatches(raw, HAN_RE);
    kana += countMatches(raw, KANA_RE);
    hangul += countMatches(raw, HANGUL_RE);
    totalLetters += countMatches(raw, LETTER_RE);
  }
  if (totalLetters === 0) return "zh-CN";
  // Japanese mixes kanji + kana; only treat page as Chinese when Han dominates without kana/hangul dominance.
  if (han >= 4 && kana < han * 0.2 && hangul < han * 0.2 && han / totalLetters >= 0.35) {
    return "en";
  }
  return "zh-CN";
}

/** Skip numeric/symbol noise, bare URLs/paths, and text already written in the target language. */
export function shouldSkipBlock(
  rawText: string,
  effectiveTarget: Exclude<ScreenTranslateLang, "auto">,
  requestedLang: ScreenTranslateLang,
): boolean {
  const text = rawText.trim();
  if (!text) return true;
  if (URL_OR_PATH_RE.test(text) || VERSION_OR_CODE_RE.test(text)) return true;

  const letters = countMatches(text, LETTER_RE);
  if (letters === 0) return true;
  if (letters === 1 && text.length <= 2 && /^[A-Za-z0-9\W]+$/.test(text)) return true;

  const han = countMatches(text, HAN_RE);
  const kana = countMatches(text, KANA_RE);
  const hangul = countMatches(text, HANGUL_RE);
  const asciiWords = countMatches(text, ASCII_WORD_RE);

  if (effectiveTarget === "zh-CN") {
    // Keep already-Chinese UI labels intact even when they contain 1-2 tech terms like "macOS" or "API".
    if (han > 0 && kana === 0 && hangul === 0 && (asciiWords <= 2 || han >= asciiWords * 2)) {
      return true;
    }
  } else if (effectiveTarget === "en" && requestedLang === "auto") {
    const nonAscii = countMatches(text, NON_ASCII_LETTER_RE);
    if (nonAscii === 0) return true;
  } else if (effectiveTarget === "ja") {
    if (kana > 0 && asciiWords === 0 && hangul === 0) return true;
  } else if (effectiveTarget === "ko") {
    if (hangul > 0 && asciiWords === 0 && kana === 0 && han === 0) return true;
  }
  return false;
}

/**
 * Group normalized OCR boxes into column-aware horizontal segments and vertical paragraphs.
 * `aspectRatio` (`imageWidth / imageHeight`) keeps horizontal gap checks geometrically accurate
 * on wide monitors and tall narrow captures alike.
 */
export function clusterOcrBlocks(
  rawBlocks: readonly OcrBlock[],
  options?: {
    aspectRatio?: number;
    requestedLang?: ScreenTranslateLang;
  },
): {
  clusters: TranslateCluster[];
  effectiveTarget: Exclude<ScreenTranslateLang, "auto">;
} {
  const aspect =
    options?.aspectRatio && Number.isFinite(options.aspectRatio) && options.aspectRatio > 0.05
      ? options.aspectRatio
      : 1;
  const requestedLang = options?.requestedLang ?? "auto";

  const valid = rawBlocks
    .filter(
      (b) =>
        b.text.trim().length > 0 &&
        Number.isFinite(b.x) &&
        Number.isFinite(b.y) &&
        Number.isFinite(b.width) &&
        Number.isFinite(b.height) &&
        b.width > 0 &&
        b.height > 0,
    )
    .map((b) => ({
      text: b.text.trim(),
      x: Math.max(0, Math.min(1, b.x)),
      y: Math.max(0, Math.min(1, b.y)),
      width: Math.max(0, Math.min(1 - Math.max(0, b.x), b.width)),
      height: Math.max(0, Math.min(1 - Math.max(0, b.y), b.height)),
    }))
    .filter((b) => b.width > 0 && b.height > 0);

  const effectiveTarget = resolveEffectiveTargetLang(
    valid.map((b) => b.text),
    requestedLang,
  );
  if (valid.length === 0) {
    return { clusters: [], effectiveTarget };
  }

  // Step A: Group into horizontal visual rows, then split across column gaps.
  valid.sort((a, b) => {
    const cyA = a.y + a.height * 0.5;
    const cyB = b.y + b.height * 0.5;
    if (Math.abs(cyA - cyB) > 1e-5) return cyA - cyB;
    return a.x - b.x;
  });

  interface RowGroup {
    items: OcrBlock[];
    top: number;
    bottom: number;
    cySum: number;
    hSum: number;
  }
  const rows: RowGroup[] = [];
  for (const blk of valid) {
    const blkBottom = blk.y + blk.height;
    const blkCy = blk.y + blk.height * 0.5;
    let bestIdx = -1;
    let bestDist = Infinity;
    for (let i = 0; i < rows.length; i++) {
      const r = rows[i];
      const avgH = r.hSum / r.items.length;
      const avgCy = r.cySum / r.items.length;
      const hRatio = Math.max(avgH, blk.height) / Math.max(1e-6, Math.min(avgH, blk.height));
      if (hRatio > 1.55) continue;
      const overlap = Math.min(r.bottom, blkBottom) - Math.max(r.top, blk.y);
      const minH = Math.max(1e-6, Math.min(avgH, blk.height));
      const maxH = Math.max(1e-6, Math.max(avgH, blk.height));
      const dist = Math.abs(avgCy - blkCy);
      if (overlap >= 0.48 * minH && dist <= 0.55 * maxH && dist < bestDist) {
        bestDist = dist;
        bestIdx = i;
      }
    }
    if (bestIdx >= 0) {
      const r = rows[bestIdx];
      r.items.push(blk);
      r.top = Math.min(r.top, blk.y);
      r.bottom = Math.max(r.bottom, blkBottom);
      r.cySum += blkCy;
      r.hSum += blk.height;
    } else {
      rows.push({
        items: [blk],
        top: blk.y,
        bottom: blkBottom,
        cySum: blkCy,
        hSum: blk.height,
      });
    }
  }

  const segments: LineSegment[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x - b.x);
    let cur = {
      text: row.items[0].text,
      x: row.items[0].x,
      y: row.items[0].y,
      right: row.items[0].x + row.items[0].width,
      bottom: row.items[0].y + row.items[0].height,
      hSum: row.items[0].height,
      count: 1,
    };
    for (let i = 1; i < row.items.length; i++) {
      const next = row.items[i];
      const refH = (cur.hSum / cur.count + next.height) * 0.5;
      const gapPxRatio = (next.x - cur.right) * aspect;
      // Split whenever horizontal gap exceeds ~1.8× line height to avoid gluing sidebars or table columns.
      if (gapPxRatio <= 1.8 * refH) {
        cur.text = joinTokens(cur.text, next.text, false);
        cur.x = Math.min(cur.x, next.x);
        cur.y = Math.min(cur.y, next.y);
        cur.right = Math.max(cur.right, next.x + next.width);
        cur.bottom = Math.max(cur.bottom, next.y + next.height);
        cur.hSum += next.height;
        cur.count += 1;
      } else {
        segments.push({
          text: cur.text,
          x: cur.x,
          y: cur.y,
          width: cur.right - cur.x,
          height: cur.bottom - cur.y,
          avgHeight: cur.hSum / cur.count,
        });
        cur = {
          text: next.text,
          x: next.x,
          y: next.y,
          right: next.x + next.width,
          bottom: next.y + next.height,
          hSum: next.height,
          count: 1,
        };
      }
    }
    segments.push({
      text: cur.text,
      x: cur.x,
      y: cur.y,
      width: cur.right - cur.x,
      height: cur.bottom - cur.y,
      avgHeight: cur.hSum / cur.count,
    });
  }

  // Step B: Merge vertically adjacent lines belonging to the same paragraph.
  segments.sort((a, b) => (Math.abs(a.y - b.y) > 1e-5 ? a.y - b.y : a.x - b.x));

  const paragraphs: ParagraphAcc[] = [];
  for (const seg of segments) {
    const segRight = seg.x + seg.width;
    const segBottom = seg.y + seg.height;
    const startsBullet = BULLET_PREFIX_RE.test(seg.text);

    let bestIdx = -1;
    let bestGap = Infinity;

    if (!startsBullet) {
      for (let i = paragraphs.length - 1; i >= 0; i--) {
        const p = paragraphs[i];
        if (p.lines.length >= 10) continue;
        const last = p.lines[p.lines.length - 1];
        const refH = (last.avgHeight + seg.avgHeight) * 0.5;
        const gapY = seg.y - (last.y + last.height);
        if (gapY > 0.9 * refH || gapY < -0.25 * refH) continue;

        const hRatio =
          Math.max(last.avgHeight, seg.avgHeight) /
          Math.max(1e-6, Math.min(last.avgHeight, seg.avgHeight));
        if (hRatio > 1.28) continue;

        const overlapX = Math.min(p.right, segRight) - Math.max(p.x, seg.x);
        if (overlapX <= 0) continue;

        const leftDiff = Math.abs(seg.x - p.x) * aspect;
        const firstLineIndent =
          p.lines.length === 1 && p.x > seg.x && (p.x - seg.x) * aspect <= 3.2 * refH;
        const pCenterX = (p.x + p.right) * 0.5;
        const segCenterX = (seg.x + segRight) * 0.5;
        const isCentered = Math.abs(segCenterX - pCenterX) * aspect <= 1.35 * refH;
        const isLeftAligned = leftDiff <= 1.5 * refH || firstLineIndent;

        if (!isLeftAligned && !isCentered) continue;

        // Avoid merging a short heading or UI label into a much wider body line right beneath it.
        if (last.width < seg.width * 0.55 && !isCentered) continue;

        // Avoid merging a full column-spanning rule with a sibling menu column when overlap is tiny.
        const minW = Math.min(p.right - p.x, seg.width);
        if (overlapX < minW * 0.45) continue;

        if (gapY < bestGap) {
          bestGap = gapY;
          bestIdx = i;
        }
      }
    }

    if (bestIdx >= 0) {
      const p = paragraphs[bestIdx];
      p.lines.push(seg);
      p.x = Math.min(p.x, seg.x);
      p.y = Math.min(p.y, seg.y);
      p.right = Math.max(p.right, segRight);
      p.bottom = Math.max(p.bottom, segBottom);
      p.heightSum += seg.avgHeight;
    } else {
      paragraphs.push({
        lines: [seg],
        x: seg.x,
        y: seg.y,
        right: segRight,
        bottom: segBottom,
        heightSum: seg.avgHeight,
      });
    }
  }

  paragraphs.sort((a, b) => {
    const tol = Math.min(a.heightSum / a.lines.length, b.heightSum / b.lines.length) * 0.6;
    if (Math.abs(a.y - b.y) > tol) return a.y - b.y;
    return a.x - b.x;
  });

  const clusters: TranslateCluster[] = paragraphs.map((p, idx) => {
    let text = p.lines[0].text;
    for (let i = 1; i < p.lines.length; i++) {
      text = joinTokens(text, p.lines[i].text, true);
    }
    return {
      id: idx,
      text,
      x: p.x,
      y: p.y,
      width: Math.max(1e-4, p.right - p.x),
      height: Math.max(1e-4, p.bottom - p.y),
      lineCount: p.lines.length,
      avgLineHeight: p.heightSum / p.lines.length,
      skip: shouldSkipBlock(text, effectiveTarget, requestedLang),
    };
  });

  return { clusters, effectiveTarget };
}

/** Build fallback clusters (without coordinates) when an OCR engine only yields plain lines. */
export function buildLineFallbackClusters(
  lines: readonly string[],
  requestedLang: ScreenTranslateLang = "auto",
): {
  clusters: TranslateCluster[];
  effectiveTarget: Exclude<ScreenTranslateLang, "auto">;
} {
  const cleaned = lines.map((l) => l.trim()).filter(Boolean);
  const effectiveTarget = resolveEffectiveTargetLang(cleaned, requestedLang);
  const clusters: TranslateCluster[] = cleaned.map((text, id) => ({
    id,
    text,
    x: 0,
    y: 0,
    width: 0,
    height: 0,
    lineCount: 1,
    avgLineHeight: 0,
    skip: shouldSkipBlock(text, effectiveTarget, requestedLang),
  }));
  return { clusters, effectiveTarget };
}

export function buildTranslationBatches(
  clusters: readonly TranslateCluster[],
  maxItems = 24,
  maxChars = 2400,
): TranslateCluster[][] {
  const active = clusters.filter((c) => !c.skip);
  const batches: TranslateCluster[][] = [];
  let cur: TranslateCluster[] = [];
  let curChars = 0;
  for (const item of active) {
    const cost = item.text.length + 24;
    if (cur.length > 0 && (cur.length >= maxItems || curChars + cost > maxChars)) {
      batches.push(cur);
      cur = [];
      curChars = 0;
    }
    cur.push(item);
    curChars += cost;
  }
  if (cur.length > 0) batches.push(cur);
  return batches;
}

export function buildTranslationMessages(
  batch: readonly TranslateCluster[],
  effectiveTarget: Exclude<ScreenTranslateLang, "auto">,
): AiChatMessage[] {
  const langMeta =
    SCREEN_TRANSLATE_LANGS.find((l) => l.code === effectiveTarget) ?? SCREEN_TRANSLATE_LANGS[1];
  const system = [
    `You translate OCR screen text blocks into ${langMeta.promptName}.`,
    "Output STRICT JSON Lines (JSONL): exactly ONE JSON object per line with keys \"id\" (integer) and \"t\" (string).",
    "Example:",
    "{\"id\":0,\"t\":\"示例译文\"}",
    "Rules:",
    "- Preserve every id from input. Do not merge, split, or skip ids.",
    "- Keep code identifiers, keyboard shortcuts, URLs, numbers, and brand names intact.",
    "- Keep short UI labels/buttons concise so they fit their original bounding box.",
    "- If a block is already in the target language or untranslatable, output it unchanged.",
    "- Output ONLY the JSONL lines: NO markdown fences, NO explanations, NO extra text.",
  ].join("\n");

  const user = batch.map((c) => JSON.stringify({ id: c.id, s: c.text })).join("\n");
  return [
    { role: "system", content: system },
    { role: "user", content: user },
  ];
}

function extractEntryFromObject(
  obj: unknown,
  allowedIds: ReadonlySet<number>,
): ParsedTranslationEntry | null {
  if (!obj || typeof obj !== "object" || Array.isArray(obj)) return null;
  const rec = obj as Record<string, unknown>;
  const rawId = rec.id;
  const id = typeof rawId === "number" ? rawId : typeof rawId === "string" ? Number(rawId) : NaN;
  if (!Number.isInteger(id) || !allowedIds.has(id)) return null;
  const rawText = rec.t ?? rec.text ?? rec.translation;
  if (typeof rawText !== "string") return null;
  const text = rawText.trim();
  if (!text) return null;
  return { id, text };
}

function tryParseLine(line: string, allowedIds: ReadonlySet<number>): ParsedTranslationEntry[] {
  let cleaned = line.trim();
  if (!cleaned || cleaned.startsWith("```") || cleaned === "[" || cleaned === "]") {
    return [];
  }
  if (cleaned.endsWith(",")) {
    cleaned = cleaned.slice(0, -1).trim();
  }
  if (!cleaned.startsWith("{")) {
    const braceStart = cleaned.indexOf("{");
    const braceEnd = cleaned.lastIndexOf("}");
    if (braceStart >= 0 && braceEnd > braceStart) {
      cleaned = cleaned.slice(braceStart, braceEnd + 1);
    } else {
      return [];
    }
  }
  try {
    const parsed: unknown = JSON.parse(cleaned);
    const single = extractEntryFromObject(parsed, allowedIds);
    if (single) return [single];
    if (parsed && typeof parsed === "object" && "translations" in parsed) {
      const list = (parsed as { translations?: unknown }).translations;
      if (Array.isArray(list)) {
        return list
          .map((item) => extractEntryFromObject(item, allowedIds))
          .filter((x): x is ParsedTranslationEntry => x !== null);
      }
    }
  } catch {
    // Incomplete or malformed line; ignore during line-by-line streaming.
  }
  return [];
}

/** Incremental JSONL stream parser that also tolerates fenced JSON arrays on `flush()`. */
export class JsonlTranslationParser {
  private readonly allowedIds: ReadonlySet<number>;
  private readonly emitted = new Set<number>();
  private buffer = "";
  private fullText = "";

  constructor(allowedIds: Iterable<number>) {
    this.allowedIds = new Set(allowedIds);
  }

  push(chunk: string): ParsedTranslationEntry[] {
    if (!chunk) return [];
    this.fullText += chunk;
    this.buffer += chunk;
    const out: ParsedTranslationEntry[] = [];
    let nl = this.buffer.indexOf("\n");
    while (nl >= 0) {
      const line = this.buffer.slice(0, nl);
      this.buffer = this.buffer.slice(nl + 1);
      for (const entry of tryParseLine(line, this.allowedIds)) {
        this.emitted.add(entry.id);
        out.push(entry);
      }
      nl = this.buffer.indexOf("\n");
    }
    return out;
  }

  flush(): ParsedTranslationEntry[] {
    const out: ParsedTranslationEntry[] = [];
    if (this.buffer.trim()) {
      for (const entry of tryParseLine(this.buffer, this.allowedIds)) {
        if (!this.emitted.has(entry.id)) {
          this.emitted.add(entry.id);
          out.push(entry);
        }
      }
      this.buffer = "";
    }
    if (this.emitted.size < this.allowedIds.size && this.fullText.trim()) {
      const stripped = this.fullText
        .replace(/^```[\w-]*\s*/gm, "")
        .replace(/```\s*$/gm, "")
        .trim();
      try {
        const parsed: unknown = JSON.parse(stripped);
        const arr = Array.isArray(parsed)
          ? parsed
          : parsed && typeof parsed === "object" && Array.isArray((parsed as { translations?: unknown }).translations)
            ? (parsed as { translations: unknown[] }).translations
            : [];
        for (const item of arr) {
          const entry = extractEntryFromObject(item, this.allowedIds);
          if (entry && !this.emitted.has(entry.id)) {
            this.emitted.add(entry.id);
            out.push(entry);
          }
        }
      } catch {
        // Not a single JSON blob; try scanning inline objects across multiline responses.
      }
    }
    return out;
  }

  /** Returns expected batch IDs that never produced a valid translation entry. */
  getMissingIds(): number[] {
    const missing: number[] = [];
    for (const id of this.allowedIds) {
      if (!this.emitted.has(id)) missing.push(id);
    }
    return missing;
  }
}

function medianByte(values: number[]): number {
  if (values.length === 0) return 255;
  values.sort((a, b) => a - b);
  return values[Math.floor(values.length / 2)];
}

/** Sample median perimeter RGB around a normalized block box to cleanly erase original text. */
export function sampleClusterColors(
  rgba: Uint8ClampedArray,
  imgW: number,
  imgH: number,
  box: Pick<TranslateCluster, "x" | "y" | "width" | "height">,
): ClusterColors {
  if (imgW <= 0 || imgH <= 0 || rgba.length < imgW * imgH * 4) {
    return { bg: "rgba(255, 255, 255, 0.94)", fg: "#141413", isDark: false };
  }
  const pad = 2;
  const x0 = Math.max(0, Math.min(imgW - 1, Math.round(box.x * imgW) - pad));
  const y0 = Math.max(0, Math.min(imgH - 1, Math.round(box.y * imgH) - pad));
  const x1 = Math.max(x0, Math.min(imgW - 1, Math.round((box.x + box.width) * imgW) + pad));
  const y1 = Math.max(y0, Math.min(imgH - 1, Math.round((box.y + box.height) * imgH) + pad));

  const rs: number[] = [];
  const gs: number[] = [];
  const bs: number[] = [];
  const pushPx = (px: number, py: number) => {
    const off = (py * imgW + px) * 4;
    rs.push(rgba[off]);
    gs.push(rgba[off + 1]);
    bs.push(rgba[off + 2]);
  };

  const stepX = Math.max(1, Math.floor((x1 - x0) / 14));
  const stepY = Math.max(1, Math.floor((y1 - y0) / 8));
  for (let px = x0; px <= x1; px += stepX) {
    pushPx(px, y0);
    pushPx(px, y1);
  }
  for (let py = y0 + stepY; py < y1; py += stepY) {
    pushPx(x0, py);
    pushPx(x1, py);
  }

  const r = medianByte(rs);
  const g = medianByte(gs);
  const b = medianByte(bs);
  const luma = 0.299 * r + 0.587 * g + 0.114 * b;
  const isDark = luma < 138;
  return {
    bg: `rgba(${r}, ${g}, ${b}, 0.96)`,
    fg: isDark ? "#F5F5F2" : "#171716",
    isDark,
  };
}

function estimateEmWidth(text: string): number {
  let em = 0;
  for (const ch of text) {
    if (CJK_BOUNDARY_RE.test(ch)) em += 1.02;
    else if (ch === " ") em += 0.3;
    else if (/[ilI1.,:;'|!()[\]]/.test(ch)) em += 0.34;
    else if (/[mwMW@]/.test(ch)) em += 0.82;
    else if (/[A-Z]/.test(ch)) em += 0.66;
    else em += 0.54;
  }
  return Math.max(0.8, em);
}

/** Estimate a readable font size (px) that fits translated text cleanly inside its box. */
export function estimateBlockFontSize(params: {
  text: string;
  boxWidthPx: number;
  boxHeightPx: number;
  avgLineHeightPx: number;
  lineCount: number;
}): { fontSize: number; overflows: boolean } {
  const { text, boxWidthPx, boxHeightPx, avgLineHeightPx, lineCount } = params;
  const minFont = 10;
  const safeW = Math.max(18, boxWidthPx - 4);
  const safeH = Math.max(14, boxHeightPx);
  const initial = Math.max(
    minFont,
    Math.min(44, (avgLineHeightPx > 0 ? avgLineHeightPx : safeH / Math.max(1, lineCount)) * 0.86),
  );
  const emTotal = estimateEmWidth(text);
  const lineHeight = 1.24;

  let font = initial;
  while (font > minFont) {
    const charsPerLine = Math.max(1, safeW / font);
    const estLines = Math.max(1, Math.ceil((emTotal * 1.08) / charsPerLine));
    if (estLines * font * lineHeight <= safeH * 1.18) {
      return { fontSize: Math.round(font * 10) / 10, overflows: false };
    }
    font -= 0.8;
  }

  const minLines = Math.max(1, Math.ceil((emTotal * 1.08) / Math.max(1, safeW / minFont)));
  return {
    fontSize: minFont,
    overflows: minLines * minFont * lineHeight > safeH * 1.35,
  };
}
