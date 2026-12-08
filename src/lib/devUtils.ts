// Pure utilities for Developer & Text Tools (#14-#19, #22)

const UTF8_ENCODER = new TextEncoder();
const UTF8_DECODER_FATAL = new TextDecoder("utf-8", { fatal: true });
const MAX_TS_ARRAY_SAMPLE = 200;
const MAX_JSON_PATH_RESULTS = 50_000;
const MAX_RADIX_INPUT_DIGITS = 50_000;

export type JsonParseResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string; line?: number; column?: number; position?: number };

export function offsetToLineCol(text: string, offset: number): { line: number; column: number } {
  const clamped = Math.max(0, Math.min(offset, text.length));
  let line = 1;
  let lastNewline = -1;
  for (let i = 0; i < clamped; i += 1) {
    if (text.charCodeAt(i) === 10) {
      line += 1;
      lastNewline = i;
    }
  }
  return { line, column: clamped - lastNewline };
}

export function parseJsonWithLocation(raw: string): JsonParseResult {
  if (!raw.trim()) {
    return { ok: false, error: "输入为空" };
  }
  try {
    const value: unknown = JSON.parse(raw);
    return { ok: true, value };
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    let line: number | undefined;
    let column: number | undefined;
    let position: number | undefined;

    const lineColMatch = message.match(/line\s+(\d+)\s+column\s+(\d+)/i);
    if (lineColMatch) {
      line = Number(lineColMatch[1]);
      column = Number(lineColMatch[2]);
    }

    const posMatch = message.match(/position\s+(\d+)/i);
    if (posMatch) {
      position = Number(posMatch[1]);
      if (line === undefined || column === undefined) {
        const loc = offsetToLineCol(raw, position);
        line = loc.line;
        column = loc.column;
      }
    }

    const locText =
      line !== undefined && column !== undefined ? `（第 ${line} 行，第 ${column} 列）` : "";
    return {
      ok: false,
      error: `JSON 语法错误${locText}: ${message}`,
      line,
      column,
      position,
    };
  }
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function sortJsonKeysDeep(value: unknown, seen: WeakSet<object> = new WeakSet()): unknown {
  if (Array.isArray(value)) {
    if (seen.has(value)) {
      throw new Error("检测到循环引用，无法递归排序键");
    }
    seen.add(value);
    try {
      return value.map((item) => sortJsonKeysDeep(item, seen));
    } finally {
      seen.delete(value);
    }
  }
  if (isPlainObject(value)) {
    if (seen.has(value)) {
      throw new Error("检测到循环引用，无法递归排序键");
    }
    seen.add(value);
    try {
      const sorted: Record<string, unknown> = {};
      const keys = Object.keys(value).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
      for (const key of keys) {
        // Use defineProperty so literal keys like "__proto__" stay own enumerable properties.
        Object.defineProperty(sorted, key, {
          value: sortJsonKeysDeep(value[key], seen),
          enumerable: true,
          writable: true,
          configurable: true,
        });
      }
      return sorted;
    } finally {
      seen.delete(value);
    }
  }
  return value;
}

function toPascalCase(input: string, fallback = "Item"): string {
  const cleaned = input
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .replace(/[^a-zA-Z0-9]+/g, " ")
    .trim();
  if (!cleaned) return fallback;
  const parts = cleaned.split(/\s+/).map((w) => w.charAt(0).toUpperCase() + w.slice(1));
  const joined = parts.join("");
  return /^[0-9]/.test(joined) ? `T${joined}` : joined;
}

function singularize(word: string): string {
  if (word.length <= 3) return word;
  if (word.endsWith("ies") && word.length > 4) return `${word.slice(0, -3)}y`;
  if (/(ses|xes|zes|ches|shes)$/.test(word)) return word.slice(0, -2);
  if (word.endsWith("s") && !word.endsWith("ss") && !word.endsWith("us")) {
    return word.slice(0, -1);
  }
  return word;
}

function formatTsKey(key: string): string {
  return /^[A-Za-z_$][A-Za-z0-9_$]*$/.test(key) ? key : JSON.stringify(key);
}

interface MergedField {
  values: unknown[];
  count: number;
}

export function jsonToTypeScript(value: unknown, rootName = "Root"): string {
  const safeRoot = toPascalCase(rootName, "Root");
  const interfaces: { name: string; body: string }[] = [];
  const usedNames = new Set<string>();
  const bodyToName = new Map<string, string>();
  const seen = new WeakSet<object>();

  function reserveName(preferred: string): string {
    const base = toPascalCase(preferred, "Item");
    if (!usedNames.has(base)) {
      usedNames.add(base);
      return base;
    }
    let idx = 2;
    while (usedNames.has(`${base}${idx}`)) idx += 1;
    const candidate = `${base}${idx}`;
    usedNames.add(candidate);
    return candidate;
  }

  function registerInterface(preferred: string, body: string, forceName = false): string {
    if (!forceName) {
      const existing = bodyToName.get(body);
      if (existing) return existing;
    }
    const name = forceName && !usedNames.has(preferred) ? preferred : reserveName(preferred);
    usedNames.add(name);
    if (!bodyToName.has(body)) {
      bodyToName.set(body, name);
    }
    interfaces.push({ name, body });
    return name;
  }

  function buildObjectInterface(
    objects: Record<string, unknown>[],
    preferredName: string,
    forceName = false,
  ): string {
    const freshObjects = objects.filter((obj) => !seen.has(obj));
    if (freshObjects.length === 0) {
      return "unknown";
    }
    const sampledObjects =
      freshObjects.length > MAX_TS_ARRAY_SAMPLE
        ? freshObjects.slice(0, MAX_TS_ARRAY_SAMPLE)
        : freshObjects;
    const fieldMap = new Map<string, MergedField>();
    const total = sampledObjects.length;

    for (const obj of sampledObjects) {
      seen.add(obj);
      for (const [k, v] of Object.entries(obj)) {
        const entry = fieldMap.get(k);
        if (entry) {
          entry.values.push(v);
          entry.count += 1;
        } else {
          fieldMap.set(k, { values: [v], count: 1 });
        }
      }
    }

    try {
      if (fieldMap.size === 0) {
        if (forceName) {
          return registerInterface(preferredName, "{\n  [key: string]: unknown;\n}", true);
        }
        return "Record<string, unknown>";
      }

      const lines: string[] = ["{"];
      for (const [k, field] of fieldMap.entries()) {
        const optional = field.count < total;
        const typeStr = inferUnionType(field.values, toPascalCase(k, "Field"));
        lines.push(`  ${formatTsKey(k)}${optional ? "?" : ""}: ${typeStr};`);
      }
      lines.push("}");
      return registerInterface(preferredName, lines.join("\n"), forceName);
    } finally {
      for (const obj of sampledObjects) {
        seen.delete(obj);
      }
    }
  }

  function inferUnionType(values: unknown[], hint: string): string {
    if (values.length === 0) return "unknown";
    const primitives = new Set<string>();
    const objects: Record<string, unknown>[] = [];
    const arrays: unknown[][] = [];

    for (const v of values) {
      if (v === null) primitives.add("null");
      else if (v === undefined) primitives.add("undefined");
      else if (typeof v === "string") primitives.add("string");
      else if (typeof v === "number") primitives.add("number");
      else if (typeof v === "boolean") primitives.add("boolean");
      else if (Array.isArray(v)) arrays.push(v);
      else if (isPlainObject(v)) objects.push(v);
      else primitives.add("unknown");
    }

    const parts: string[] = [];
    if (objects.length > 0) {
      const hasCyclicObject = objects.some((obj) => seen.has(obj));
      const freshObjects = hasCyclicObject ? objects.filter((obj) => !seen.has(obj)) : objects;
      if (freshObjects.length > 0) {
        parts.push(buildObjectInterface(freshObjects, hint));
      }
      if (hasCyclicObject) {
        parts.push("unknown");
      }
    }
    if (arrays.length > 0) {
      const hasCyclicArray = arrays.some((arr) => seen.has(arr));
      const freshArrays = hasCyclicArray ? arrays.filter((arr) => !seen.has(arr)) : arrays;
      if (freshArrays.length > 0) {
        for (const arr of freshArrays) seen.add(arr);
        try {
          const flatItems: unknown[] = [];
          for (const arr of freshArrays) {
            const remaining = MAX_TS_ARRAY_SAMPLE - flatItems.length;
            if (remaining <= 0) break;
            const limit = Math.min(arr.length, remaining);
            for (let i = 0; i < limit; i += 1) {
              flatItems.push(arr[i]);
            }
          }
          const itemHint = toPascalCase(singularize(hint), "Item");
          if (flatItems.length === 0) {
            parts.push("unknown[]");
          } else {
            const inner = inferUnionType(flatItems, itemHint);
            parts.push(inner.includes(" | ") ? `(${inner})[]` : `${inner}[]`);
          }
        } finally {
          for (const arr of freshArrays) seen.delete(arr);
        }
      }
      if (hasCyclicArray) {
        parts.push("unknown[]");
      }
    }
    for (const p of primitives) {
      parts.push(p);
    }

    const unique = Array.from(new Set(parts));
    return unique.length === 0 ? "unknown" : unique.join(" | ");
  }

  if (isPlainObject(value)) {
    usedNames.add(safeRoot);
    const rootNameActual = buildObjectInterface([value], safeRoot, true);
    // Put root interface first
    const rootIdx = interfaces.findIndex((i) => i.name === rootNameActual);
    if (rootIdx > 0) {
      const [rootItem] = interfaces.splice(rootIdx, 1);
      interfaces.unshift(rootItem);
    }
    return interfaces.map((it) => `export interface ${it.name} ${it.body}`).join("\n\n");
  }

  usedNames.add(safeRoot);
  const rootType = inferUnionType([value], `${safeRoot}Item`);
  const blocks = [`export type ${safeRoot} = ${rootType};`];
  for (const it of interfaces) {
    blocks.push(`export interface ${it.name} ${it.body}`);
  }
  return blocks.join("\n\n");
}

type PathToken =
  | { type: "prop"; key: string }
  | { type: "index"; index: number }
  | { type: "wildcard" };

function tokenizeJsonPath(rawPath: string): { ok: true; tokens: PathToken[] } | { ok: false; error: string } {
  const input = rawPath.trim();
  if (!input || input === "$") {
    return { ok: true, tokens: [] };
  }

  const tokens: PathToken[] = [];
  let i = 0;

  if (input[i] === "$") {
    i += 1;
    if (input[i] === ".") i += 1;
  }

  while (i < input.length) {
    const ch = input[i];
    if (ch === ".") {
      i += 1;
      if (i >= input.length || input[i] === ".") {
        return { ok: false, error: `路径第 ${i + 1} 位语法无效（不支持连续或末尾点号）` };
      }
      continue;
    }

    if (ch === "[") {
      i += 1;
      while (i < input.length && input[i] === " ") i += 1;
      if (i >= input.length) {
        return { ok: false, error: "缺少闭合的 ']'" };
      }

      if (input[i] === "*") {
        i += 1;
        while (i < input.length && input[i] === " ") i += 1;
        if (input[i] !== "]") return { ok: false, error: "通配符 [*] 后缺少 ']'" };
        i += 1;
        tokens.push({ type: "wildcard" });
        continue;
      }

      if (input[i] === "'" || input[i] === '"') {
        const quote = input[i];
        i += 1;
        let key = "";
        let closed = false;
        while (i < input.length) {
          if (input[i] === "\\" && i + 1 < input.length) {
            key += input[i + 1];
            i += 2;
            continue;
          }
          if (input[i] === quote) {
            closed = true;
            i += 1;
            break;
          }
          key += input[i];
          i += 1;
        }
        if (!closed) return { ok: false, error: "方括号中的字符串未闭合" };
        while (i < input.length && input[i] === " ") i += 1;
        if (input[i] !== "]") return { ok: false, error: "方括号未闭合" };
        i += 1;
        tokens.push({ type: "prop", key });
        continue;
      }

      const end = input.indexOf("]", i);
      if (end === -1) return { ok: false, error: "缺少闭合的 ']'" };
      const inner = input.slice(i, end).trim();
      i = end + 1;
      if (/^-?\d+$/.test(inner)) {
        tokens.push({ type: "index", index: Number(inner) });
      } else if (inner.length > 0) {
        tokens.push({ type: "prop", key: inner });
      } else {
        return { ok: false, error: "方括号索引不能为空" };
      }
      continue;
    }

    if (ch === "*") {
      i += 1;
      tokens.push({ type: "wildcard" });
      continue;
    }

    const start = i;
    while (i < input.length && input[i] !== "." && input[i] !== "[") {
      i += 1;
    }
    const key = input.slice(start, i);
    if (!key) return { ok: false, error: `路径第 ${start + 1} 位语法无效` };
    tokens.push({ type: "prop", key });
  }

  return { ok: true, tokens };
}

export type JsonPathResult =
  | { ok: true; value: unknown; found: boolean; isMulti: boolean }
  | { ok: false; error: string };

export function queryJsonPath(value: unknown, path: string): JsonPathResult {
  const parsed = tokenizeJsonPath(path);
  if (!parsed.ok) return parsed;
  const { tokens } = parsed;
  if (tokens.length === 0) {
    return { ok: true, value, found: true, isMulti: false };
  }

  let current: unknown[] = [value];
  let isMulti = false;

  for (const token of tokens) {
    const next: unknown[] = [];
    for (const node of current) {
      if (node === null || node === undefined) continue;

      if (token.type === "wildcard") {
        isMulti = true;
        if (Array.isArray(node)) {
          if (next.length + node.length > MAX_JSON_PATH_RESULTS) {
            return {
              ok: false,
              error: `查询结果超过上限（最多 ${MAX_JSON_PATH_RESULTS.toLocaleString()} 项），请缩小 JSONPath 范围`,
            };
          }
          for (let i = 0; i < node.length; i += 1) {
            next.push(node[i]);
          }
        } else if (isPlainObject(node)) {
          const keys = Object.keys(node);
          if (next.length + keys.length > MAX_JSON_PATH_RESULTS) {
            return {
              ok: false,
              error: `查询结果超过上限（最多 ${MAX_JSON_PATH_RESULTS.toLocaleString()} 项），请缩小 JSONPath 范围`,
            };
          }
          for (let i = 0; i < keys.length; i += 1) {
            next.push(node[keys[i]]);
          }
        }
      } else if (token.type === "index") {
        if (Array.isArray(node)) {
          const idx = token.index < 0 ? node.length + token.index : token.index;
          if (idx >= 0 && idx < node.length) {
            next.push(node[idx]);
          }
        }
      } else if (token.type === "prop") {
        if (token.key === "length" && (Array.isArray(node) || typeof node === "string")) {
          next.push(node.length);
        } else if (isPlainObject(node) && Object.prototype.hasOwnProperty.call(node, token.key)) {
          next.push(node[token.key]);
        } else if (Array.isArray(node) && /^\d+$/.test(token.key)) {
          const idx = Number(token.key);
          if (idx < node.length) next.push(node[idx]);
        }
      }
    }
    current = next;
    if (current.length === 0) break;
  }

  if (isMulti) {
    return { ok: true, value: current, found: current.length > 0, isMulti: true };
  }
  if (current.length === 0) {
    return { ok: true, value: undefined, found: false, isMulti: false };
  }
  return { ok: true, value: current[0], found: true, isMulti: false };
}

// --- Base64 (UTF-8 safe & chunked) ---

function bytesToBinary(bytes: Uint8Array): string {
  const CHUNK = 0x8000;
  let result = "";
  for (let i = 0; i < bytes.length; i += CHUNK) {
    result += String.fromCharCode(...bytes.subarray(i, i + CHUNK));
  }
  return result;
}

function binaryToBytes(binary: string): Uint8Array {
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export function utf8ToBase64(text: string, urlSafe = false): string {
  const bytes = UTF8_ENCODER.encode(text);
  const b64 = btoa(bytesToBinary(bytes));
  if (!urlSafe) return b64;
  return b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function base64ToBytes(b64: string): Uint8Array {
  const normalized = b64.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (normalized.length % 4 === 1) {
    throw new Error("无效的 Base64 长度");
  }
  const padded = normalized.padEnd(Math.ceil(normalized.length / 4) * 4, "=");
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(padded)) {
    throw new Error("包含非法的 Base64 字符");
  }
  const binary = atob(padded);
  return binaryToBytes(binary);
}

export function base64ToUtf8(b64: string): string {
  if (!b64.trim()) return "";
  const bytes = base64ToBytes(b64);
  return UTF8_DECODER_FATAL.decode(bytes);
}

// --- Unicode Escape / Unescape ---

const UNICODE_ESCAPE_NON_ASCII_RE = /[^\x00-\x7f]/g;
const UNICODE_ESCAPE_WITH_CTRL_RE = /[^\x20-\x7f]/g;

export function unicodeEscape(text: string, escapeAsciiControl = false): string {
  const re = escapeAsciiControl ? UNICODE_ESCAPE_WITH_CTRL_RE : UNICODE_ESCAPE_NON_ASCII_RE;
  return text.replace(re, (ch) => `\\u${ch.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function unicodeUnescape(text: string): string {
  return text
    .replace(/\\u\{([0-9a-fA-F]{1,6})\}/g, (match, hex: string) => {
      const cp = parseInt(hex, 16);
      if (cp > 0x10ffff) return match;
      return String.fromCodePoint(cp);
    })
    .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex: string) => String.fromCharCode(parseInt(hex, 16)));
}

// --- HTML Entities ---

const HTML_ENCODE_MAP: Record<string, string> = {
  "&": "&amp;",
  "<": "&lt;",
  ">": "&gt;",
  '"': "&quot;",
  "'": "&#39;",
};

const HTML_NAMED_ENTITIES: Record<string, string> = {
  amp: "&",
  lt: "<",
  gt: ">",
  quot: '"',
  apos: "'",
  nbsp: "\u00a0",
  copy: "©",
  reg: "®",
  trade: "™",
  mdash: "—",
  ndash: "–",
  hellip: "…",
  laquo: "«",
  raquo: "»",
  lsquo: "‘",
  rsquo: "’",
  ldquo: "“",
  rdquo: "”",
  bull: "•",
  middot: "·",
  times: "×",
  divide: "÷",
  plusmn: "±",
  deg: "°",
  euro: "€",
  pound: "£",
  yen: "¥",
  cent: "¢",
  sect: "§",
  para: "¶",
  larr: "←",
  rarr: "→",
  uarr: "↑",
  darr: "↓",
  harr: "↔",
};

export function htmlEntitiesEncode(text: string): string {
  return text.replace(/[&<>"']/g, (ch) => HTML_ENCODE_MAP[ch] ?? ch);
}

export function htmlEntitiesDecode(text: string): string {
  return text.replace(/&(#x[0-9a-fA-F]+|#[0-9]+|[a-zA-Z]+);/g, (match, body: string) => {
    if (body.startsWith("#x") || body.startsWith("#X")) {
      const cp = parseInt(body.slice(2), 16);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    if (body.startsWith("#")) {
      const cp = parseInt(body.slice(1), 10);
      return Number.isFinite(cp) && cp >= 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : match;
    }
    const key = body.toLowerCase();
    return Object.hasOwn(HTML_NAMED_ENTITIES, key) ? HTML_NAMED_ENTITIES[key] : match;
  });
}

// --- JWT Decode & HS256 Verify ---

export type JwtDecodeResult =
  | {
      ok: true;
      header: Record<string, unknown>;
      payload: Record<string, unknown>;
      signature: string;
      rawParts: [string, string, string];
      alg: string;
      issuedAt?: number;
      expiresAt?: number;
      notBefore?: number;
      isExpired: boolean;
      isNotYetValid: boolean;
    }
  | { ok: false; error: string };

function normalizeJwtToken(token: string): string {
  return token.trim().replace(/^Bearer\s+/i, "").trim();
}

export function decodeJwt(token: string, nowMs = Date.now()): JwtDecodeResult {
  const cleaned = normalizeJwtToken(token);
  if (!cleaned) {
    return { ok: false, error: "请输入 JWT 令牌" };
  }
  const parts = cleaned.split(".");
  if (parts.length !== 3 || !parts[0] || !parts[1]) {
    return { ok: false, error: "JWT 必须包含由 '.' 分隔的 3 段（Header.Payload.Signature）" };
  }

  let header: unknown;
  let payload: unknown;
  try {
    header = JSON.parse(base64ToUtf8(parts[0]));
  } catch (e) {
    return { ok: false, error: `Header 解析失败: ${e instanceof Error ? e.message : String(e)}` };
  }
  try {
    payload = JSON.parse(base64ToUtf8(parts[1]));
  } catch (e) {
    return { ok: false, error: `Payload 解析失败: ${e instanceof Error ? e.message : String(e)}` };
  }

  if (!isPlainObject(header) || !isPlainObject(payload)) {
    return { ok: false, error: "Header 和 Payload 必须是 JSON 对象" };
  }

  const nowSec = Math.floor(nowMs / 1000);
  const issuedAt = typeof payload.iat === "number" ? payload.iat : undefined;
  const expiresAt = typeof payload.exp === "number" ? payload.exp : undefined;
  const notBefore = typeof payload.nbf === "number" ? payload.nbf : undefined;

  return {
    ok: true,
    header,
    payload,
    signature: parts[2],
    rawParts: [parts[0], parts[1], parts[2]],
    alg: typeof header.alg === "string" ? header.alg : "unknown",
    issuedAt,
    expiresAt,
    notBefore,
    isExpired: expiresAt !== undefined && nowSec >= expiresAt,
    isNotYetValid: notBefore !== undefined && nowSec < notBefore,
  };
}

export async function verifyJwtHs256(
  token: string,
  secret: string,
): Promise<{ valid: boolean; error?: string }> {
  const decoded = decodeJwt(token);
  if (!decoded.ok) {
    return { valid: false, error: decoded.error };
  }
  if (decoded.alg !== "HS256") {
    return { valid: false, error: `当前令牌算法为 ${decoded.alg}，仅支持校验 HS256` };
  }
  if (!secret) {
    return { valid: false, error: "请输入 HMAC 密钥" };
  }
  if (!globalThis.crypto?.subtle) {
    return { valid: false, error: "当前环境不支持 Web Crypto API" };
  }

  try {
    const key = await globalThis.crypto.subtle.importKey(
      "raw",
      UTF8_ENCODER.encode(secret),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["verify"],
    );
    const sigBytes = base64ToBytes(decoded.rawParts[2]);
    const sigCopy = new Uint8Array(sigBytes.length);
    sigCopy.set(sigBytes);
    const data = UTF8_ENCODER.encode(`${decoded.rawParts[0]}.${decoded.rawParts[1]}`);
    const valid = await globalThis.crypto.subtle.verify("HMAC", key, sigCopy, data);
    return { valid };
  } catch (e) {
    return { valid: false, error: e instanceof Error ? e.message : String(e) };
  }
}

// --- ID & Password Generators ---

function getRandomBytes(length: number): Uint8Array {
  const bytes = new Uint8Array(length);
  globalThis.crypto.getRandomValues(bytes);
  return bytes;
}

function randomIntBelow(max: number): number {
  if (max <= 1) return 0;
  const limit = 0x100000000 - (0x100000000 % max);
  const buf = new Uint32Array(1);
  while (true) {
    globalThis.crypto.getRandomValues(buf);
    if (buf[0] < limit) return buf[0] % max;
  }
}

function formatUuidBytes(bytes: Uint8Array): string {
  const hex = Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

export function generateUuidV4(): string {
  const bytes = getRandomBytes(16);
  bytes[6] = (bytes[6] & 0x0f) | 0x40; // version 4
  bytes[8] = (bytes[8] & 0x3f) | 0x80; // variant 10xx
  return formatUuidBytes(bytes);
}

let lastUuidV7Ms = 0;
let lastUuidV7Seq = 0;

/** RFC 9562 UUID v7 with monotonic sub-millisecond counter */
export function generateUuidV7(): string {
  const bytes = getRandomBytes(16);
  let now = Date.now();
  let seq: number;

  if (now > lastUuidV7Ms) {
    lastUuidV7Ms = now;
    // Start each new millisecond with a 12-bit random counter (clear top bit to leave headroom)
    seq = ((bytes[6] & 0x07) << 8) | bytes[7];
    lastUuidV7Seq = seq;
  } else {
    lastUuidV7Seq += 1;
    if (lastUuidV7Seq > 0x0fff) {
      lastUuidV7Ms += 1;
      lastUuidV7Seq = 0;
    }
    now = lastUuidV7Ms;
    seq = lastUuidV7Seq;
  }

  // 48-bit big-endian Unix timestamp (ms)
  const tsBig = BigInt(now);
  bytes[0] = Number((tsBig >> 40n) & 0xffn);
  bytes[1] = Number((tsBig >> 32n) & 0xffn);
  bytes[2] = Number((tsBig >> 24n) & 0xffn);
  bytes[3] = Number((tsBig >> 16n) & 0xffn);
  bytes[4] = Number((tsBig >> 8n) & 0xffn);
  bytes[5] = Number(tsBig & 0xffn);

  // version 7 + 12-bit monotonic seq
  bytes[6] = 0x70 | ((seq >> 8) & 0x0f);
  bytes[7] = seq & 0xff;

  // variant 10xx
  bytes[8] = (bytes[8] & 0x3f) | 0x80;

  return formatUuidBytes(bytes);
}

const CROCKFORD_BASE32 = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
let lastUlidMs = 0;
let lastUlidRand: number[] = [];

export function generateUlid(): string {
  let now = Date.now();
  let randChars: number[];

  if (now > lastUlidMs || lastUlidRand.length !== 16) {
    lastUlidMs = now;
    randChars = Array.from({ length: 16 }, () => randomIntBelow(32));
    lastUlidRand = randChars.slice();
  } else {
    now = lastUlidMs;
    randChars = lastUlidRand.slice();
    // Increment 80-bit base32 array
    let carry = 1;
    for (let i = 15; i >= 0 && carry; i -= 1) {
      const sum = randChars[i] + carry;
      if (sum >= 32) {
        randChars[i] = 0;
        carry = 1;
      } else {
        randChars[i] = sum;
        carry = 0;
      }
    }
    if (carry) {
      lastUlidMs += 1;
      now = lastUlidMs;
    }
    lastUlidRand = randChars.slice();
  }

  let ts = BigInt(now);
  const timeChars = new Array<string>(10);
  for (let i = 9; i >= 0; i -= 1) {
    timeChars[i] = CROCKFORD_BASE32[Number(ts & 31n)];
    ts >>= 5n;
  }

  return timeChars.join("") + randChars.map((idx) => CROCKFORD_BASE32[idx]).join("");
}

export const DEFAULT_NANOID_ALPHABET =
  "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ_abcdefghijklmnopqrstuvwxyz-";

export function generateNanoId(size = 21, alphabet = DEFAULT_NANOID_ALPHABET): string {
  const safeSize = Math.max(1, Math.min(256, Math.floor(size)));
  const uniqueChars = Array.from(new Set(alphabet));
  if (uniqueChars.length < 2) {
    throw new Error("NanoID 字符集至少需要 2 个不同字符");
  }
  let id = "";
  for (let i = 0; i < safeSize; i += 1) {
    id += uniqueChars[randomIntBelow(uniqueChars.length)];
  }
  return id;
}

export interface PasswordOptions {
  length: number;
  uppercase?: boolean;
  lowercase?: boolean;
  numbers?: boolean;
  symbols?: boolean;
  excludeAmbiguous?: boolean;
  customSymbols?: string;
}

const UPPER = "ABCDEFGHIJKLMNOPQRSTUVWXYZ";
const LOWER = "abcdefghijklmnopqrstuvwxyz";
const DIGITS = "0123456789";
const SYMBOLS = "!@#$%^&*()-_=+[]{};:,.<>/?~";
const AMBIGUOUS = new Set(["0", "O", "1", "l", "I"]);

function filterAmbiguous(chars: string, exclude: boolean): string {
  if (!exclude) return chars;
  return Array.from(chars)
    .filter((c) => !AMBIGUOUS.has(c))
    .join("");
}

export function getPasswordPool(opts: PasswordOptions): { groups: string[]; pool: string } {
  const exclude = Boolean(opts.excludeAmbiguous);
  const groups: string[] = [];
  if (opts.uppercase ?? true) {
    const g = filterAmbiguous(UPPER, exclude);
    if (g) groups.push(g);
  }
  if (opts.lowercase ?? true) {
    const g = filterAmbiguous(LOWER, exclude);
    if (g) groups.push(g);
  }
  if (opts.numbers ?? true) {
    const g = filterAmbiguous(DIGITS, exclude);
    if (g) groups.push(g);
  }
  if (opts.symbols ?? false) {
    const raw = opts.customSymbols && opts.customSymbols.length > 0 ? opts.customSymbols : SYMBOLS;
    const g = filterAmbiguous(Array.from(new Set(raw)).join(""), exclude);
    if (g) groups.push(g);
  }
  const pool = Array.from(new Set(groups.join(""))).join("");
  return { groups, pool };
}

export function generateSecurePassword(opts: PasswordOptions): string {
  const length = Math.max(1, Math.min(512, Math.floor(opts.length)));
  const { groups, pool } = getPasswordPool(opts);
  if (!pool) {
    throw new Error("请至少启用一种字符类型");
  }

  const chars: string[] = [];
  if (length >= groups.length) {
    for (const group of groups) {
      chars.push(group[randomIntBelow(group.length)]);
    }
  }
  while (chars.length < length) {
    chars.push(pool[randomIntBelow(pool.length)]);
  }

  // Fisher-Yates shuffle
  for (let i = chars.length - 1; i > 0; i -= 1) {
    const j = randomIntBelow(i + 1);
    const tmp = chars[i];
    chars[i] = chars[j];
    chars[j] = tmp;
  }
  return chars.join("");
}

export function calcPasswordEntropyBits(length: number, poolSize: number): number {
  if (length <= 0 || poolSize <= 1) return 0;
  return length * Math.log2(poolSize);
}

export function generateRandomHexKey(byteLength = 32): string {
  const bytes = getRandomBytes(Math.max(1, Math.min(256, byteLength)));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}

export function generateRandomBase64Key(byteLength = 32, urlSafe = true): string {
  const bytes = getRandomBytes(Math.max(1, Math.min(256, byteLength)));
  const b64 = btoa(bytesToBinary(bytes));
  return urlSafe ? b64.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "") : b64;
}

// --- BigInt Radix Converter (bases 2..36) ---

export type RadixConvertResult =
  | { ok: true; value: string; bigint: bigint; negative: boolean; bitLength: number }
  | { ok: false; error: string };

function charCodeToRadixDigit(code: number): number {
  if (code >= 48 && code <= 57) return code - 48; // 0-9
  if (code >= 65 && code <= 90) return code - 55; // A-Z
  if (code >= 97 && code <= 122) return code - 87; // a-z
  return -1;
}

const RADIX_CHUNK_SPECS: ReadonlyArray<{ size: number; baseBig: bigint }> = (() => {
  const specs: { size: number; baseBig: bigint }[] = new Array(37);
  for (let base = 2; base <= 36; base += 1) {
    let size = 1;
    let chunkBaseNum = base;
    const maxSafeDivBase = Math.floor(Number.MAX_SAFE_INTEGER / base);
    while (chunkBaseNum <= maxSafeDivBase) {
      chunkBaseNum *= base;
      size += 1;
    }
    specs[base] = { size, baseBig: BigInt(chunkBaseNum) };
  }
  return specs;
})();

function combineRadixChunks(
  chunks: number[],
  start: number,
  end: number,
  chunkBase: bigint,
  powCache: Map<number, bigint>,
): bigint {
  const len = end - start;
  if (len === 0) return 0n;
  if (len === 1) return BigInt(chunks[start]);
  if (len <= 16) {
    let acc = 0n;
    for (let i = start; i < end; i += 1) {
      acc = acc * chunkBase + BigInt(chunks[i]);
    }
    return acc;
  }
  const mid = start + (len >> 1);
  const rightLen = end - mid;
  let pow = powCache.get(rightLen);
  if (pow === undefined) {
    pow = chunkBase ** BigInt(rightLen);
    powCache.set(rightLen, pow);
  }
  return (
    combineRadixChunks(chunks, start, mid, chunkBase, powCache) * pow +
    combineRadixChunks(chunks, mid, end, chunkBase, powCache)
  );
}

export function parseRadixBigInt(
  input: string,
  fromBase: number,
): { ok: true; value: bigint; negative: boolean } | { ok: false; error: string } {
  if (!Number.isInteger(fromBase) || fromBase < 2 || fromBase > 36) {
    return { ok: false, error: "源进制必须是 2 到 36 之间的整数" };
  }
  let s = input.trim().replace(/[\s_,]+/g, "");
  if (!s) {
    return { ok: false, error: "请输入数值" };
  }

  let negative = false;
  if (s.startsWith("-")) {
    negative = true;
    s = s.slice(1);
  } else if (s.startsWith("+")) {
    s = s.slice(1);
  }

  if (fromBase === 16 && /^0x/i.test(s)) s = s.slice(2);
  else if (fromBase === 2 && /^0b/i.test(s)) s = s.slice(2);
  else if (fromBase === 8 && /^0o/i.test(s)) s = s.slice(2);

  if (!s) {
    return { ok: false, error: "前缀后缺少有效数字" };
  }
  if (s.length > MAX_RADIX_INPUT_DIGITS) {
    return {
      ok: false,
      error: `输入长度超过上限（最多 ${MAX_RADIX_INPUT_DIGITS.toLocaleString()} 位数字）`,
    };
  }

  const { size: chunkSize, baseBig: chunkBaseBig } = RADIX_CHUNK_SPECS[fromBase];
  const fullChunks: number[] = [];
  let tailVal = 0;
  let tailLen = 0;

  let i = 0;
  const len = s.length;
  while (i < len) {
    const end = Math.min(i + chunkSize, len);
    let chunkVal = 0;
    for (let j = i; j < end; j += 1) {
      const digit = charCodeToRadixDigit(s.charCodeAt(j));
      if (digit === -1 || digit >= fromBase) {
        return {
          ok: false,
          error: `字符 '${s[j]}' 不是有效的 ${fromBase} 进制数字`,
        };
      }
      chunkVal = chunkVal * fromBase + digit;
    }
    if (end - i === chunkSize) {
      fullChunks.push(chunkVal);
    } else {
      tailVal = chunkVal;
      tailLen = end - i;
    }
    i = end;
  }

  let acc =
    fullChunks.length > 0
      ? combineRadixChunks(fullChunks, 0, fullChunks.length, chunkBaseBig, new Map())
      : 0n;
  if (tailLen > 0) {
    acc = acc * BigInt(fromBase) ** BigInt(tailLen) + BigInt(tailVal);
  }

  const value = negative && acc !== 0n ? -acc : acc;
  return { ok: true, value, negative: value < 0n };
}

export function convertRadixBigInt(
  input: string,
  fromBase: number,
  toBase: number,
  uppercase = true,
): RadixConvertResult {
  if (!Number.isInteger(toBase) || toBase < 2 || toBase > 36) {
    return { ok: false, error: "目标进制必须是 2 到 36 之间的整数" };
  }
  const parsed = parseRadixBigInt(input, fromBase);
  if (!parsed.ok) return parsed;

  const abs = parsed.value < 0n ? -parsed.value : parsed.value;
  const formattedAbs = uppercase ? abs.toString(toBase).toUpperCase() : abs.toString(toBase);
  const value = parsed.negative ? `-${formattedAbs}` : formattedAbs;
  const bitLength = abs === 0n ? 1 : abs.toString(2).length;

  return {
    ok: true,
    value,
    bigint: parsed.value,
    negative: parsed.negative,
    bitLength,
  };
}

export function groupRadixString(value: string, groupSize: number, sep = " "): string {
  if (groupSize <= 0) return value;
  const neg = value.startsWith("-");
  const body = neg ? value.slice(1) : value;
  const parts: string[] = [];
  for (let i = body.length; i > 0; i -= groupSize) {
    parts.push(body.slice(Math.max(0, i - groupSize), i));
  }
  parts.reverse();
  return (neg ? "-" : "") + parts.join(sep);
}
