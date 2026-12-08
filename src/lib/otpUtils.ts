export type OtpType = "totp" | "hotp";
export type OtpAlgorithm = "SHA1" | "SHA256" | "SHA512";
export type ParsedOtpAlgorithm = OtpAlgorithm | "MD5";
export type OtpSourceKind = "otpauth" | "migration" | "raw";

export interface OtpAccount {
  id: string;
  type: OtpType;
  label: string;
  account: string;
  issuer: string;
  secretBase32: string;
  secretBytes: Uint8Array;
  algorithm: ParsedOtpAlgorithm;
  digits: number;
  period: number;
  counter: bigint;
  source: OtpSourceKind;
  rawInput: string;
  warnings: string[];
  unsupportedReason?: string;
}

export interface OtpParseError {
  line: number;
  raw: string;
  message: string;
}

export interface OtpParseResult {
  accounts: OtpAccount[];
  errors: OtpParseError[];
}

export interface RawOtpDefaults {
  type?: OtpType;
  algorithm?: OtpAlgorithm;
  digits?: number;
  period?: number;
  counter?: bigint | number;
}

export interface TotpResult {
  code: string;
  nextCode: string;
  remaining: number;
  period: number;
  step: number;
}

const BASE32_ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZ234567";
const BASE32_LOOKUP = new Int8Array(128).fill(-1);
for (let i = 0; i < BASE32_ALPHABET.length; i += 1) {
  BASE32_LOOKUP[BASE32_ALPHABET.charCodeAt(i)] = i;
}

const INVALID_BASE32_MOD = new Set([1, 3, 6]);
const MAX_UINT64 = (1n << 64n) - 1n;
const MAX_PERIOD = 300;
const MIN_RAW_SECRET_BYTES = 5;
const RECOMMENDED_SECRET_BYTES = 10;

const TEXT_DECODER = new TextDecoder("utf-8", { fatal: false });

export function normalizeBase32(input: string): string {
  return input.replace(/[\s-]+/g, "").replace(/=+$/g, "").toUpperCase();
}

export function decodeBase32(input: string): Uint8Array {
  const trimmed = input.replace(/[\s-]+/g, "").toUpperCase();
  if (!trimmed) {
    throw new Error("Base32 密钥不能为空");
  }

  const firstPad = trimmed.indexOf("=");
  if (firstPad !== -1 && /[^=]/.test(trimmed.slice(firstPad))) {
    throw new Error("Base32 填充符 '=' 位置无效");
  }

  const clean = firstPad === -1 ? trimmed : trimmed.slice(0, firstPad);
  if (!clean) {
    throw new Error("Base32 密钥不能为空");
  }

  const out = new Uint8Array(Math.floor((clean.length * 5) / 8));
  let buffer = 0;
  let bitsLeft = 0;
  let offset = 0;

  for (let i = 0; i < clean.length; i += 1) {
    const code = clean.charCodeAt(i);
    const val = code < 128 ? BASE32_LOOKUP[code] : -1;
    if (val === -1) {
      throw new Error(`包含非法 Base32 字符 "${clean[i]}"（仅允许 A-Z、2-7）`);
    }
    buffer = (buffer << 5) | val;
    bitsLeft += 5;
    if (bitsLeft >= 8) {
      bitsLeft -= 8;
      out[offset] = (buffer >>> bitsLeft) & 0xff;
      offset += 1;
    }
  }

  if (INVALID_BASE32_MOD.has(clean.length % 8)) {
    throw new Error("Base32 密钥长度无效");
  }

  return out;
}

export function encodeBase32(bytes: Uint8Array): string {
  if (bytes.length === 0) return "";
  let out = "";
  let buffer = 0;
  let bitsLeft = 0;

  for (let i = 0; i < bytes.length; i += 1) {
    buffer = (buffer << 8) | bytes[i];
    bitsLeft += 8;
    while (bitsLeft >= 5) {
      bitsLeft -= 5;
      out += BASE32_ALPHABET[(buffer >>> bitsLeft) & 0x1f];
    }
  }

  if (bitsLeft > 0) {
    out += BASE32_ALPHABET[(buffer << (5 - bitsLeft)) & 0x1f];
  }

  return out;
}

function decodeBase64Bytes(input: string): Uint8Array {
  // URLSearchParams turns literal '+' into space when copy-pasting unescaped URIs.
  const normalized = input
    .trim()
    .replace(/ /g, "+")
    .replace(/\s+/g, "")
    .replace(/-/g, "+")
    .replace(/_/g, "/");
  if (!normalized || !/^[A-Za-z0-9+/]*={0,2}$/.test(normalized)) {
    throw new Error("迁移数据不是有效的 Base64 编码");
  }
  const padLen = normalized.length % 4;
  if (padLen === 1) {
    throw new Error("迁移数据 Base64 长度无效");
  }
  const padded = padLen === 0 ? normalized : normalized + "=".repeat(4 - padLen);
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function readVarint(
  bytes: Uint8Array,
  start: number,
  end: number,
): { value: bigint; next: number } {
  let value = 0n;
  let shift = 0n;
  let pos = start;

  for (let count = 0; count < 10; count += 1) {
    if (pos >= end) {
      throw new Error("Protobuf varint 数据被截断");
    }
    const b = bytes[pos];
    pos += 1;
    if (count === 9 && b > 1) {
      throw new Error("Protobuf varint 超出 64 位范围");
    }
    value |= BigInt(b & 0x7f) << shift;
    if ((b & 0x80) === 0) {
      return { value, next: pos };
    }
    shift += 7n;
  }

  throw new Error("Protobuf varint 编码无效");
}

function skipWireValue(
  bytes: Uint8Array,
  wireType: number,
  pos: number,
  end: number,
): number {
  switch (wireType) {
    case 0:
      return readVarint(bytes, pos, end).next;
    case 1:
      if (pos + 8 > end) throw new Error("Protobuf 64 位字段被截断");
      return pos + 8;
    case 2: {
      const lenInfo = readVarint(bytes, pos, end);
      const len = Number(lenInfo.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenInfo.next + len > end) {
        throw new Error("Protobuf 长度字段越界");
      }
      return lenInfo.next + len;
    }
    case 5:
      if (pos + 4 > end) throw new Error("Protobuf 32 位字段被截断");
      return pos + 4;
    default:
      throw new Error(`不支持的 Protobuf wire type: ${wireType}`);
  }
}

function splitLabel(rawLabel: string): { labelIssuer: string; account: string } {
  const cleaned = rawLabel.trim();
  const colonIdx = cleaned.indexOf(":");
  if (colonIdx === -1) {
    return { labelIssuer: "", account: cleaned };
  }
  return {
    labelIssuer: cleaned.slice(0, colonIdx).trim(),
    account: cleaned.slice(colonIdx + 1).trim(),
  };
}

function parseStrictInt(value: string, name: string): number {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error(`${name} 必须为正整数`);
  }
  const num = Number(trimmed);
  if (!Number.isSafeInteger(num)) {
    throw new Error(`${name} 超出范围`);
  }
  return num;
}

function parseStrictCounter(value: string): bigint {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) {
    throw new Error("HOTP counter 必须为非负整数");
  }
  const num = BigInt(trimmed);
  if (num < 0n || num > MAX_UINT64) {
    throw new Error("HOTP counter 超出 64 位无符号整数范围");
  }
  return num;
}

function normalizeAlgorithm(raw: string | null): ParsedOtpAlgorithm {
  if (!raw || !raw.trim()) return "SHA1";
  const upper = raw.trim().toUpperCase().replace(/^HMAC[-_]?/, "").replace(/-/g, "");
  if (upper === "SHA1" || upper === "SHA256" || upper === "SHA512" || upper === "MD5") {
    return upper;
  }
  throw new Error(`不支持的哈希算法 "${raw}"（支持 SHA1 / SHA256 / SHA512）`);
}

function buildWarnings(secretBytes: Uint8Array, algorithm: ParsedOtpAlgorithm): {
  warnings: string[];
  unsupportedReason?: string;
} {
  const warnings: string[] = [];
  if (secretBytes.length < RECOMMENDED_SECRET_BYTES) {
    warnings.push(`密钥仅 ${secretBytes.length * 8} bit，低于常见的 80 bit 建议长度`);
  }
  // shortcut: Web Crypto HMAC does not implement MD5; upgrade to a tiny JS HMAC-MD5 only if legacy MD5 tokens are actually needed.
  if (algorithm === "MD5") {
    return {
      warnings: [...warnings, "MD5 为旧版算法，浏览器 Web Crypto 不支持实时计算"],
      unsupportedReason: "Web Crypto 不支持 HMAC-MD5 实时算码，仍可查看并导出密钥",
    };
  }
  return { warnings };
}

function makeAccountId(index: number, prefix: string): string {
  return `${prefix}-${index}`;
}

export function isOtpUri(value: string): boolean {
  const trimmed = value.trim().toLowerCase();
  return trimmed.startsWith("otpauth://") || trimmed.startsWith("otpauth-migration://");
}

export function parseOtpAuthUri(uri: string, index = 0): OtpAccount {
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new Error("otpauth URI 格式无效");
  }

  if (parsed.protocol !== "otpauth:") {
    throw new Error("协议必须是 otpauth://");
  }

  const type = parsed.hostname.toLowerCase();
  if (type !== "totp" && type !== "hotp") {
    throw new Error(`不支持的 OTP 类型 "${parsed.hostname}"（仅支持 totp / hotp）`);
  }

  const rawPath = parsed.pathname.replace(/^\/+/, "");
  let decodedLabel = rawPath;
  if (rawPath) {
    try {
      decodedLabel = decodeURIComponent(rawPath);
    } catch {
      throw new Error("账户标签 URL 编码无效");
    }
  }

  const secretParam = parsed.searchParams.get("secret");
  if (!secretParam) {
    throw new Error("缺少必填参数 secret");
  }
  const secretBytes = decodeBase32(secretParam);
  if (secretBytes.length === 0) {
    throw new Error("secret 解码结果为空");
  }
  const secretBase32 = encodeBase32(secretBytes);

  const algorithm = normalizeAlgorithm(parsed.searchParams.get("algorithm"));

  const digitsParam = parsed.searchParams.get("digits");
  const digits = digitsParam ? parseStrictInt(digitsParam, "digits") : 6;
  if (digits !== 6 && digits !== 7 && digits !== 8) {
    throw new Error(`不支持的位数 ${digits}（仅支持 6 / 7 / 8）`);
  }

  const periodParam = parsed.searchParams.get("period");
  const period = periodParam ? parseStrictInt(periodParam, "period") : 30;
  if (type === "totp" && (period < 1 || period > MAX_PERIOD)) {
    throw new Error(`period 需在 1-${MAX_PERIOD} 秒之间`);
  }

  const counterParam = parsed.searchParams.get("counter");
  const counter = counterParam ? parseStrictCounter(counterParam) : 0n;

  const { labelIssuer, account } = splitLabel(decodedLabel);
  const queryIssuer = parsed.searchParams.get("issuer")?.trim() ?? "";
  const issuer = queryIssuer || labelIssuer;
  const displayAccount = account || (queryIssuer ? "" : labelIssuer) || "未命名账户";
  const label = issuer && account ? `${issuer}:${account}` : decodedLabel || displayAccount;

  const { warnings, unsupportedReason } = buildWarnings(secretBytes, algorithm);
  if (queryIssuer && labelIssuer && queryIssuer !== labelIssuer) {
    warnings.push(`标签发行方 "${labelIssuer}" 与 issuer 参数 "${queryIssuer}" 不一致，已优先采用参数值`);
  }
  if (type === "hotp" && counterParam === null) {
    warnings.push("HOTP 缺少 counter 参数，已默认从 0 开始");
  }

  return {
    id: makeAccountId(index, "otpauth"),
    type,
    label,
    account: displayAccount,
    issuer,
    secretBase32,
    secretBytes,
    algorithm,
    digits,
    period: type === "totp" ? period : 30,
    counter,
    source: "otpauth",
    rawInput: uri.trim(),
    warnings,
    unsupportedReason,
  };
}

function parseMigrationEntry(
  bytes: Uint8Array,
  start: number,
  end: number,
  index: number,
  rawInput: string,
): OtpAccount {
  let secretBytes: Uint8Array | null = null;
  let name = "";
  let issuerField = "";
  let algorithmEnum = 1;
  let digitsEnum = 1;
  let typeEnum = 2;
  let counter = 0n;

  let pos = start;
  while (pos < end) {
    const tagInfo = readVarint(bytes, pos, end);
    pos = tagInfo.next;
    const fieldNumber = Number(tagInfo.value >> 3n);
    const wireType = Number(tagInfo.value & 0x7n);

    if (fieldNumber === 0) {
      throw new Error("Protobuf 字段编号无效");
    }

    if (fieldNumber === 1 && wireType === 2) {
      const lenInfo = readVarint(bytes, pos, end);
      const len = Number(lenInfo.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenInfo.next + len > end) {
        throw new Error("迁移条目 secret 长度越界");
      }
      secretBytes = bytes.slice(lenInfo.next, lenInfo.next + len);
      pos = lenInfo.next + len;
    } else if (fieldNumber === 2 && wireType === 2) {
      const lenInfo = readVarint(bytes, pos, end);
      const len = Number(lenInfo.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenInfo.next + len > end) {
        throw new Error("迁移条目 name 长度越界");
      }
      name = TEXT_DECODER.decode(bytes.subarray(lenInfo.next, lenInfo.next + len));
      pos = lenInfo.next + len;
    } else if (fieldNumber === 3 && wireType === 2) {
      const lenInfo = readVarint(bytes, pos, end);
      const len = Number(lenInfo.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenInfo.next + len > end) {
        throw new Error("迁移条目 issuer 长度越界");
      }
      issuerField = TEXT_DECODER.decode(bytes.subarray(lenInfo.next, lenInfo.next + len));
      pos = lenInfo.next + len;
    } else if (fieldNumber === 4 && wireType === 0) {
      const val = readVarint(bytes, pos, end);
      algorithmEnum = Number(val.value);
      pos = val.next;
    } else if (fieldNumber === 5 && wireType === 0) {
      const val = readVarint(bytes, pos, end);
      digitsEnum = Number(val.value);
      pos = val.next;
    } else if (fieldNumber === 6 && wireType === 0) {
      const val = readVarint(bytes, pos, end);
      typeEnum = Number(val.value);
      pos = val.next;
    } else if (fieldNumber === 7 && wireType === 0) {
      const val = readVarint(bytes, pos, end);
      counter = val.value;
      pos = val.next;
    } else {
      pos = skipWireValue(bytes, wireType, pos, end);
    }
  }

  if (!secretBytes || secretBytes.length === 0) {
    throw new Error(`第 ${index + 1} 条迁移记录缺少 secret`);
  }

  let algorithm: ParsedOtpAlgorithm;
  switch (algorithmEnum) {
    case 0:
    case 1:
      algorithm = "SHA1";
      break;
    case 2:
      algorithm = "SHA256";
      break;
    case 3:
      algorithm = "SHA512";
      break;
    case 4:
      algorithm = "MD5";
      break;
    default:
      throw new Error(`第 ${index + 1} 条迁移记录包含未知算法枚举 ${algorithmEnum}`);
  }

  let digits: number;
  switch (digitsEnum) {
    case 0:
    case 1:
      digits = 6;
      break;
    case 2:
      digits = 8;
      break;
    default:
      throw new Error(`第 ${index + 1} 条迁移记录包含未知位数枚举 ${digitsEnum}`);
  }

  let type: OtpType;
  switch (typeEnum) {
    case 1:
      type = "hotp";
      break;
    case 0:
    case 2:
      type = "totp";
      break;
    default:
      throw new Error(`第 ${index + 1} 条迁移记录包含未知 OTP 类型枚举 ${typeEnum}`);
  }

  const { labelIssuer, account } = splitLabel(name);
  const issuer = issuerField.trim() || labelIssuer;
  const displayAccount = account || name.trim() || `迁移账户 #${index + 1}`;
  const label = issuer && account ? `${issuer}:${account}` : name.trim() || displayAccount;
  const { warnings, unsupportedReason } = buildWarnings(secretBytes, algorithm);

  return {
    id: makeAccountId(index, "migration"),
    type,
    label,
    account: displayAccount,
    issuer,
    secretBase32: encodeBase32(secretBytes),
    secretBytes,
    algorithm,
    digits,
    period: 30,
    counter,
    source: "migration",
    rawInput,
    warnings,
    unsupportedReason,
  };
}

export function parseOtpMigrationUri(uri: string, startIndex = 0): OtpAccount[] {
  let parsed: URL;
  try {
    parsed = new URL(uri.trim());
  } catch {
    throw new Error("otpauth-migration URI 格式无效");
  }

  if (parsed.protocol !== "otpauth-migration:") {
    throw new Error("协议必须是 otpauth-migration://");
  }

  const dataParam = parsed.searchParams.get("data");
  if (!dataParam) {
    throw new Error("缺少必填参数 data");
  }

  const bytes = decodeBase64Bytes(dataParam);
  const accounts: OtpAccount[] = [];
  let pos = 0;
  const end = bytes.length;

  while (pos < end) {
    const tagInfo = readVarint(bytes, pos, end);
    pos = tagInfo.next;
    const fieldNumber = Number(tagInfo.value >> 3n);
    const wireType = Number(tagInfo.value & 0x7n);

    if (fieldNumber === 0) {
      throw new Error("Protobuf 字段编号无效");
    }

    if (fieldNumber === 1 && wireType === 2) {
      const lenInfo = readVarint(bytes, pos, end);
      const len = Number(lenInfo.value);
      if (!Number.isSafeInteger(len) || len < 0 || lenInfo.next + len > end) {
        throw new Error("迁移 payload 条目长度越界");
      }
      accounts.push(
        parseMigrationEntry(
          bytes,
          lenInfo.next,
          lenInfo.next + len,
          startIndex + accounts.length,
          uri.trim(),
        ),
      );
      pos = lenInfo.next + len;
    } else {
      pos = skipWireValue(bytes, wireType, pos, end);
    }
  }

  if (accounts.length === 0) {
    throw new Error("迁移数据中未找到任何 2FA 账户");
  }

  return accounts;
}

export function parseOtpInput(
  raw: string,
  defaults: RawOtpDefaults = {},
): OtpParseResult {
  const lines = raw.split(/\r?\n/);
  const accounts: OtpAccount[] = [];
  const errors: OtpParseError[] = [];

  const fallbackType: OtpType = defaults.type ?? "totp";
  const fallbackAlgo: OtpAlgorithm = defaults.algorithm ?? "SHA1";
  const fallbackDigits = defaults.digits === 7 || defaults.digits === 8 ? defaults.digits : 6;
  const fallbackPeriod =
    defaults.period && Number.isInteger(defaults.period) && defaults.period >= 1 && defaults.period <= MAX_PERIOD
      ? defaults.period
      : 30;
  const fallbackCounter =
    typeof defaults.counter === "bigint"
      ? defaults.counter < 0n ? 0n : defaults.counter
      : BigInt(Math.max(0, Math.floor(defaults.counter ?? 0)));

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i].trim();
    if (!line) continue;

    const lower = line.toLowerCase();
    try {
      if (lower.startsWith("otpauth://")) {
        accounts.push(parseOtpAuthUri(line, accounts.length));
      } else if (lower.startsWith("otpauth-migration://")) {
        accounts.push(...parseOtpMigrationUri(line, accounts.length));
      } else if (/^[a-z][a-z0-9+.-]*:\/\//i.test(line)) {
        throw new Error("仅支持 otpauth://、otpauth-migration:// 或纯 Base32 密钥");
      } else {
        const secretBytes = decodeBase32(line);
        if (secretBytes.length < MIN_RAW_SECRET_BYTES) {
          throw new Error(`纯 Base32 密钥过短（至少 ${MIN_RAW_SECRET_BYTES} 字节，约 8 个字符）`);
        }
        const secretBase32 = encodeBase32(secretBytes);
        const { warnings } = buildWarnings(secretBytes, fallbackAlgo);
        accounts.push({
          id: makeAccountId(accounts.length, "raw"),
          type: fallbackType,
          label: `手动密钥 #${accounts.length + 1}`,
          account: `密钥 #${accounts.length + 1}`,
          issuer: "Base32",
          secretBase32,
          secretBytes,
          algorithm: fallbackAlgo,
          digits: fallbackDigits,
          period: fallbackPeriod,
          counter: fallbackCounter,
          source: "raw",
          rawInput: line,
          warnings,
        });
      }
    } catch (error) {
      errors.push({
        line: i + 1,
        raw: line,
        message: error instanceof Error ? error.message : "解析失败",
      });
    }
  }

  return { accounts, errors };
}

export function buildOtpAuthUri(account: Pick<
  OtpAccount,
  "type" | "issuer" | "account" | "secretBase32" | "algorithm" | "digits" | "period" | "counter"
>): string {
  const issuer = account.issuer.trim();
  const acct = account.account.trim() || "account";
  const pathLabel = issuer
    ? `${encodeURIComponent(issuer)}:${encodeURIComponent(acct)}`
    : encodeURIComponent(acct);

  const params = new URLSearchParams();
  params.set("secret", normalizeBase32(account.secretBase32));
  if (issuer) params.set("issuer", issuer);
  params.set("algorithm", account.algorithm);
  params.set("digits", String(account.digits));
  if (account.type === "totp") {
    params.set("period", String(account.period));
  } else {
    params.set("counter", account.counter.toString());
  }

  return `otpauth://${account.type}/${pathLabel}?${params.toString()}`;
}

function toWebCryptoHash(algorithm: OtpAlgorithm): "SHA-1" | "SHA-256" | "SHA-512" {
  switch (algorithm) {
    case "SHA1":
      return "SHA-1";
    case "SHA256":
      return "SHA-256";
    case "SHA512":
      return "SHA-512";
  }
}

async function importOtpHmacKey(
  secret: Uint8Array,
  algorithm: OtpAlgorithm,
): Promise<CryptoKey> {
  const keyBytes = new Uint8Array(secret.length);
  keyBytes.set(secret);
  return globalThis.crypto.subtle.importKey(
    "raw",
    keyBytes.buffer,
    { name: "HMAC", hash: toWebCryptoHash(algorithm) },
    false,
    ["sign"],
  );
}

async function signHotpWithKey(
  cryptoKey: CryptoKey,
  counterBig: bigint,
  digits: number,
): Promise<string> {
  if (counterBig < 0n || counterBig > MAX_UINT64) {
    throw new Error("counter 超出 64 位无符号整数范围");
  }

  const counterBuf = new ArrayBuffer(8);
  new DataView(counterBuf).setBigUint64(0, counterBig, false);

  const sig = new Uint8Array(
    await globalThis.crypto.subtle.sign("HMAC", cryptoKey, counterBuf),
  );

  const offset = sig[sig.length - 1] & 0x0f;
  const binary =
    ((sig[offset] & 0x7f) << 24) |
    ((sig[offset + 1] & 0xff) << 16) |
    ((sig[offset + 2] & 0xff) << 8) |
    (sig[offset + 3] & 0xff);

  const mod = 10 ** digits;
  return String(binary % mod).padStart(digits, "0");
}

export async function generateHotp(
  secret: Uint8Array,
  counter: bigint | number,
  opts: { algorithm?: OtpAlgorithm; digits?: number } = {},
): Promise<string> {
  const algorithm = opts.algorithm ?? "SHA1";
  const digits = opts.digits ?? 6;
  if (digits !== 6 && digits !== 7 && digits !== 8) {
    throw new Error(`不支持的位数 ${digits}`);
  }
  const counterBig = typeof counter === "bigint" ? counter : BigInt(counter);
  if (counterBig < 0n || counterBig > MAX_UINT64) {
    throw new Error("counter 超出 64 位无符号整数范围");
  }

  const cryptoKey = await importOtpHmacKey(secret, algorithm);
  return signHotpWithKey(cryptoKey, counterBig, digits);
}

export async function generateTotp(
  secret: Uint8Array,
  timestampMs: number = Date.now(),
  opts: { algorithm?: OtpAlgorithm; digits?: number; period?: number } = {},
): Promise<TotpResult> {
  const algorithm = opts.algorithm ?? "SHA1";
  const digits = opts.digits ?? 6;
  const period = opts.period ?? 30;
  if (digits !== 6 && digits !== 7 && digits !== 8) {
    throw new Error(`不支持的位数 ${digits}`);
  }
  if (!Number.isInteger(period) || period < 1 || period > MAX_PERIOD) {
    throw new Error(`period 需在 1-${MAX_PERIOD} 秒之间`);
  }

  const epochSec = Math.floor(timestampMs / 1000);
  const step = Math.floor(epochSec / period);
  const elapsed = ((epochSec % period) + period) % period;
  const remaining = period - elapsed;

  const cryptoKey = await importOtpHmacKey(secret, algorithm);
  const [code, nextCode] = await Promise.all([
    signHotpWithKey(cryptoKey, BigInt(step), digits),
    signHotpWithKey(cryptoKey, BigInt(step + 1), digits),
  ]);

  return { code, nextCode, remaining, period, step };
}

export function formatOtpCode(code: string): string {
  if (code.length === 6) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 7) return `${code.slice(0, 3)} ${code.slice(3)}`;
  if (code.length === 8) return `${code.slice(0, 4)} ${code.slice(4)}`;
  return code;
}

export function maskSecret(secretBase32: string): string {
  if (secretBase32.length <= 8) return "•".repeat(secretBase32.length);
  return `${secretBase32.slice(0, 4)} ${"•".repeat(Math.min(12, secretBase32.length - 8))} ${secretBase32.slice(-4)}`;
}
