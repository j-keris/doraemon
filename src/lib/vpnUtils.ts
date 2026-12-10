import type { VpnConnection, VpnFile, VpnTrafficPoint, VpnTrafficUpdate } from "@/types/tools";

export const MAX_VPN_LOG_LINES = 500;
export const MAX_VPN_FILES = 20;
export const MAX_VPN_FILE_BYTES = 1024 * 1024;
export const MAX_VPN_TOTAL_BYTES = 4 * MAX_VPN_FILE_BYTES;
const MAX_VPN_TRAFFIC_POINTS = 120;

const utf8Encoder = new TextEncoder();
const utf8FatalDecoder = new TextDecoder("utf-8", { fatal: true });

export const VPN_STATUS_NAMES: Record<string, string> = {
  connected: "隧道已连接",
  connecting: "连接中",
  stopping: "停止中",
  disconnected: "未连接",
  error: "连接失败",
};

export const VPN_PHASE_NAMES: Record<string, string> = {
  CONNECTING: "连接中",
  RESOLVE: "解析地址",
  TCP_CONNECT: "TCP 连接",
  WAIT: "等待服务器响应",
  AUTH: "身份验证",
  AUTH_PENDING: "等待验证",
  GET_CONFIG: "获取配置",
  ASSIGN_IP: "分配 IP",
  ADD_ROUTES: "添加路由",
  CONNECTED: "已连接",
  RECONNECTING: "重新连接",
  EXITING: "正在退出",
};

export const VPN_DETAIL_NAMES: Record<string, string> = {
  SUCCESS: "成功",
  ERROR: "错误",
  SIGTERM: "已终止",
  SIGHUP: "重启",
  SIGUSR1: "重启",
  "ping-restart": "心跳超时重连",
  "tls-error": "TLS 错误",
  "connection-reset": "连接被重置",
  "auth-failure": "认证失败",
  init_instance: "初始化",
  "exit-with-notification": "服务端通知退出",
};

export function formatTransferRate(bytesPerSecond: number): string {
  const safe = Number.isFinite(bytesPerSecond) && bytesPerSecond > 0 ? bytesPerSecond : 0;
  return safe >= 1048576 ? `${(safe / 1048576).toFixed(1)} MB` : `${(safe / 1024).toFixed(1)} KB`;
}

export function encodeBytesBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunkSize = 0x8000;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const chunk = bytes.subarray(i, i + chunkSize);
    binary += String.fromCharCode(...chunk);
  }
  return btoa(binary);
}

export function decodeBase64Bytes(base64: string): Uint8Array {
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

export interface VpnTextFormat {
  hasBom: boolean;
  lineEnding: "lf" | "crlf";
}

export interface VpnEditorFile {
  name: string;
  baseContent: string;
  editable: boolean;
  invalidBase64: boolean;
  baseText: string;
  draftText: string;
  format: VpnTextFormat;
  baseByteLength: number;
  byteLength: number;
  batchSeq: number;
}

const DEFAULT_TEXT_FORMAT: VpnTextFormat = { hasBom: false, lineEnding: "lf" };

export function encodeTextBase64(text: string): string {
  return encodeBytesBase64(utf8Encoder.encode(text));
}

export function applyVpnTextLineEnding(text: string, lineEnding: "lf" | "crlf"): string {
  if (lineEnding !== "crlf" || text.length === 0) return text;
  return text.replace(/\r?\n/g, "\r\n");
}

export function encodeVpnFileTextBytes(
  text: string,
  format: VpnTextFormat = DEFAULT_TEXT_FORMAT,
): Uint8Array {
  if (text.length === 0) return new Uint8Array(0);
  const bodyBytes = utf8Encoder.encode(applyVpnTextLineEnding(text, format.lineEnding));
  if (!format.hasBom) return bodyBytes;
  const out = new Uint8Array(3 + bodyBytes.length);
  out[0] = 0xef;
  out[1] = 0xbb;
  out[2] = 0xbf;
  out.set(bodyBytes, 3);
  return out;
}

export function getVpnTextByteLength(
  text: string,
  format: VpnTextFormat = DEFAULT_TEXT_FORMAT,
): number {
  if (text.length === 0) return 0;
  let bytes = format.hasBom ? 3 : 0;
  const isCrlf = format.lineEnding === "crlf";
  for (let i = 0; i < text.length; i += 1) {
    const code = text.charCodeAt(i);
    if (code <= 0x7f) {
      bytes += 1;
      if (isCrlf && code === 0x0a && (i === 0 || text.charCodeAt(i - 1) !== 0x0d)) {
        bytes += 1;
      }
    } else if (code <= 0x7ff) {
      bytes += 2;
    } else if (code >= 0xd800 && code <= 0xdbff) {
      if (i + 1 < text.length) {
        const next = text.charCodeAt(i + 1);
        if (next >= 0xdc00 && next <= 0xdfff) {
          bytes += 4;
          i += 1;
          continue;
        }
      }
      bytes += 3;
    } else {
      bytes += 3;
    }
  }
  return bytes;
}

export function countTextLines(text: string): number {
  if (text.length === 0) return 0;
  let lines = 1;
  let idx = text.indexOf("\n");
  while (idx !== -1) {
    lines += 1;
    idx = text.indexOf("\n", idx + 1);
  }
  return lines;
}

export type VpnDecodedFileText =
  | { editable: true; text: string; byteLength: number; format: VpnTextFormat }
  | { editable: false; byteLength: number; invalidBase64?: boolean };

function detectTextLineEnding(rawText: string): "lf" | "crlf" {
  let hasCrlf = false;
  for (let i = 0; i < rawText.length; i += 1) {
    if (rawText.charCodeAt(i) === 0x0a) {
      if (i > 0 && rawText.charCodeAt(i - 1) === 0x0d) {
        hasCrlf = true;
      } else {
        return "lf";
      }
    }
  }
  return hasCrlf ? "crlf" : "lf";
}

export function decodeVpnFileBytes(bytes: Uint8Array): VpnDecodedFileText {
  if (bytes.includes(0)) {
    return { editable: false, byteLength: bytes.byteLength };
  }
  const hasBom =
    bytes.length >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf;
  const contentBytes = hasBom ? bytes.subarray(3) : bytes;
  try {
    const rawText = utf8FatalDecoder.decode(contentBytes);
    const lineEnding = detectTextLineEnding(rawText);
    const text = rawText.replace(/\r\n/g, "\n");
    return {
      editable: true,
      text,
      byteLength: bytes.byteLength,
      format: { hasBom, lineEnding },
    };
  } catch {
    return { editable: false, byteLength: bytes.byteLength };
  }
}

export function decodeVpnFileText(base64: string): VpnDecodedFileText {
  let bytes: Uint8Array;
  try {
    bytes = decodeBase64Bytes(base64);
  } catch {
    return { editable: false, byteLength: 0, invalidBase64: true };
  }
  return decodeVpnFileBytes(bytes);
}

export function createVpnEditorFileFromBytes(
  name: string,
  bytes: Uint8Array,
  batchSeq = 0,
): VpnEditorFile {
  const decoded = decodeVpnFileBytes(bytes);
  const baseContent = encodeBytesBase64(bytes);
  if (decoded.editable) {
    return {
      name,
      baseContent,
      editable: true,
      invalidBase64: false,
      baseText: decoded.text,
      draftText: decoded.text,
      format: decoded.format,
      baseByteLength: decoded.byteLength,
      byteLength: decoded.byteLength,
      batchSeq,
    };
  }
  return {
    name,
    baseContent,
    editable: false,
    invalidBase64: false,
    baseText: "",
    draftText: "",
    format: DEFAULT_TEXT_FORMAT,
    baseByteLength: decoded.byteLength,
    byteLength: decoded.byteLength,
    batchSeq,
  };
}

export function createVpnEditorFileFromBase64(file: VpnFile): VpnEditorFile {
  const decoded = decodeVpnFileText(file.content);
  if (decoded.editable) {
    return {
      name: file.name,
      baseContent: file.content,
      editable: true,
      invalidBase64: false,
      baseText: decoded.text,
      draftText: decoded.text,
      format: decoded.format,
      baseByteLength: decoded.byteLength,
      byteLength: decoded.byteLength,
      batchSeq: 0,
    };
  }
  return {
    name: file.name,
    baseContent: file.content,
    editable: false,
    invalidBase64: Boolean(decoded.invalidBase64),
    baseText: "",
    draftText: "",
    format: DEFAULT_TEXT_FORMAT,
    baseByteLength: decoded.byteLength,
    byteLength: decoded.byteLength,
    batchSeq: 0,
  };
}

export function isVpnEditorFileModified(file: VpnEditorFile): boolean {
  return file.editable && file.draftText !== file.baseText;
}

export function formatVpnFileSize(bytes: number): string {
  const safe = Number.isFinite(bytes) && bytes > 0 ? bytes : 0;
  if (safe < 1024) return `${Math.round(safe)} B`;
  if (safe < 1024 * 1024) return `${(safe / 1024).toFixed(1)} KB`;
  return `${(safe / (1024 * 1024)).toFixed(2)} MB`;
}

export function selectPreferredVpnFile<T extends { name: string }>(
  files: readonly T[],
  currentName: string | null,
): string | null {
  if (currentName && files.some((f) => f.name === currentName)) {
    return currentName;
  }
  return files.find((f) => /\.ovpn$/i.test(f.name))?.name ?? files[0]?.name ?? null;
}

export function mergeVpnEditorFiles(
  previous: readonly VpnEditorFile[],
  incoming: readonly VpnEditorFile[],
): { ok: true; files: VpnEditorFile[] } | { ok: false; error: string } {
  const previousByName = new Map<string, VpnEditorFile>();
  for (const file of previous) {
    previousByName.set(file.name, file);
  }
  const effectiveIncoming = new Map<string, VpnEditorFile>();
  for (const file of incoming) {
    const existing = previousByName.get(file.name);
    if (existing && existing.batchSeq > file.batchSeq) {
      continue;
    }
    effectiveIncoming.set(file.name, file);
  }
  const merged = [
    ...previous.filter((p) => !effectiveIncoming.has(p.name)),
    ...effectiveIncoming.values(),
  ];
  if (merged.length > MAX_VPN_FILES) {
    return { ok: false, error: `最多只能导入 ${MAX_VPN_FILES} 个文件` };
  }
  return { ok: true, files: merged };
}

export type MaterializeVpnFilesResult =
  | { ok: true; files: VpnFile[] }
  | { ok: false; error: string };

export function materializeVpnFilesForSave(
  files: readonly VpnEditorFile[],
): MaterializeVpnFilesResult {
  if (files.length > MAX_VPN_FILES) {
    return { ok: false, error: `最多只能导入 ${MAX_VPN_FILES} 个文件` };
  }
  let totalBytes = 0;
  const output: VpnFile[] = [];
  for (const file of files) {
    if (file.invalidBase64) {
      return { ok: false, error: `文件「${file.name}」内容无效` };
    }
    const modified = isVpnEditorFileModified(file);
    const byteLength = modified
      ? getVpnTextByteLength(file.draftText, file.format)
      : file.baseByteLength;
    if (byteLength === 0) {
      return {
        ok: false,
        error: `文件「${file.name}」内容不能为空，请填写内容或移除该文件`,
      };
    }
    if (byteLength > MAX_VPN_FILE_BYTES) {
      return {
        ok: false,
        error: `文件「${file.name}」超过 1 MB 单文件大小限制`,
      };
    }
    totalBytes += byteLength;
    if (totalBytes > MAX_VPN_TOTAL_BYTES) {
      return { ok: false, error: "VPN 文件总大小不能超过 4 MB" };
    }
    output.push({
      name: file.name,
      content: modified
        ? encodeBytesBase64(encodeVpnFileTextBytes(file.draftText, file.format))
        : file.baseContent,
    });
  }
  return { ok: true, files: output };
}

export function getVpnErrorMessage(err: unknown): string {
  if (err instanceof Error && err.message) return err.message;
  if (typeof err === "string" && err.trim()) return err.trim();
  return String(err);
}

function areStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (a[i] !== b[i]) return false;
  }
  return true;
}

function areHistoryArraysEqual(
  a: readonly VpnTrafficPoint[],
  b: readonly VpnTrafficPoint[],
): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i += 1) {
    if (
      a[i].time !== b[i].time ||
      a[i].download !== b[i].download ||
      a[i].upload !== b[i].upload
    ) {
      return false;
    }
  }
  return true;
}

function isSameVpnConnection(existing: VpnConnection, candidate: VpnConnection): boolean {
  return (
    existing.name === candidate.name &&
    existing.status === candidate.status &&
    existing.phase === candidate.phase &&
    existing.detail === candidate.detail &&
    existing.error === candidate.error &&
    existing.received === candidate.received &&
    existing.sent === candidate.sent &&
    existing.upload === candidate.upload &&
    existing.download === candidate.download &&
    existing.connectedAt === candidate.connectedAt &&
    existing.disconnectedAt === candidate.disconnectedAt &&
    existing.autoConnect === candidate.autoConnect &&
    existing.autoReconnect === candidate.autoReconnect &&
    existing.trafficSession === candidate.trafficSession &&
    existing.sampleCount === candidate.sampleCount &&
    existing.logCount === candidate.logCount &&
    areStringArraysEqual(existing.logs ?? [], candidate.logs ?? []) &&
    areStringArraysEqual(existing.routes, candidate.routes) &&
    areStringArraysEqual(existing.discoveredRoutes, candidate.discoveredRoutes) &&
    areStringArraysEqual(existing.warnings, candidate.warnings) &&
    areHistoryArraysEqual(existing.history, candidate.history)
  );
}

/**
 * Merges incoming lightweight VPN state snapshots while preserving previously fetched
 * log arrays and object identity for unchanged cards.
 */
export function mergeIncomingVpnList(
  prev: VpnConnection[],
  incoming: VpnConnection[],
): VpnConnection[] {
  const prevById = new Map(prev.map((item) => [item.id, item]));
  let anyChanged = prev.length !== incoming.length;
  const merged = incoming.map((next, index) => {
    const existing = prevById.get(next.id);
    if (existing && existing.trafficSession > next.trafficSession) {
      if (prev[index] !== existing) anyChanged = true;
      return existing;
    }
    const nextLogs = Array.isArray(next.logs) ? next.logs : undefined;
    const logs =
      nextLogs && nextLogs.length > 0
        ? nextLogs
        : existing?.logs?.length
          ? existing.logs
          : (nextLogs ?? []);
    const candidate: VpnConnection = {
      ...next,
      logs,
      routes: Array.isArray(next.routes) ? next.routes : (existing?.routes ?? []),
      discoveredRoutes: Array.isArray(next.discoveredRoutes)
        ? next.discoveredRoutes
        : (existing?.discoveredRoutes ?? []),
      history: Array.isArray(next.history) ? next.history : (existing?.history ?? []),
      warnings: Array.isArray(next.warnings) ? next.warnings : (existing?.warnings ?? []),
    };
    if (existing && existing.trafficSession === next.trafficSession) {
      candidate.logCount = Math.max(next.logCount, existing.logCount);
      if (existing.sampleCount > next.sampleCount) {
        candidate.sampleCount = existing.sampleCount;
        candidate.received = existing.received;
        candidate.sent = existing.sent;
        candidate.upload = existing.upload;
        candidate.download = existing.download;
        candidate.history = existing.history;
      }
    }
    if (existing && isSameVpnConnection(existing, candidate)) {
      if (prev[index] !== existing) anyChanged = true;
      return existing;
    }
    anyChanged = true;
    return candidate;
  });
  return anyChanged ? merged : prev;
}

export function mergeVpnTraffic(prev: VpnConnection[], updates: VpnTrafficUpdate[]) {
  const byId = new Map(updates.map((update) => [update.id, update]));
  let changed = false;
  let needsSnapshot = false;
  const merged = prev.map((connection) => {
    const update = byId.get(connection.id);
    if (!update) return connection;
    byId.delete(connection.id);
    if (update.trafficSession > connection.trafficSession) {
      needsSnapshot = true;
      return connection;
    }
    if (update.trafficSession < connection.trafficSession) return connection;

    const missing = update.sampleCount - connection.sampleCount;
    const logCount = Math.max(connection.logCount, update.logCount);
    if (missing <= 0) {
      if (logCount === connection.logCount) return connection;
      changed = true;
      return { ...connection, logCount };
    }
    if (missing > update.samples.length && update.samples.length < MAX_VPN_TRAFFIC_POINTS) {
      needsSnapshot = true;
      return connection;
    }

    changed = true;
    const samples = update.samples.slice(-missing);
    return {
      ...connection,
      sampleCount: update.sampleCount,
      received: update.received,
      sent: update.sent,
      upload: update.upload,
      download: update.download,
      logCount,
      history: [...connection.history, ...samples].slice(-MAX_VPN_TRAFFIC_POINTS),
    };
  });
  return { items: changed ? merged : prev, needsSnapshot: needsSnapshot || byId.size > 0 };
}
