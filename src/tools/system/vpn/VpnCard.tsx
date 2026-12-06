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
import { Button, Toggle } from "@/components/ui";
import { VPN_DETAIL_NAMES, VPN_PHASE_NAMES, VPN_STATUS_NAMES } from "@/lib/vpnUtils";
import { TrafficChart } from "@/tools/system/vpn/TrafficChart";
import type { VpnConnection } from "@/types/tools";

interface VpnCardProps {
  connection: VpnConnection;
  busy: boolean;
  isDark: boolean;
  showAutoConnectToggle: boolean;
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
  showAutoConnectToggle,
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

  useEffect(() => {
    if (active && confirmDelete) setConfirmDelete(false);
  }, [active, confirmDelete]);

  const seconds = p.connectedAt
    ? Math.max(0, Math.floor(((p.disconnectedAt || Date.now()) - p.connectedAt) / 1000))
    : 0;

  const badgeClass = isConnected
    ? "cindy-status-neutral"
    : isConnecting || isStopping
      ? "bg-amber-500/10 border-amber-500/25 text-amber-600 dark:text-amber-400"
      : isError
        ? "bg-rose-500/10 border-rose-500/25 text-rose-600 dark:text-rose-400"
        : "bg-black/[0.04] border-black/[0.08] text-black/50 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-white/50";

  const iconBoxClass = isConnected
    ? "cindy-status-neutral"
    : isConnecting || isStopping
      ? "bg-amber-500/10 border-amber-500/25 text-amber-600 dark:bg-amber-500/12 dark:text-amber-400"
      : isError
        ? "bg-rose-500/10 border-rose-500/25 text-rose-600 dark:bg-rose-500/12 dark:text-rose-400"
        : "bg-black/[0.04] border-black/[0.08] text-black/55 dark:bg-white/[0.05] dark:border-white/[0.08] dark:text-white/60";

  const dotClass = isConnected
    ? "cindy-dot-neutral"
    : isConnecting
      ? "bg-amber-500 dark:bg-amber-400 animate-pulse"
      : isError
        ? "bg-rose-500 dark:bg-rose-400"
        : "bg-black/35 dark:bg-white/35";

  return (
    <div className="cindy-settings-card relative flex flex-col justify-between overflow-hidden rounded-2xl border transition-colors duration-150 hover:border-black/[0.14] dark:hover:border-white/[0.16]">
      <div className="flex flex-1 flex-col gap-3.5 p-4">
        {/* Header: Title + Status Pill */}
        <div className="flex items-center justify-between gap-3">
          <div className="flex min-w-0 items-center gap-2.5">
            <div
              className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border transition-colors ${iconBoxClass}`}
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
                className="m-0 truncate text-[15px] font-semibold tracking-tight text-[var(--text-primary)]"
                title={p.name}
              >
                {p.name}
              </h3>
            </div>
          </div>

          <span
            className={`inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-medium ${badgeClass}`}
          >
            <span className={`h-1.5 w-1.5 rounded-full ${dotClass}`} />
            {VPN_STATUS_NAMES[p.status] || p.status}
          </span>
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
          <div className="flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/8 px-3 py-2 text-[12px] text-rose-700 dark:bg-rose-500/12 dark:text-rose-300">
            <AlertCircle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
            <span className="break-all leading-relaxed">{p.error}</span>
          </div>
        )}

        {/* Metadata Pills Row */}
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-1.5">
            <span className="inline-flex items-center gap-1.5 rounded-full border border-black/[0.07] bg-black/[0.04] px-2.5 py-1 font-mono text-[11px] text-black/62 dark:border-white/[0.07] dark:bg-white/[0.05] dark:text-white/62">
              <Clock className="h-2.5 w-2.5 opacity-70" />
              <span>
                {active ? `连接 ${Math.floor(seconds / 60)} 分 ${seconds % 60} 秒` : "未在线"}
              </span>
            </span>

            {p.autoReconnect && (
              <span className="inline-flex items-center gap-1 rounded-full border border-black/[0.07] bg-black/[0.04] px-2.5 py-1 text-[11px] text-black/58 dark:border-white/[0.07] dark:bg-white/[0.05] dark:text-white/58">
                <Zap className="h-2.5 w-2.5 opacity-70" />
                <span>自动重连</span>
              </span>
            )}

            {p.phase && (
              <span
                className="inline-flex max-w-full items-center gap-1.5 truncate rounded-full border border-black/[0.07] bg-black/[0.04] px-2.5 py-1 font-mono text-[11px] text-black/58 dark:border-white/[0.07] dark:bg-white/[0.05] dark:text-white/58"
                title={`${phaseText}${detailText ? ` · ${detailText}` : ""}`}
              >
                <span className="font-medium text-black/78 dark:text-white/80">{phaseText}</span>
                {p.detail && (
                  <>
                    <span className="opacity-40">·</span>
                    <span className="truncate">{detailText}</span>
                  </>
                )}
              </span>
            )}
          </div>

          {showAutoConnectToggle && (
            <span
              title={
                autoConnectEnabled
                  ? "全局「自动连接 VPN」已开启，应用启动时将自动连接此隧道；关闭后此隧道不跟随自启"
                  : "已设为不跟随自启，应用启动时跳过此隧道（仍可手动连接）"
              }
              className={`ml-auto inline-flex shrink-0 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] transition-colors ${
                autoConnectEnabled
                  ? "border-black/[0.08] bg-black/[0.04] text-black/68 dark:border-white/[0.08] dark:bg-white/[0.05] dark:text-white/70"
                  : "border-black/[0.06] bg-black/[0.02] text-black/45 dark:border-white/[0.06] dark:bg-white/[0.025] dark:text-white/44"
              }`}
            >
              <span>{autoConnectEnabled ? "跟随自启" : "不跟随自启"}</span>
              <Toggle
                size="sm"
                checked={autoConnectEnabled}
                disabled={busy}
                label={`${p.name} 跟随自启`}
                onChange={(checked) => onToggleAutoConnect(p, checked)}
              />
            </span>
          )}
        </div>
      </div>

      {/* Card Footer Actions */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] px-4 py-3">
        <Button
          size="sm"
          variant={active ? "danger" : "primary"}
          disabled={busy}
          onClick={() => onToggle(p)}
          className="h-[30px] px-4 py-0 text-[12px]"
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
                className="h-[28px] px-2.5"
              >
                删除
              </Button>
              <Button
                size="xs"
                variant="secondary"
                disabled={busy}
                onClick={() => setConfirmDelete(false)}
                className="h-[28px] px-2.5"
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
                className="h-[30px] px-3 text-[12px]"
              >
                <RefreshCw className={`h-3 w-3 ${isConnecting ? "animate-spin" : ""}`} />
                <span>重连</span>
              </Button>
              <Button
                size="xs"
                variant="secondary"
                title="查看 OpenVPN 运行日志"
                onClick={() => onShowLogs(p)}
                className="h-[30px] px-3 text-[12px]"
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
                className="h-[30px] px-3 text-[12px]"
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
                className="h-[30px] px-3 text-[12px]"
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
