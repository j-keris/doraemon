import type { VpnConnection, VpnTrafficPoint, VpnTrafficUpdate } from "@/types/tools";

export const MAX_VPN_LOG_LINES = 500;
export const MAX_VPN_FILES = 20;
export const MAX_VPN_FILE_BYTES = 1024 * 1024;
const MAX_VPN_TRAFFIC_POINTS = 120;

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
