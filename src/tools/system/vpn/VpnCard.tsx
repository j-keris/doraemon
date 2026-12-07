import React, { useEffect, useState } from "react";
import {
  AlertCircle,
  Clock,
  FileText,
  Link2,
  Lock,
  Pencil,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Unlink2,
  XCircle,
  Zap,
} from "lucide-react";
import { Badge, Button, Toggle } from "@/components/ui";
import { VPN_DETAIL_NAMES, VPN_PHASE_NAMES, VPN_STATUS_NAMES } from "@/lib/vpnUtils";
import { TrafficChart } from "@/tools/system/vpn/TrafficChart";
import type { VpnConnection } from "@/types/tools";

interface VpnCardProps {
  connection: VpnConnection;
  busy: boolean;
  isDark: boolean;
  globalAutoConnect: boolean;
  onToggle: (conn: VpnConnection) => void;
  onReconnect: (conn: VpnConnection) => void;
  onShowLogs: (conn: VpnConnection) => void;
  onEdit: (conn: VpnConnection) => void;
  onDelete: (conn: VpnConnection) => void;
  onToggleAutoConnect: (conn: VpnConnection, enabled: boolean) => void;
}

export const VpnCard = React.memo(function VpnCard({
  connection: p,
  busy,
  isDark,
  globalAutoConnect,
  onToggle,
  onReconnect,
  onShowLogs,
  onEdit,
  onDelete,
  onToggleAutoConnect,
}: VpnCardProps) {
  const [confirmDelete, setConfirmDelete] = useState(false);

  const phaseText = VPN_PHASE_NAMES[p.phase] || p.phase;
  const detailText = VPN_DETAIL_NAMES[p.detail] || p.detail;
  const active = !["disconnected", "error"].includes(p.status);
  const isConnected = p.status === "connected";
  const isConnecting = p.status === "connecting";
  const isStopping = p.status === "stopping";
  const isError = p.status === "error";
  const autoConnectEnabled = p.autoConnect !== false;
  const autoConnectTitle = globalAutoConnect
    ? autoConnectEnabled
      ? "已开启开机自启：应用启动自动连接 VPN 时将自动连接此节点"
      : "已关闭开机自启：应用启动自动连接 VPN 时跳过此节点（仍可手动连接）"
    : autoConnectEnabled
      ? "已开启此节点开机自启（需在「设置 → 常规行为」开启「自动连接 VPN」后随启动生效）"
      : "已关闭此节点开机自启（开启全局「自动连接 VPN」后启动时也不会自动连接此节点）";

  useEffect(() => {
    if (active && confirmDelete) setConfirmDelete(false);
  }, [active, confirmDelete]);

  const seconds = p.connectedAt
    ? Math.max(0, Math.floor(((p.disconnectedAt || Date.now()) - p.connectedAt) / 1000))
    : 0;

  const badgeTone = isConnected
    ? "green"
    : isConnecting || isStopping
      ? "amber"
      : isError
        ? "red"
        : "neutral";

  const iconBoxClass = isConnected
    ? "border-emerald-500/25 bg-emerald-500/10 text-emerald-600 dark:text-emerald-400"
    : isConnecting || isStopping
      ? "border-amber-500/25 bg-amber-500/10 text-amber-600 dark:text-amber-400"
      : isError
        ? "border-rose-500/25 bg-rose-500/10 text-rose-600 dark:text-rose-400"
        : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-muted)]";

  const dotClass = isConnected
    ? "bg-emerald-500"
    : isConnecting || isStopping
      ? "bg-amber-500 animate-pulse"
      : isError
        ? "bg-rose-500"
        : "bg-[var(--text-muted)]";

  return (
    <div className="relative flex flex-col justify-between overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] transition-colors duration-150 hover:border-[var(--border-strong)]">
      <div className="flex flex-1 flex-col gap-3.5 p-4">
        {/* Header: Title + Status Pill */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg border transition-colors ${iconBoxClass}`}
            >
              {isConnected ? (
                <ShieldCheck className="h-4 w-4" />
              ) : isConnecting ? (
                <RefreshCw className="h-4 w-4 animate-spin" />
              ) : isError ? (
                <XCircle className="h-4 w-4" />
              ) : (
                <Lock className="h-4 w-4" />
              )}
            </div>
            <div className="min-w-0 flex-1">
              <h3
                className="m-0 truncate text-[14.5px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]"
                title={p.name}
              >
                {p.name}
              </h3>
            </div>
          </div>

          <Badge tone={badgeTone} className="shrink-0 gap-1.5 px-2.5 py-0.5 text-[11px]">
            <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
            {VPN_STATUS_NAMES[p.status] || p.status}
          </Badge>
        </div>

        {/* Live Traffic Waveform Chart */}
        <TrafficChart
          history={p.history}
          download={p.download}
          upload={p.upload}
          isDark={isDark}
        />

        {/* Error Alert */}
        {p.error && (
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/28 bg-rose-500/10 px-3 py-2 text-[12px] text-rose-700 dark:text-rose-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-all leading-relaxed">{p.error}</span>
          </div>
        )}

        {/* Metadata Blocks Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)]">
              <Clock className="h-3 w-3 text-[var(--text-muted)]" />
              <span>
                {active ? `连接 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : "未在线"}
              </span>
            </span>

            {p.autoReconnect && (
              <span className="inline-flex items-center gap-1 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)]">
                <Zap className="h-3 w-3 text-[var(--text-muted)]" />
                <span>自动重连</span>
              </span>
            )}

            {p.phase && (
              <span
                className="inline-flex max-w-full items-center gap-1.5 truncate rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-1 font-mono text-[11px] text-[var(--text-secondary)]"
                title={`${phaseText}${detailText ? ` · ${detailText}` : ""}`}
              >
                <span className="font-medium text-[var(--text-primary)]">{phaseText}</span>
                {p.detail && (
                  <>
                    <span className="opacity-40">·</span>
                    <span className="truncate">{detailText}</span>
                  </>
                )}
              </span>
            )}
          </div>

          <span
            title={autoConnectTitle}
            className={`ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-lg border px-2 py-[3px] text-[11px] select-none transition-colors ${
              autoConnectEnabled
                ? "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)]"
                : "border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 text-[var(--text-muted)]"
            }`}
          >
            <span>开机自启</span>
            <Toggle
              size="sm"
              checked={autoConnectEnabled}
              disabled={busy}
              label={`${p.name} 开机自启`}
              onChange={(checked) => onToggleAutoConnect(p, checked)}
            />
          </span>
        </div>
      </div>

      {/* Card Footer Actions */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-4 py-2.5">
        <Button
          size="xs"
          variant={active ? "danger" : "primary"}
          disabled={busy}
          onClick={() => onToggle(p)}
          className="px-3.5"
        >
          {busy ? (
            <RefreshCw className="h-3.5 w-3.5 animate-spin" />
          ) : active ? (
            <Unlink2 className="h-3.5 w-3.5" />
          ) : (
            <Link2 className="h-3.5 w-3.5" />
          )}
          <span>{active ? "断开" : "连接"}</span>
        </Button>

        <div className="flex flex-wrap items-center gap-1.5">
          {confirmDelete ? (
            <>
              <span className="mr-0.5 text-[11px] text-[var(--text-muted)]">确认删除？</span>
              <Button
                size="xs"
                variant="danger"
                disabled={busy || active}
                onClick={() => {
                  setConfirmDelete(false);
                  onDelete(p);
                }}
              >
                删除
              </Button>
              <Button
                size="xs"
                variant="secondary"
                disabled={busy}
                onClick={() => setConfirmDelete(false)}
              >
                取消
              </Button>
            </>
          ) : (
            <>
              <Button
                size="xs"
                variant="secondary"
                title="重新建立隧道连接"
                disabled={busy || !active}
                onClick={() => onReconnect(p)}
              >
                <RefreshCw className={`h-3 w-3 ${isConnecting ? "animate-spin" : ""}`} />
                <span>重连</span>
              </Button>
              <Button
                size="xs"
                variant="secondary"
                title="查看 OpenVPN 运行日志"
                onClick={() => onShowLogs(p)}
              >
                <FileText className="h-3 w-3" />
                <span>日志</span>
              </Button>
              <Button
                size="xs"
                variant="secondary"
                title="编辑 VPN 配置参数与凭据"
                disabled={busy || active}
                onClick={() => onEdit(p)}
              >
                <Pencil className="h-3 w-3" />
                <span>编辑</span>
              </Button>
              <Button
                size="xs"
                variant="secondary"
                title="删除此 VPN 配置及保存的凭据"
                disabled={busy || active}
                onClick={() => setConfirmDelete(true)}
              >
                <Trash2 className="h-3 w-3" />
                <span>删除</span>
              </Button>
            </>
          )}
        </div>
      </div>
    </div>
  );
});
