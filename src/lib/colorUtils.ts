// Pure color parsing, conversion (HEX/HEXA/RGB/RGBA/HSL/HSV/CMYK/OKLCH), WCAG contrast & harmonies

export interface RgbaColor {
  r: number; // 0..255
  g: number; // 0..255
  b: number; // 0..255
  a: number; // 0..1
}

export interface HslColor {
  h: number; // 0..360
  s: number; // 0..100
  l: number; // 0..100
  a: number; // 0..1
}

export interface HsvColor {
  h: number; // 0..360
  s: number; // 0..100
  v: number; // 0..100
  a: number; // 0..1
}

export interface CmykColor {
  c: number; // 0..100
  m: number; // 0..100
  y: number; // 0..100
  k: number; // 0..100
}

export interface OklchColor {
  l: number; // 0..1
  c: number; // ~0..0.4
  h: number; // 0..360
  a: number; // 0..1
}

export interface ShadeStop {
  stop: 50 | 100 | 200 | 300 | 400 | 500 | 600 | 700 | 800 | 900;
  hex: string;
}

export interface ColorHarmonies {
  complementary: string[];
  analogous: string[];
  triadic: string[];
  splitComplementary: string[];
  shades: ShadeStop[];
}

export interface WcagRating {
  ratio: number;
  aaNormal: boolean;
  aaaNormal: boolean;
  aaLarge: boolean;
  aaaLarge: boolean;
  label: "AAA" | "AA" | "AA Large" | "Fail";
}

function clamp(v: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, v));
}

function wrapHue(h: number): number {
  const m = h % 360;
  return m < 0 ? m + 360 : m;
}

function round(v: number, digits = 0): number {
  const f = 10 ** digits;
  return Math.round(v * f) / f;
}

// --- sRGB <-> Linear sRGB ---

function srgbChannelToLinear(c255: number): number {
  const c = clamp(c255, 0, 255) / 255;
  return c <= 0.04045 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
}

function linearChannelToSrgb(lin: number): number {
  const c = clamp(lin, 0, 1);
  const s = c <= 0.0031308 ? 12.92 * c : 1.055 * c ** (1 / 2.4) - 0.055;
  return Math.round(clamp(s, 0, 1) * 255);
}

// --- HEX / HEXA ---

export function hexToRgba(hex: string): RgbaColor | null {
  const cleaned = hex.trim().replace(/^#/, "");
  if (!/^[0-9a-fA-F]+$/.test(cleaned)) return null;

  if (cleaned.length === 3 || cleaned.length === 4) {
    const r = parseInt(cleaned[0] + cleaned[0], 16);
    const g = parseInt(cleaned[1] + cleaned[1], 16);
    const b = parseInt(cleaned[2] + cleaned[2], 16);
    const a = cleaned.length === 4 ? parseInt(cleaned[3] + cleaned[3], 16) / 255 : 1;
    return { r, g, b, a: round(a, 4) };
  }
  if (cleaned.length === 6 || cleaned.length === 8) {
    const r = parseInt(cleaned.slice(0, 2), 16);
    const g = parseInt(cleaned.slice(2, 4), 16);
    const b = parseInt(cleaned.slice(4, 6), 16);
    const a = cleaned.length === 8 ? parseInt(cleaned.slice(6, 8), 16) / 255 : 1;
    return { r, g, b, a: round(a, 4) };
  }
  return null;
}

export function rgbaToHex(rgba: RgbaColor, includeAlpha = false): string {
  const toHex = (n: number) => Math.round(clamp(n, 0, 255)).toString(16).padStart(2, "0");
  const base = `#${toHex(rgba.r)}${toHex(rgba.g)}${toHex(rgba.b)}`;
  if (!includeAlpha) return base.toUpperCase();
  return `${base}${toHex(clamp(rgba.a, 0, 1) * 255)}`.toUpperCase();
}

// --- RGB <-> HSL ---

export function rgbaToHsl({ r, g, b, a }: RgbaColor): HslColor {
  const rn = clamp(r, 0, 255) / 255;
  const gn = clamp(g, 0, 255) / 255;
  const bn = clamp(b, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;
  const l = (max + min) / 2;

  let h = 0;
  let s = 0;
  if (d !== 0) {
    s = d / (1 - Math.abs(2 * l - 1));
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h = wrapHue(h * 60);
  }

  return { h: round(h, 1), s: round(s * 100, 1), l: round(l * 100, 1), a: round(clamp(a, 0, 1), 3) };
}

export function hslToRgba({ h, s, l, a = 1 }: HslColor): RgbaColor {
  const hn = wrapHue(h);
  const sn = clamp(s, 0, 100) / 100;
  const ln = clamp(l, 0, 100) / 100;
  const c = (1 - Math.abs(2 * ln - 1)) * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = ln - c / 2;

  let r = 0;
  let g = 0;
  let b = 0;
  if (hn < 60) [r, g, b] = [c, x, 0];
  else if (hn < 120) [r, g, b] = [x, c, 0];
  else if (hn < 180) [r, g, b] = [0, c, x];
  else if (hn < 240) [r, g, b] = [0, x, c];
  else if (hn < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
    a: clamp(a, 0, 1),
  };
}

// --- RGB <-> HSV ---

export function rgbaToHsv({ r, g, b, a }: RgbaColor): HsvColor {
  const rn = clamp(r, 0, 255) / 255;
  const gn = clamp(g, 0, 255) / 255;
  const bn = clamp(b, 0, 255) / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const d = max - min;

  let h = 0;
  if (d !== 0) {
    if (max === rn) h = ((gn - bn) / d) % 6;
    else if (max === gn) h = (bn - rn) / d + 2;
    else h = (rn - gn) / d + 4;
    h = wrapHue(h * 60);
  }
  const s = max === 0 ? 0 : d / max;
  return { h: round(h, 1), s: round(s * 100, 1), v: round(max * 100, 1), a: round(clamp(a, 0, 1), 3) };
}

export function hsvToRgba({ h, s, v, a = 1 }: HsvColor): RgbaColor {
  const hn = wrapHue(h);
  const sn = clamp(s, 0, 100) / 100;
  const vn = clamp(v, 0, 100) / 100;
  const c = vn * sn;
  const x = c * (1 - Math.abs(((hn / 60) % 2) - 1));
  const m = vn - c;

  let r = 0;
  let g = 0;
  let b = 0;
  if (hn < 60) [r, g, b] = [c, x, 0];
  else if (hn < 120) [r, g, b] = [x, c, 0];
  else if (hn < 180) [r, g, b] = [0, c, x];
  else if (hn < 240) [r, g, b] = [0, x, c];
  else if (hn < 300) [r, g, b] = [x, 0, c];
  else [r, g, b] = [c, 0, x];

  return {
    r: Math.round((r + m) * 255),
    g: Math.round((g + m) * 255),
    b: Math.round((b + m) * 255),
    a: clamp(a, 0, 1),
  };
}

// --- RGB <-> CMYK ---

export function rgbaToCmyk({ r, g, b }: RgbaColor): CmykColor {
  const rn = clamp(r, 0, 255) / 255;
  const gn = clamp(g, 0, 255) / 255;
  const bn = clamp(b, 0, 255) / 255;
  const k = 1 - Math.max(rn, gn, bn);
  if (k >= 1) return { c: 0, m: 0, y: 0, k: 100 };
  const c = (1 - rn - k) / (1 - k);
  const m = (1 - gn - k) / (1 - k);
  const y = (1 - bn - k) / (1 - k);
  return {
    c: round(c * 100, 1),
    m: round(m * 100, 1),
    y: round(y * 100, 1),
    k: round(k * 100, 1),
  };
}

export function cmykToRgba({ c, m, y, k }: CmykColor, a = 1): RgbaColor {
  const cn = clamp(c, 0, 100) / 100;
  const mn = clamp(m, 0, 100) / 100;
  const yn = clamp(y, 0, 100) / 100;
  const kn = clamp(k, 0, 100) / 100;
  return {
    r: Math.round(255 * (1 - cn) * (1 - kn)),
    g: Math.round(255 * (1 - mn) * (1 - kn)),
    b: Math.round(255 * (1 - yn) * (1 - kn)),
    a: clamp(a, 0, 1),
  };
}

// --- sRGB <-> Linear sRGB <-> OKLab <-> OKLCH (Björn Ottosson exact matrices) ---

export function rgbaToOklch({ r, g, b, a }: RgbaColor): OklchColor {
  const lr = srgbChannelToLinear(r);
  const lg = srgbChannelToLinear(g);
  const lb = srgbChannelToLinear(b);

  const l = 0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb;
  const m = 0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb;
  const s = 0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb;

  const l_ = Math.cbrt(l);
  const m_ = Math.cbrt(m);
  const s_ = Math.cbrt(s);

  const L = 0.2104542553 * l_ + 0.793617785 * m_ - 0.0040720468 * s_;
  const okA = 1.9779984951 * l_ - 2.428592205 * m_ + 0.4505937099 * s_;
  const okB = 0.0259040371 * l_ + 0.7827717662 * m_ - 0.808675766 * s_;

  const C = Math.sqrt(okA * okA + okB * okB);
  const H = C < 1e-6 ? 0 : wrapHue((Math.atan2(okB, okA) * 180) / Math.PI);

  return {
    l: round(clamp(L, 0, 1), 4),
    c: round(C, 4),
    h: round(H, 2),
    a: round(clamp(a, 0, 1), 3),
  };
}

export function oklchToRgba({ l, c, h, a = 1 }: OklchColor): RgbaColor {
  const L = clamp(l, 0, 1);
  const C = Math.max(0, c);
  const hRad = (wrapHue(h) * Math.PI) / 180;
  const okA = C * Math.cos(hRad);
  const okB = C * Math.sin(hRad);

  const l_ = L + 0.3963377774 * okA + 0.2158037573 * okB;
  const m_ = L - 0.1055613458 * okA - 0.0638541728 * okB;
  const s_ = L - 0.0894841775 * okA - 1.291485548 * okB;

  const l3 = l_ * l_ * l_;
  const m3 = m_ * m_ * m_;
  const s3 = s_ * s_ * s_;

  const lr = +4.0767416621 * l3 - 3.3077115913 * m3 + 0.2309699292 * s3;
  const lg = -1.2684380046 * l3 + 2.6097574011 * m3 - 0.3413193965 * s3;
  const lb = -0.0041960863 * l3 - 0.7034186147 * m3 + 1.707614701 * s3;

  return {
    r: linearChannelToSrgb(lr),
    g: linearChannelToSrgb(lg),
    b: linearChannelToSrgb(lb),
    a: clamp(a, 0, 1),
  };
}

// --- Universal Color String Parser ---

function parseFiniteNum(raw: string): number {
  const s = raw.trim();
  const n = Number(s.endsWith("%") ? s.slice(0, -1) : s);
  return Number.isFinite(n) ? n : Number.NaN;
}

function parseAlpha(raw?: string): number {
  if (!raw) return 1;
  const s = raw.trim();
  const n = parseFiniteNum(s);
  if (!Number.isFinite(n)) return Number.NaN;
  return s.endsWith("%") ? clamp(n / 100, 0, 1) : clamp(n, 0, 1);
}

export function parseColor(input: string): RgbaColor | null {
  const s = input.trim();
  if (!s) return null;

  // HEX / HEXA
  if (s.startsWith("#") || /^[0-9a-fA-F]{3,8}$/.test(s)) {
    return hexToRgba(s);
  }

  // rgb(...) / rgba(...)
  const rgbMatch = s.match(
    /^rgba?\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)\s*[,\s]\s*([\d.]+%?)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
  );
  if (rgbMatch) {
    const ch = (token: string) => {
      const n = parseFiniteNum(token);
      if (!Number.isFinite(n)) return Number.NaN;
      return token.endsWith("%") ? Math.round(clamp(n, 0, 100) * 2.55) : Math.round(clamp(n, 0, 255));
    };
    const r = ch(rgbMatch[1]);
    const g = ch(rgbMatch[2]);
    const b = ch(rgbMatch[3]);
    const a = parseAlpha(rgbMatch[4]);
    if (!Number.isFinite(r) || !Number.isFinite(g) || !Number.isFinite(b) || !Number.isFinite(a)) {
      return null;
    }
    return { r, g, b, a };
  }

  // hsl(...) / hsla(...)
  const hslMatch = s.match(
    /^hsla?\(\s*(-?[\d.]+)(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
  );
  if (hslMatch) {
    const h = parseFiniteNum(hslMatch[1]);
    const sat = parseFiniteNum(hslMatch[2]);
    const l = parseFiniteNum(hslMatch[3]);
    const a = parseAlpha(hslMatch[4]);
    if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(l) || !Number.isFinite(a)) {
      return null;
    }
    return hslToRgba({ h, s: sat, l, a });
  }

  // hsv(...) / hsb(...)
  const hsvMatch = s.match(
    /^hs[vb]\(\s*(-?[\d.]+)(?:deg)?\s*[,\s]\s*([\d.]+)%\s*[,\s]\s*([\d.]+)%(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
  );
  if (hsvMatch) {
    const h = parseFiniteNum(hsvMatch[1]);
    const sat = parseFiniteNum(hsvMatch[2]);
    const v = parseFiniteNum(hsvMatch[3]);
    const a = parseAlpha(hsvMatch[4]);
    if (!Number.isFinite(h) || !Number.isFinite(sat) || !Number.isFinite(v) || !Number.isFinite(a)) {
      return null;
    }
    return hsvToRgba({ h, s: sat, v, a });
  }

  // cmyk(...)
  const cmykMatch = s.match(
    /^cmyk\(\s*([\d.]+)%?\s*[,\s]\s*([\d.]+)%?\s*[,\s]\s*([\d.]+)%?\s*[,\s]\s*([\d.]+)%?\s*\)$/i,
  );
  if (cmykMatch) {
    const c = parseFiniteNum(cmykMatch[1]);
    const m = parseFiniteNum(cmykMatch[2]);
    const y = parseFiniteNum(cmykMatch[3]);
    const k = parseFiniteNum(cmykMatch[4]);
    if (!Number.isFinite(c) || !Number.isFinite(m) || !Number.isFinite(y) || !Number.isFinite(k)) {
      return null;
    }
    return cmykToRgba({ c, m, y, k });
  }

  // oklch(L C H [/ a])
  const oklchMatch = s.match(
    /^oklch\(\s*([\d.]+%?)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*(-?[\d.]+)(?:deg)?(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i,
  );
  if (oklchMatch) {
    const lRaw = oklchMatch[1];
    const lNum = parseFiniteNum(lRaw);
    const l = lRaw.endsWith("%") ? lNum / 100 : lNum;
    const c = parseFiniteNum(oklchMatch[2]);
    const h = parseFiniteNum(oklchMatch[3]);
    const a = parseAlpha(oklchMatch[4]);
    if (!Number.isFinite(l) || !Number.isFinite(c) || !Number.isFinite(h) || !Number.isFinite(a)) {
      return null;
    }
    return oklchToRgba({ l, c, h, a });
  }

  return null;
}

// --- Formatters ---

export function formatRgb(rgba: RgbaColor): string {
  const r = Math.round(clamp(rgba.r, 0, 255));
  const g = Math.round(clamp(rgba.g, 0, 255));
  const b = Math.round(clamp(rgba.b, 0, 255));
  if (rgba.a < 0.999) {
    return `rgba(${r}, ${g}, ${b}, ${round(rgba.a, 2)})`;
  }
  return `rgb(${r}, ${g}, ${b})`;
}

export function formatHsl(rgba: RgbaColor): string {
  const { h, s, l, a } = rgbaToHsl(rgba);
  if (a < 0.999) {
    return `hsla(${round(h, 0)}, ${round(s, 0)}%, ${round(l, 0)}%, ${round(a, 2)})`;
  }
  return `hsl(${round(h, 0)}, ${round(s, 0)}%, ${round(l, 0)}%)`;
}

export function formatHsv(rgba: RgbaColor): string {
  const { h, s, v } = rgbaToHsv(rgba);
  return `hsv(${round(h, 0)}, ${round(s, 0)}%, ${round(v, 0)}%)`;
}

export function formatCmyk(rgba: RgbaColor): string {
  const { c, m, y, k } = rgbaToCmyk(rgba);
  return `cmyk(${round(c, 0)}%, ${round(m, 0)}%, ${round(y, 0)}%, ${round(k, 0)}%)`;
}

export function formatOklch(rgba: RgbaColor): string {
  const { l, c, h, a } = rgbaToOklch(rgba);
  const lPct = `${round(l * 100, 1)}%`;
  const cStr = c.toFixed(3);
  const hStr = `${round(h, 1)}`;
  if (a < 0.999) {
    return `oklch(${lPct} ${cStr} ${hStr} / ${round(a, 2)})`;
  }
  return `oklch(${lPct} ${cStr} ${hStr})`;
}

// --- WCAG 2.1 Luminance & Contrast ---

export function relativeLuminance(r: number, g: number, b: number): number {
  const R = srgbChannelToLinear(r);
  const G = srgbChannelToLinear(g);
  const B = srgbChannelToLinear(b);
  return 0.2126 * R + 0.7152 * G + 0.0722 * B;
}

export function contrastRatio(color1: string, color2: string): number {
  const c1 = parseColor(color1);
  const c2 = parseColor(color2);
  if (!c1 || !c2) return 1;
  const l1 = relativeLuminance(c1.r, c1.g, c1.b);
  const l2 = relativeLuminance(c2.r, c2.g, c2.b);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

export function evaluateWcagContrast(color1: string, color2: string): WcagRating {
  const ratio = contrastRatio(color1, color2);
  const aaNormal = ratio >= 4.5;
  const aaaNormal = ratio >= 7.0;
  const aaLarge = ratio >= 3.0;
  const aaaLarge = ratio >= 4.5;
  const label: WcagRating["label"] = aaaNormal
    ? "AAA"
    : aaNormal
      ? "AA"
      : aaLarge
        ? "AA Large"
        : "Fail";
  return { ratio: round(ratio, 2), aaNormal, aaaNormal, aaLarge, aaaLarge, label };
}

// Contrast against white equals contrast against black when (L + 0.05)^2 = 1.05 * 0.05.
const BEST_TEXT_LUMINANCE_THRESHOLD = Math.sqrt(1.05 * 0.05) - 0.05;

export function bestTextColor(bgHex: string): "#000000" | "#FFFFFF" {
  const c = parseColor(bgHex);
  if (!c) return "#FFFFFF";
  return relativeLuminance(c.r, c.g, c.b) <= BEST_TEXT_LUMINANCE_THRESHOLD
    ? "#FFFFFF"
    : "#000000";
}

// --- Color Harmonies & 50..900 Shades ---

const SHADE_TARGETS: { stop: ShadeStop["stop"]; l: number; chromaScale: number }[] = [
  { stop: 50, l: 0.968, chromaScale: 0.14 },
  { stop: 100, l: 0.932, chromaScale: 0.28 },
  { stop: 200, l: 0.865, chromaScale: 0.48 },
  { stop: 300, l: 0.775, chromaScale: 0.7 },
  { stop: 400, l: 0.675, chromaScale: 0.9 },
  { stop: 500, l: 0.58, chromaScale: 1.0 },
  { stop: 600, l: 0.49, chromaScale: 0.96 },
  { stop: 700, l: 0.405, chromaScale: 0.84 },
  { stop: 800, l: 0.325, chromaScale: 0.68 },
  { stop: 900, l: 0.255, chromaScale: 0.52 },
];

export function generateHarmonies(hex: string): ColorHarmonies {
  const rgba = parseColor(hex) ?? { r: 0, g: 113, b: 227, a: 1 };
  const hsl = rgbaToHsl(rgba);
  const shift = (deg: number) =>
    rgbaToHex(hslToRgba({ h: wrapHue(hsl.h + deg), s: hsl.s, l: hsl.l, a: 1 }));

  const oklch = rgbaToOklch(rgba);
  const shades: ShadeStop[] = SHADE_TARGETS.map(({ stop, l, chromaScale }) => ({
    stop,
    hex: rgbaToHex(
      oklchToRgba({
        l,
        c: oklch.c * chromaScale,
        h: oklch.h,
        a: 1,
      }),
    ),
  }));

  return {
    complementary: [rgbaToHex(rgba), shift(180)],
    analogous: [shift(-30), shift(-15), rgbaToHex(rgba), shift(15), shift(30)],
    triadic: [rgbaToHex(rgba), shift(120), shift(240)],
    splitComplementary: [rgbaToHex(rgba), shift(150), shift(210)],
    shades,
  };
}
