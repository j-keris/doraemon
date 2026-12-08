import React, { useCallback, useEffect, useRef, useState } from "react";
import { Coffee, Cpu, Monitor, Moon, Power, RefreshCw, Timer } from "lucide-react";
import {
  Badge,
  Button,
  NativeOnlyNotice,
  SectionCard,
  ToolShell,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { KeepAwakeStatus } from "@/types/tools";

const DURATION_PRESETS: { label: string; minutes: number | null }[] = [
  { label: "持续保持", minutes: null },
  { label: "15 分钟", minutes: 15 },
  { label: "30 分钟", minutes: 30 },
  { label: "1 小时", minutes: 60 },
  { label: "2 小时", minutes: 120 },
  { label: "4 小时", minutes: 240 },
];

function formatDurationMs(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const h = Math.floor(totalSec / 3600);
  const m = Math.floor((totalSec % 3600) / 60);
  const s = totalSec % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${pad(h)}:${pad(m)}:${pad(s)}`;
}

function backendLabel(backend: string): string {
  const low = backend.toLowerCase();
  if (low.includes("caffeinate")) return "macOS caffeinate";
  if (low.includes("win") || low.includes("execution")) return "Windows SetThreadExecutionState";
  if (low.includes("inhibit")) return "Linux systemd-inhibit";
  return backend || "native";
}

const KeepAwakeHeroCard = React.memo(function KeepAwakeHeroCard({
  status,
  busy,
  onToggle,
  onExpiredPoll,
}: {
  status: KeepAwakeStatus;
  busy: boolean;
  onToggle: () => void;
  onExpiredPoll: () => void;
}) {
  const [nowMs, setNowMs] = useState(() => Date.now());

  useEffect(() => {
    if (!status.active) return;
    let timer: number | null = null;

    const tick = () => {
      const t = Date.now();
      setNowMs(t);
      if (status.expiresAt && t >= status.expiresAt && isTauri()) {
        onExpiredPoll();
      }
    };

    const start = () => {
      if (timer !== null) return;
      tick();
      timer = window.setInterval(tick, 1000);
    };

    const stop = () => {
      if (timer !== null) {
        window.clearInterval(timer);
        timer = null;
      }
    };

    const handleVisibility = () => {
      if (document.hidden) stop();
      else start();
    };

    if (!document.hidden) start();
    document.addEventListener("visibilitychange", handleVisibility);
    return () => {
      stop();
      document.removeEventListener("visibilitychange", handleVisibility);
    };
  }, [status.active, status.expiresAt, status.startedAt, onExpiredPoll]);

  const remainingMs =
    status.active && status.expiresAt ? Math.max(0, status.expiresAt - nowMs) : null;
  const elapsedMs =
    status.active && status.startedAt ? Math.max(0, nowMs - status.startedAt) : null;

  const progressRatio =
    status.active && status.startedAt && status.expiresAt && status.expiresAt > status.startedAt
      ? Math.max(
          0,
          Math.min(1, (status.expiresAt - nowMs) / (status.expiresAt - status.startedAt)),
        )
      : status.active
        ? 1
        : 0;

  const ringRadius = 74;
  const ringCircumference = 2 * Math.PI * ringRadius;
  const ringOffset = ringCircumference * (1 - progressRatio);

  return (
    <div
      className={`flex flex-col items-center justify-between gap-6 rounded-xl border p-6 [box-shadow:var(--card-shadow)] transition sm:flex-row sm:p-7 ${
        status.active
          ? "border-emerald-500/35 bg-gradient-to-br from-emerald-500/[0.07] via-[var(--bg-surface)] to-[var(--bg-surface)]"
          : "border-[var(--border-color)] bg-[var(--bg-surface)]"
      }`}
    >
      <div className="relative flex h-44 w-44 shrink-0 items-center justify-center">
        <svg className="h-full w-full -rotate-90" viewBox="0 0 180 180">
          <circle
            cx="90"
            cy="90"
            r={ringRadius}
            fill="none"
            stroke="var(--border-color)"
            strokeWidth="10"
          />
          <circle
            cx="90"
            cy="90"
            r={ringRadius}
            fill="none"
            stroke={status.active ? "#10b981" : "transparent"}
            strokeWidth="10"
            strokeLinecap="round"
            strokeDasharray={ringCircumference}
            strokeDashoffset={ringOffset}
            className="transition-[stroke-dashoffset] duration-500"
          />
        </svg>
        <div className="absolute inset-0 flex flex-col items-center justify-center text-center">
          {status.active ? (
            <Coffee className="mb-1 h-8 w-8 text-emerald-500" />
          ) : (
            <Moon className="mb-1 h-8 w-8 text-[var(--text-muted)]" />
          )}
          <span className="text-[13px] font-semibold text-[var(--text-primary)]">
            {status.active ? "保持唤醒中" : "未开启"}
          </span>
          {remainingMs !== null ? (
            <span className="mt-0.5 font-mono text-[14px] font-semibold text-emerald-600 tabular-nums dark:text-emerald-400">
              {formatDurationMs(remainingMs)}
            </span>
          ) : status.active ? (
            <span className="mt-0.5 text-[11px] text-emerald-600 dark:text-emerald-400">
              持续保持
            </span>
          ) : (
            <span className="mt-0.5 text-[11px] text-[var(--text-muted)]">正常休眠</span>
          )}
        </div>
      </div>

      <div className="flex flex-1 flex-col items-center text-center sm:items-start sm:text-left">
        <div className="flex flex-wrap items-center gap-2">
          <Badge tone={status.active ? "green" : "neutral"}>
            {status.active ? "ACTIVE" : "IDLE"}
          </Badge>
          <Badge tone="blue">
            {status.preventDisplay ? "阻止显示器与系统休眠" : "仅阻止系统休眠"}
          </Badge>
        </div>

        <h2 className="mt-3 text-[20px] font-semibold tracking-tight text-[var(--text-primary)]">
          {status.active ? "系统正在保持清醒" : "一键开启系统防休眠"}
        </h2>
        <p className="mt-1 text-[12.5px] leading-relaxed text-[var(--text-secondary)]">
          {status.active
            ? remainingMs !== null
              ? `将于 ${new Date(status.expiresAt!).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", second: "2-digit" })} 自动恢复正常休眠。`
              : elapsedMs !== null
                ? `已持续保持 ${formatDurationMs(elapsedMs)}，关闭应用时会自动释放。`
                : "已持续抑制系统休眠，关闭应用时会自动释放。"
            : "选择下方唤醒模式与持续时长后点击开关即可生效，退出 Doraemon 时会自动清理进程。"}
        </p>

        <div className="mt-5 flex items-center gap-3">
          <button
            type="button"
            role="switch"
            aria-checked={status.active}
            disabled={busy}
            onClick={onToggle}
            className={`inline-flex h-9 cursor-pointer items-center gap-2 rounded-full border border-transparent px-5 text-[13px] font-medium text-white transition-[background-color,transform,box-shadow] duration-150 active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-50 disabled:active:scale-100 ${
              status.active
                ? "bg-emerald-600 [box-shadow:inset_0_1px_0_rgba(255,255,255,0.18),0_1px_2px_rgba(16,185,129,0.28)] hover:bg-emerald-700"
                : "bg-[var(--cta-bg)] [box-shadow:var(--cta-shadow)] hover:bg-[var(--cta-bg-hover)] active:bg-[var(--cta-bg-active)]"
            }`}
          >
            <Power className="h-4 w-4" />
            {busy
              ? "切换中..."
              : status.active
                ? "停止防休眠"
                : "开启防休眠"}
          </button>
        </div>
      </div>
    </div>
  );
});

export default function KeepAwakeTool() {
  const toast = useAppStore((s) => s.toast);
  const platformOs = useAppStore(
    (s) => s.platformInfo?.os ?? (/Win/i.test(navigator.platform) ? "windows" : "macos"),
  );

  const [status, setStatus] = useState<KeepAwakeStatus>({
    active: false,
    preventDisplay: true,
    startedAt: null,
    expiresAt: null,
    backend: platformOs === "macos" ? "caffeinate" : platformOs,
  });
  const [selectedMinutes, setSelectedMinutes] = useState<number | null>(null);
  const [customMinutes, setCustomMinutes] = useState("45");
  const [useCustom, setUseCustom] = useState(false);
  const [preventDisplay, setPreventDisplay] = useState(true);
  const [busy, setBusy] = useState(false);

  const refreshInFlightRef = useRef(false);
  const expiryFailCountRef = useRef(0);
  const expiryBackoffUntilRef = useRef(0);

  const refreshStatus = useCallback(
    async (opts?: { silent?: boolean }) => {
      if (!isTauri() || refreshInFlightRef.current) return;
      refreshInFlightRef.current = true;
      try {
        const next = await api.getKeepAwakeStatus();
        expiryFailCountRef.current = 0;
        expiryBackoffUntilRef.current = 0;
        setStatus(next);
        setPreventDisplay(next.preventDisplay);
      } catch (e) {
        if (opts?.silent) {
          expiryFailCountRef.current += 1;
          const delayMs = Math.min(30_000, 2000 * 2 ** (expiryFailCountRef.current - 1));
          expiryBackoffUntilRef.current = Date.now() + delayMs;
        } else {
          toast(`获取防休眠状态失败: ${String(e)}`, "error");
        }
      } finally {
        refreshInFlightRef.current = false;
      }
    },
    [toast],
  );

  const handleExpiredPoll = useCallback(() => {
    if (refreshInFlightRef.current || Date.now() < expiryBackoffUntilRef.current) return;
    void refreshStatus({ silent: true });
  }, [refreshStatus]);

  useEffect(() => {
    expiryFailCountRef.current = 0;
    expiryBackoffUntilRef.current = 0;
  }, [status.active, status.expiresAt]);

  useEffect(() => {
    void refreshStatus();
  }, [refreshStatus]);

  // Listen to backend state changes (including timer expiration)
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) => {
        if (disposed) return;
        return listen<KeepAwakeStatus>("doraemon://keep-awake-changed", (e) => {
          if (disposed || !e.payload) return;
          setStatus(e.payload);
          setPreventDisplay(e.payload.preventDisplay);
        }).then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        });
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, []);

  const resolveDurationMinutes = (): number | null | "invalid" => {
    if (!useCustom) return selectedMinutes;
    const parsed = Number.parseInt(customMinutes, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1440) {
      return "invalid";
    }
    return parsed;
  };

  const applyKeepAwake = async (
    enabled: boolean,
    durationOverride?: number | null,
    displayOverride?: boolean,
  ) => {
    if (!isTauri()) {
      toast("防休眠需要原生系统权限，请通过 pnpm tauri dev 在桌面端使用", "info");
      return;
    }

    const duration =
      durationOverride !== undefined ? durationOverride : resolveDurationMinutes();
    if (enabled && duration === "invalid") {
      toast("自定义时长需为 1 ~ 1440 分钟之间的整数", "error");
      return;
    }

    const nextDisplay = displayOverride ?? preventDisplay;
    setBusy(true);
    try {
      const next = await api.setKeepAwake(
        enabled,
        enabled ? (duration as number | null) : null,
        nextDisplay,
      );
      setStatus(next);
      setPreventDisplay(next.preventDisplay);
      toast(enabled ? "已开启防休眠" : "已关闭防休眠", "success");
    } catch (e) {
      toast(`设置防休眠失败: ${String(e)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleToggle = useCallback(() => {
    void applyKeepAwake(!status.active);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [status.active, useCustom, selectedMinutes, customMinutes, preventDisplay]);

  const handleSelectPreset = (minutes: number | null) => {
    setUseCustom(false);
    setSelectedMinutes(minutes);
    if (status.active && isTauri()) {
      void applyKeepAwake(true, minutes, preventDisplay);
    }
  };

  const handleDisplayMode = (nextPreventDisplay: boolean) => {
    setPreventDisplay(nextPreventDisplay);
    if (status.active && isTauri()) {
      const dur = resolveDurationMinutes();
      void applyKeepAwake(true, dur === "invalid" ? null : dur, nextPreventDisplay);
    }
  };

  const handleApplyCustom = () => {
    setUseCustom(true);
    const parsed = Number.parseInt(customMinutes, 10);
    if (!Number.isFinite(parsed) || parsed < 1 || parsed > 1440) {
      toast("请输入 1 ~ 1440 分钟", "error");
      return;
    }
    if (status.active && isTauri()) {
      void applyKeepAwake(true, parsed, preventDisplay);
    }
  };

  return (
    <ToolShell
      title="防休眠 (Keep Awake)"
      description="防止系统或屏幕自动休眠，适用于演示、下载、构建与长耗时任务"
      maxWidth="md"
      actions={
        <>
          <Badge tone={status.active ? "green" : "neutral"}>
            {backendLabel(status.backend)}
          </Badge>
          {isTauri() && (
            <Button size="sm" variant="secondary" onClick={() => void refreshStatus()}>
              <RefreshCw className="h-3.5 w-3.5" />
              同步状态
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!isTauri() && (
          <div className="[&>div]:mb-0">
            <NativeOnlyNotice message="当前运行在浏览器预览模式，防休眠（macOS caffeinate / 系统电源抑制）需通过 pnpm tauri dev 在桌面端使用。" />
          </div>
        )}

        {/* Top: Wide Centered Hero Status & Toggle Card (isolated 1s timer & visibility pause) */}
        <KeepAwakeHeroCard
          status={status}
          busy={busy}
          onToggle={handleToggle}
          onExpiredPoll={handleExpiredPoll}
        />

        {/* Sleep prevention mode */}
        <SectionCard title="唤醒模式">
          <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
            <button
              type="button"
              onClick={() => handleDisplayMode(true)}
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 text-left transition ${
                preventDisplay
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                  : "border-[var(--border-color)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <Monitor
                className={`mt-0.5 h-5 w-5 shrink-0 ${
                  preventDisplay ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
                }`}
              />
              <div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                  阻止显示器休眠
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  同时保持屏幕常亮与系统唤醒（macOS{" "}
                  <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    caffeinate -d -i
                  </code>
                  ），适合会议演示、监控看板。
                </p>
              </div>
            </button>

            <button
              type="button"
              onClick={() => handleDisplayMode(false)}
              className={`flex cursor-pointer items-start gap-3 rounded-xl border p-3.5 text-left transition ${
                !preventDisplay
                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                  : "border-[var(--border-color)] bg-[var(--bg-subtle)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
              }`}
            >
              <Cpu
                className={`mt-0.5 h-5 w-5 shrink-0 ${
                  !preventDisplay ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
                }`}
              />
              <div>
                <div className="text-[13px] font-semibold text-[var(--text-primary)]">
                  仅阻止系统休眠
                </div>
                <p className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  允许屏幕按系统设置熄灭，但 CPU 与网络保持运行（macOS{" "}
                  <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    caffeinate -i
                  </code>
                  ），适合下载、编译。
                </p>
              </div>
            </button>
          </div>
        </SectionCard>

        {/* Duration presets */}
        <SectionCard
          title="持续时长"
          extra={
            <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
              <Timer className="h-3.5 w-3.5" />
              运行中切换会立即重新计时
            </span>
          }
        >
          <div className="grid grid-cols-2 gap-2 sm:grid-cols-3">
            {DURATION_PRESETS.map((preset) => {
              const active = !useCustom && selectedMinutes === preset.minutes;
              return (
                <button
                  key={preset.label}
                  type="button"
                  onClick={() => handleSelectPreset(preset.minutes)}
                  className={`cursor-pointer rounded-full border px-3 py-2 text-[12.5px] font-medium transition ${
                    active
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-primary)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover)]"
                  }`}
                >
                  {preset.label}
                </button>
              );
            })}
          </div>

          <div className="mt-3 flex flex-wrap items-center gap-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
            <span className="text-[12px] font-medium text-[var(--text-secondary)]">
              自定义分钟：
            </span>
            <input
              type="number"
              min={1}
              max={1440}
              value={customMinutes}
              onFocus={() => setUseCustom(true)}
              onChange={(e) => {
                setCustomMinutes(e.target.value);
                setUseCustom(true);
              }}
              className="h-8 w-24 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 text-center font-mono text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:shadow-[0_0_0_3px_var(--accent-soft)] focus:outline-none"
            />
            <span className="text-[12px] text-[var(--text-muted)]">分钟（1 ~ 1440）</span>
            <Button
              size="sm"
              variant={useCustom ? "primary" : "secondary"}
              onClick={handleApplyCustom}
              className="ml-auto"
            >
              {status.active ? "应用自定义时长" : "选中自定义"}
            </Button>
          </div>
        </SectionCard>

        {/* Principle & Notes Card */}
        <SectionCard title="工作原理与说明">
          <div className="grid gap-3 sm:grid-cols-2">
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              <div className="font-semibold text-[var(--text-primary)]">原生系统电源抑制</div>
              <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                macOS 下调用系统内置 <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px]">caffeinate</code> 进程，Windows 下通过 <code className="rounded-[5px] bg-[var(--bg-chip)] px-1 py-0.5 font-mono text-[10.5px]">SetThreadExecutionState</code> 维持唤醒，零常驻能耗开销。
              </p>
            </div>
            <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5 text-[12px] leading-relaxed text-[var(--text-secondary)]">
              <div className="font-semibold text-[var(--text-primary)]">自动释放机制</div>
              <p className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                不会修改系统电池与显示器偏好设置；定时到期、手动停止或退出 Doraemon 时会自动释放抑制并恢复正常休眠。
              </p>
            </div>
          </div>
        </SectionCard>
      </div>
    </ToolShell>
  );
}
