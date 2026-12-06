import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Bell,
  BellOff,
  Droplets,
  Pause,
  Play,
  RotateCcw,
  SkipForward,
  SlidersHorizontal,
  Volume2,
  VolumeX,
} from "lucide-react";
import { Badge, Button, PermissionNotice, SectionCard, ToolShell } from "@/components/ui";
import { api, isTauri, sendDesktopNotification } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { PomodoroStats } from "@/types/tools";

type TimerMode = "focus" | "short_break" | "long_break" | "custom";

interface PomodoroPrefs {
  focusMin: number;
  shortBreakMin: number;
  longBreakMin: number;
  customMin: number;
  autoStartNext: boolean;
  soundEnabled: boolean;
  syncTray: boolean;
  breakReminderEnabled: boolean;
  breakReminderIntervalMin: number;
}

const DEFAULT_PREFS: PomodoroPrefs = {
  focusMin: 25,
  shortBreakMin: 5,
  longBreakMin: 15,
  customMin: 10,
  autoStartNext: false,
  soundEnabled: true,
  syncTray: true,
  breakReminderEnabled: false,
  breakReminderIntervalMin: 45,
};

const PREFS_KEY = "doraemon.pomodoro_prefs.v1";
const LOCAL_STATS_KEY = "doraemon.pomodoro_stats.v1";

function loadPrefs(): PomodoroPrefs {
  try {
    const raw = localStorage.getItem(PREFS_KEY);
    if (!raw) return DEFAULT_PREFS;
    return { ...DEFAULT_PREFS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_PREFS;
  }
}

function savePrefs(prefs: PomodoroPrefs): void {
  try {
    localStorage.setItem(PREFS_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

function todayKey(date = new Date()): string {
  const y = date.getFullYear();
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function buildEmptyStats(): PomodoroStats {
  const recentDays = [];
  for (let offset = 6; offset >= 0; offset -= 1) {
    const d = new Date();
    d.setDate(d.getDate() - offset);
    recentDays.push({ day: todayKey(d), count: 0, minutes: 0 });
  }
  return {
    todayCount: 0,
    todayMinutes: 0,
    totalCount: 0,
    totalMinutes: 0,
    recentDays,
  };
}

function loadLocalStats(): PomodoroStats {
  try {
    const raw = localStorage.getItem(LOCAL_STATS_KEY);
    if (!raw) return buildEmptyStats();
    const map = JSON.parse(raw) as Record<string, { count: number; minutes: number }>;
    const today = todayKey();
    const recentDays = [];
    for (let offset = 6; offset >= 0; offset -= 1) {
      const d = new Date();
      d.setDate(d.getDate() - offset);
      const key = todayKey(d);
      const entry = map[key] ?? { count: 0, minutes: 0 };
      recentDays.push({ day: key, count: entry.count, minutes: entry.minutes });
    }
    let totalCount = 0;
    let totalMinutes = 0;
    for (const v of Object.values(map)) {
      totalCount += v.count;
      totalMinutes += v.minutes;
    }
    const todayEntry = map[today] ?? { count: 0, minutes: 0 };
    return {
      todayCount: todayEntry.count,
      todayMinutes: todayEntry.minutes,
      totalCount,
      totalMinutes,
      recentDays,
    };
  } catch {
    return buildEmptyStats();
  }
}

function recordLocalFocusSession(minutes: number): PomodoroStats {
  try {
    const raw = localStorage.getItem(LOCAL_STATS_KEY);
    const map: Record<string, { count: number; minutes: number }> = raw ? JSON.parse(raw) : {};
    const key = todayKey();
    const prev = map[key] ?? { count: 0, minutes: 0 };
    map[key] = { count: prev.count + 1, minutes: prev.minutes + minutes };
    localStorage.setItem(LOCAL_STATS_KEY, JSON.stringify(map));
  } catch {
    // ignore storage quota errors
  }
  return loadLocalStats();
}

function formatClock(totalSeconds: number): string {
  const clamped = Math.max(0, Math.floor(totalSeconds));
  const h = Math.floor(clamped / 3600);
  const m = Math.floor((clamped % 3600) / 60);
  const s = clamped % 60;
  const pad = (n: number) => String(n).padStart(2, "0");
  return h > 0 ? `${pad(h)}:${pad(m)}:${pad(s)}` : `${pad(m)}:${pad(s)}`;
}

/** Synthesizes a soft two-tone bell chime using Web Audio API (no external audio assets). */
function playGentleChime(variant: "timer" | "hydration" = "timer"): void {
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const now = ctx.currentTime;
    const notes = variant === "timer" ? [523.25, 659.25, 783.99] : [587.33, 880];

    notes.forEach((freq, idx) => {
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = "sine";
      osc.frequency.setValueAtTime(freq, now + idx * 0.16);
      gain.gain.setValueAtTime(0.0001, now + idx * 0.16);
      gain.gain.exponentialRampToValueAtTime(0.14, now + idx * 0.16 + 0.025);
      gain.gain.exponentialRampToValueAtTime(0.0001, now + idx * 0.16 + 0.9);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start(now + idx * 0.16);
      osc.stop(now + idx * 0.16 + 0.95);
    });

    window.setTimeout(() => {
      void ctx.close();
    }, 1800);
  } catch {
    // ignore autoplay restriction errors
  }
}

const MODE_META: Record<
  TimerMode,
  { label: string; stroke: string; badgeTone: "blue" | "green" | "amber" | "red"; accentText: string }
> = {
  focus: {
    label: "专注",
    stroke: "#ef4444",
    badgeTone: "red",
    accentText: "text-rose-500",
  },
  short_break: {
    label: "短休",
    stroke: "#10b981",
    badgeTone: "green",
    accentText: "text-emerald-500",
  },
  long_break: {
    label: "长休",
    stroke: "#3b82f6",
    badgeTone: "blue",
    accentText: "text-blue-500",
  },
  custom: {
    label: "自定义",
    stroke: "#f59e0b",
    badgeTone: "amber",
    accentText: "text-amber-500",
  },
};

export default function PomodoroTool() {
  const toast = useAppStore((s) => s.toast);
  const activeTool = useAppStore((s) => s.activeTool);
  const [notifMissing, setNotifMissing] = useState(false);

  useEffect(() => {
    if (!isTauri() || activeTool !== "pomodoro") return;
    let alive = true;
    void import("@tauri-apps/plugin-notification")
      .then((mod) => mod.isPermissionGranted())
      .then((granted) => {
        if (alive) setNotifMissing(!granted);
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [activeTool]);

  const [prefs, setPrefs] = useState<PomodoroPrefs>(loadPrefs);
  const [mode, setMode] = useState<TimerMode>("focus");
  const [remainingSec, setRemainingSec] = useState(() => loadPrefs().focusMin * 60);
  const [running, setRunning] = useState(false);
  const [cycleFocusDone, setCycleFocusDone] = useState(0);
  const [showDurations, setShowDurations] = useState(false);
  const [stats, setStats] = useState<PomodoroStats>(buildEmptyStats);

  // Hydration / posture reminder state
  const [reminderSec, setReminderSec] = useState(
    () => loadPrefs().breakReminderIntervalMin * 60,
  );
  const reminderEndRef = useRef<number | null>(null);

  const endAtRef = useRef<number | null>(null);
  const completedGuardRef = useRef(false);
  const remainingSecRef = useRef(remainingSec);
  remainingSecRef.current = remainingSec;
  const sessionGenRef = useRef(0);

  const updatePref = <K extends keyof PomodoroPrefs>(key: K, value: PomodoroPrefs[K]) => {
    setPrefs((prev) => {
      const next = { ...prev, [key]: value };
      savePrefs(next);
      return next;
    });
  };

  const getModeMinutes = useCallback(
    (m: TimerMode, p: PomodoroPrefs = prefs): number => {
      switch (m) {
        case "focus":
          return Math.max(1, p.focusMin);
        case "short_break":
          return Math.max(1, p.shortBreakMin);
        case "long_break":
          return Math.max(1, p.longBreakMin);
        case "custom":
          return Math.max(1, p.customMin);
      }
    },
    [prefs],
  );

  // Clear tray text on unmount
  useEffect(() => {
    return () => {
      if (isTauri()) {
        void api.updateTrayStatus(null).catch(() => {});
      }
    };
  }, []);

  // Load stats on mount
  useEffect(() => {
    void (async () => {
      try {
        if (isTauri()) {
          setStats(await api.getPomodoroStats());
        } else {
          setStats(loadLocalStats());
        }
      } catch {
        // ignore initial stats load error
      }
    })();
  }, []);

  // Sync remaining time to system tray when running
  useEffect(() => {
    if (!isTauri()) return;
    if (running && prefs.syncTray) {
      void api.updateTrayStatus(formatClock(remainingSec)).catch(() => {});
    } else {
      void api.updateTrayStatus(null).catch(() => {});
    }
  }, [running, prefs.syncTray, remainingSec]);

  const handleSessionFinished = useCallback(
    async (finishedMode: TimerMode, skipped = false) => {
      const gen = ++sessionGenRef.current;
      const durationMin = getModeMinutes(finishedMode);
      if (!skipped) {
        if (prefs.soundEnabled) playGentleChime("timer");
        if (finishedMode === "focus") {
          try {
            const nextStats = isTauri()
              ? await api.recordPomodoroSession("focus", durationMin)
              : recordLocalFocusSession(durationMin);
            setStats(nextStats);
          } catch {
            // ignore record error
          }
          if (sessionGenRef.current !== gen) return;
          void sendDesktopNotification(
            "专注完成！",
            `已完成 ${durationMin} 分钟专注，休息一下眼睛和肩颈吧。`,
          );
          toast(`专注 ${durationMin} 分钟完成！已计入今日统计`, "success");
        } else {
          void sendDesktopNotification(
            `${MODE_META[finishedMode].label}结束`,
            "准备好开始下一轮专注了吗？",
          );
          toast(`${MODE_META[finishedMode].label}结束`, "info");
        }
      }

      let nextMode: TimerMode = "focus";
      if (finishedMode === "focus") {
        const nextCount = skipped ? cycleFocusDone : cycleFocusDone + 1;
        setCycleFocusDone(nextCount % 4);
        nextMode = !skipped && nextCount > 0 && nextCount % 4 === 0 ? "long_break" : "short_break";
      } else if (finishedMode === "custom") {
        nextMode = "custom";
      }

      const nextSeconds = getModeMinutes(nextMode) * 60;
      setMode(nextMode);
      setRemainingSec(nextSeconds);

      if (!skipped && prefs.autoStartNext && finishedMode !== "custom") {
        completedGuardRef.current = false;
        endAtRef.current = Date.now() + nextSeconds * 1000;
        setRunning(true);
      } else {
        endAtRef.current = null;
        setRunning(false);
      }
    },
    [cycleFocusDone, getModeMinutes, prefs.autoStartNext, prefs.soundEnabled, toast],
  );

  // Main countdown loop (drift-free using wall clock end timestamp)
  useEffect(() => {
    if (!running) return;
    if (!endAtRef.current) {
      endAtRef.current = Date.now() + remainingSecRef.current * 1000;
    }
    const id = window.setInterval(() => {
      if (!endAtRef.current) return;
      const left = Math.ceil((endAtRef.current - Date.now()) / 1000);
      if (left <= 0) {
        if (!completedGuardRef.current) {
          completedGuardRef.current = true;
          setRemainingSec(0);
          void handleSessionFinished(mode, false);
        }
      } else {
        setRemainingSec(left);
      }
    }, 250);
    return () => window.clearInterval(id);
  }, [running, mode, handleSessionFinished]);

  // Hydration / posture reminder loop
  useEffect(() => {
    if (!prefs.breakReminderEnabled) {
      reminderEndRef.current = null;
      setReminderSec(Math.max(1, prefs.breakReminderIntervalMin) * 60);
      return;
    }
    const intervalMs = Math.max(1, prefs.breakReminderIntervalMin) * 60 * 1000;
    if (!reminderEndRef.current) {
      reminderEndRef.current = Date.now() + intervalMs;
    }
    const id = window.setInterval(() => {
      if (!reminderEndRef.current) return;
      const left = Math.ceil((reminderEndRef.current - Date.now()) / 1000);
      if (left <= 0) {
        if (prefs.soundEnabled) playGentleChime("hydration");
        void sendDesktopNotification(
          "久坐 / 喝水提醒",
          `已经过去 ${prefs.breakReminderIntervalMin} 分钟了，起身活动一下并喝口水吧！`,
        );
        toast("久坐提醒：起身活动一下、喝口水吧", "info");
        reminderEndRef.current = Date.now() + intervalMs;
        setReminderSec(Math.max(1, prefs.breakReminderIntervalMin) * 60);
      } else {
        setReminderSec(left);
      }
    }, 1000);
    return () => window.clearInterval(id);
  }, [prefs.breakReminderEnabled, prefs.breakReminderIntervalMin, prefs.soundEnabled, toast]);

  const switchMode = (nextMode: TimerMode) => {
    sessionGenRef.current += 1;
    endAtRef.current = null;
    completedGuardRef.current = false;
    setRunning(false);
    setMode(nextMode);
    setRemainingSec(getModeMinutes(nextMode) * 60);
  };

  const toggleRun = () => {
    sessionGenRef.current += 1;
    if (running) {
      if (endAtRef.current) {
        setRemainingSec(Math.max(0, Math.ceil((endAtRef.current - Date.now()) / 1000)));
      }
      endAtRef.current = null;
      setRunning(false);
    } else {
      completedGuardRef.current = false;
      const startFrom = remainingSec > 0 ? remainingSec : getModeMinutes(mode) * 60;
      setRemainingSec(startFrom);
      endAtRef.current = Date.now() + startFrom * 1000;
      setRunning(true);
    }
  };

  const resetTimer = () => {
    sessionGenRef.current += 1;
    endAtRef.current = null;
    completedGuardRef.current = false;
    setRunning(false);
    setRemainingSec(getModeMinutes(mode) * 60);
  };

  const skipTimer = () => {
    endAtRef.current = null;
    completedGuardRef.current = false;
    setRunning(false);
    void handleSessionFinished(mode, true);
  };

  const updateDuration = (
    key: "focusMin" | "shortBreakMin" | "longBreakMin" | "customMin",
    targetMode: TimerMode,
    raw: string,
  ) => {
    const val = Math.max(1, Math.min(240, Number.parseInt(raw, 10) || 1));
    updatePref(key, val);
    if (mode === targetMode && !running) {
      setRemainingSec(val * 60);
    }
  };

  const totalSec = getModeMinutes(mode) * 60;
  const progress = totalSec > 0 ? Math.max(0, Math.min(1, remainingSec / totalSec)) : 0;
  const radius = 104;
  const circumference = 2 * Math.PI * radius;
  const strokeDashoffset = circumference * (1 - progress);
  const meta = MODE_META[mode];

  const maxDayMinutes = useMemo(() => {
    return Math.max(25, ...stats.recentDays.map((d) => d.minutes));
  }, [stats.recentDays]);

  return (
    <ToolShell
      title="番茄钟与倒计时"
      description="环形专注计时器、系统托盘同步、久坐喝水提醒与 7 日专注统计"
      actions={
        <>
          <Badge tone={meta.badgeTone}>今日 {stats.todayCount} 番茄 · {stats.todayMinutes} 分钟</Badge>
          <Button
            size="sm"
            variant={showDurations ? "primary" : "secondary"}
            onClick={() => setShowDurations((v) => !v)}
          >
            <SlidersHorizontal className="h-3.5 w-3.5" />
            时长设置
          </Button>
        </>
      }
    >
      <div className="mx-auto max-w-5xl space-y-4">
        <PermissionNotice
          kind="notifications"
          when={notifMissing}
          message="尚未开启系统通知权限，专注结束与久坐提醒可能无法弹出系统通知。"
        />
        <div className="grid gap-5 lg:grid-cols-[1.25fr_1fr]">
        {/* Left: Main Timer Card */}
        <div className="flex flex-col items-center rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-6">
          {/* Mode Tabs */}
          <div className="flex w-full flex-wrap justify-center gap-1.5 rounded-xl bg-[var(--bg-subtle)] p-1">
            {(
              [
                ["focus", `专注 (${prefs.focusMin}m)`],
                ["short_break", `短休 (${prefs.shortBreakMin}m)`],
                ["long_break", `长休 (${prefs.longBreakMin}m)`],
                ["custom", `自定义 (${prefs.customMin}m)`],
              ] as const
            ).map(([m, label]) => (
              <button
                key={m}
                type="button"
                onClick={() => switchMode(m)}
                className={`flex-1 rounded-lg px-2.5 py-1.5 text-[12px] font-medium whitespace-nowrap transition ${
                  mode === m
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {label}
              </button>
            ))}
          </div>

          {/* Inline Duration Settings */}
          {showDurations && (
            <div className="mt-4 grid w-full grid-cols-2 gap-2.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 p-3 sm:grid-cols-4">
              {(
                [
                  ["focusMin", "focus", "专注 (分)", prefs.focusMin],
                  ["shortBreakMin", "short_break", "短休 (分)", prefs.shortBreakMin],
                  ["longBreakMin", "long_break", "长休 (分)", prefs.longBreakMin],
                  ["customMin", "custom", "自定义 (分)", prefs.customMin],
                ] as const
              ).map(([key, targetMode, label, value]) => (
                <label key={key} className="block text-[11px] text-[var(--text-secondary)]">
                  <span className="mb-1 block">{label}</span>
                  <input
                    type="number"
                    min={1}
                    max={240}
                    value={value}
                    onChange={(e) => updateDuration(key, targetMode, e.target.value)}
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 py-1 text-center font-mono text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </label>
              ))}
            </div>
          )}

          {/* Circular SVG Progress Ring */}
          <div className="relative my-7 flex h-64 w-64 items-center justify-center">
            <svg className="h-full w-full -rotate-90" viewBox="0 0 240 240">
              <circle
                cx="120"
                cy="120"
                r={radius}
                fill="none"
                stroke="var(--border-color)"
                strokeWidth="12"
              />
              <circle
                cx="120"
                cy="120"
                r={radius}
                fill="none"
                stroke={meta.stroke}
                strokeWidth="12"
                strokeLinecap="round"
                strokeDasharray={circumference}
                strokeDashoffset={strokeDashoffset}
                className="transition-[stroke-dashoffset] duration-300"
              />
            </svg>
            <div className="absolute inset-0 flex flex-col items-center justify-center">
              <span className={`text-[12px] font-medium ${meta.accentText}`}>
                {meta.label}
                {running ? " · 进行中" : ""}
              </span>
              <span className="mt-1 font-mono text-[52px] font-semibold tracking-tight text-[var(--text-primary)] tabular-nums leading-none">
                {formatClock(remainingSec)}
              </span>
              {/* 4-pomodoro cycle dots */}
              <div className="mt-3.5 flex items-center gap-1.5" title="每 4 轮专注自动进入长休">
                {[0, 1, 2, 3].map((idx) => (
                  <span
                    key={idx}
                    className={`h-2 w-2 rounded-full transition ${
                      idx < cycleFocusDone
                        ? "bg-rose-500"
                        : "bg-[var(--border-color)]"
                    }`}
                  />
                ))}
              </div>
            </div>
          </div>

          {/* Primary Controls */}
          <div className="flex items-center gap-3">
            <Button size="md" variant="secondary" onClick={resetTimer} title="重置计时">
              <RotateCcw className="h-4 w-4" />
              重置
            </Button>
            <Button
              size="md"
              variant="primary"
              onClick={toggleRun}
              className="min-w-[132px] rounded-full px-6"
            >
              {running ? (
                <>
                  <Pause className="h-4 w-4" />
                  暂停
                </>
              ) : (
                <>
                  <Play className="h-4 w-4" />
                  开始
                </>
              )}
            </Button>
            <Button size="md" variant="secondary" onClick={skipTimer} title="跳到下一阶段">
              <SkipForward className="h-4 w-4" />
              跳过
            </Button>
          </div>

          {/* Toggle Pills */}
          <div className="mt-6 flex w-full flex-wrap items-center justify-center gap-2 border-t border-[var(--border-color)] pt-4">
            <button
              type="button"
              onClick={() => updatePref("autoStartNext", !prefs.autoStartNext)}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition ${
                prefs.autoStartNext
                  ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]"
                  : "border-[var(--border-color)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
              }`}
            >
              自动开始下一轮
            </button>

            <button
              type="button"
              onClick={() => {
                const next = !prefs.soundEnabled;
                updatePref("soundEnabled", next);
                if (next) playGentleChime("timer");
              }}
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition ${
                prefs.soundEnabled
                  ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]"
                  : "border-[var(--border-color)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
              }`}
            >
              {prefs.soundEnabled ? (
                <Volume2 className="h-3.5 w-3.5" />
              ) : (
                <VolumeX className="h-3.5 w-3.5" />
              )}
              提示音
            </button>

            <button
              type="button"
              onClick={() => updatePref("syncTray", !prefs.syncTray)}
              title="运行时在菜单栏/系统托盘显示剩余倒计时"
              className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-[11.5px] font-medium transition ${
                prefs.syncTray
                  ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]"
                  : "border-[var(--border-color)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
              }`}
            >
              同步到系统托盘
            </button>
          </div>
        </div>

        {/* Right: Break Reminder + Daily Stats */}
        <div className="flex flex-col gap-5">
          {/* Hydration / Posture Reminder */}
          <SectionCard
            title="久坐 / 喝水提醒"
            extra={
              <button
                type="button"
                onClick={() => {
                  const next = !prefs.breakReminderEnabled;
                  reminderEndRef.current = next
                    ? Date.now() + prefs.breakReminderIntervalMin * 60 * 1000
                    : null;
                  updatePref("breakReminderEnabled", next);
                  if (next) toast("已开启久坐 / 喝水提醒", "success");
                }}
                className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                  prefs.breakReminderEnabled
                    ? "bg-sky-500/15 text-sky-600 dark:text-sky-300"
                    : "bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                }`}
              >
                {prefs.breakReminderEnabled ? (
                  <>
                    <Bell className="h-3 w-3" />
                    已开启
                  </>
                ) : (
                  <>
                    <BellOff className="h-3 w-3" />
                    未开启
                  </>
                )}
              </button>
            }
          >
            <div className="flex items-center justify-between gap-3 rounded-xl bg-[var(--bg-subtle)]/70 p-3.5">
              <div className="flex items-center gap-3">
                <div className="flex h-10 w-10 items-center justify-center rounded-xl bg-sky-500/15 text-sky-500">
                  <Droplets className="h-5 w-5" />
                </div>
                <div>
                  <div className="text-[12px] text-[var(--text-muted)]">下次提醒倒计时</div>
                  <div className="font-mono text-[20px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {prefs.breakReminderEnabled ? formatClock(reminderSec) : "--:--"}
                  </div>
                </div>
              </div>
              {prefs.breakReminderEnabled && (
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() => {
                    const sec = prefs.breakReminderIntervalMin * 60;
                    reminderEndRef.current = Date.now() + sec * 1000;
                    setReminderSec(sec);
                  }}
                >
                  重新计时
                </Button>
              )}
            </div>

            <div className="mt-3 flex flex-wrap items-center gap-1.5">
              {[30, 45, 60, 90].map((min) => (
                <button
                  key={min}
                  type="button"
                  onClick={() => {
                    updatePref("breakReminderIntervalMin", min);
                    setReminderSec(min * 60);
                    if (prefs.breakReminderEnabled) {
                      reminderEndRef.current = Date.now() + min * 60 * 1000;
                    }
                  }}
                  className={`rounded-lg border px-2.5 py-1 text-[11.5px] font-medium transition ${
                    prefs.breakReminderIntervalMin === min
                      ? "border-[var(--accent)] bg-[var(--accent)]/10 text-[var(--accent)]"
                      : "border-[var(--border-color)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
                  }`}
                >
                  每 {min} 分钟
                </button>
              ))}
              <div className="ml-auto inline-flex shrink-0 items-center gap-1">
                <input
                  type="number"
                  min={5}
                  max={240}
                  value={prefs.breakReminderIntervalMin}
                  onChange={(e) => {
                    const val = Math.max(5, Math.min(240, Number.parseInt(e.target.value, 10) || 45));
                    updatePref("breakReminderIntervalMin", val);
                    setReminderSec(val * 60);
                    if (prefs.breakReminderEnabled) {
                      reminderEndRef.current = Date.now() + val * 60 * 1000;
                    }
                  }}
                  aria-label="提醒间隔分钟"
                  className="w-16 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-1 text-center font-mono text-[11.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                />
                <span className="whitespace-nowrap text-[11px] text-[var(--text-muted)]">分</span>
              </div>
            </div>
          </SectionCard>

          {/* Daily & 7-Day Stats */}
          <SectionCard title="专注统计（近 7 天）">
            <div className="grid grid-cols-2 gap-3">
              <div className="rounded-xl bg-[var(--bg-subtle)]/70 p-3">
                <div className="text-[11px] text-[var(--text-muted)]">今日完成</div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="font-mono text-[24px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {stats.todayCount}
                  </span>
                  <span className="text-[11.5px] text-[var(--text-muted)]">
                    次 / {stats.todayMinutes} 分钟
                  </span>
                </div>
              </div>
              <div className="rounded-xl bg-[var(--bg-subtle)]/70 p-3">
                <div className="text-[11px] text-[var(--text-muted)]">累计专注</div>
                <div className="mt-1 flex items-baseline gap-1">
                  <span className="font-mono text-[24px] font-semibold text-[var(--text-primary)] tabular-nums">
                    {stats.totalCount}
                  </span>
                  <span className="text-[11.5px] text-[var(--text-muted)]">
                    次 / {stats.totalMinutes} 分钟
                  </span>
                </div>
              </div>
            </div>

            {/* Mini 7-day bar chart */}
            <div className="mt-4 flex h-36 items-end justify-between gap-2 rounded-xl border border-[var(--border-color)]/70 bg-[var(--bg-subtle)]/30 px-3 pt-5 pb-2.5">
              {stats.recentDays.map((day) => {
                const pct = day.minutes > 0 ? Math.max(10, Math.round((day.minutes / maxDayMinutes) * 100)) : 4;
                const isToday = day.day === todayKey();
                const shortLabel = day.day.slice(5);
                return (
                  <div
                    key={day.day}
                    className="flex h-full flex-1 flex-col items-center justify-end gap-1.5"
                    title={`${day.day}: ${day.count} 次 · ${day.minutes} 分钟`}
                  >
                    <span className="font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                      {day.minutes > 0 ? `${day.minutes}m` : ""}
                    </span>
                    <div className="flex w-full flex-1 items-end justify-center">
                      <div
                        style={{ height: `${pct}%` }}
                        className={`w-full max-w-[28px] rounded-t-md transition-all duration-300 ${
                          day.minutes === 0
                            ? "bg-[var(--border-color)]/70"
                            : isToday
                              ? "bg-rose-500"
                              : "bg-[var(--accent)]/75"
                        }`}
                      />
                    </div>
                    <span
                      className={`font-mono text-[10px] tabular-nums ${
                        isToday
                          ? "font-semibold text-[var(--text-primary)]"
                          : "text-[var(--text-muted)]"
                      }`}
                    >
                      {isToday ? "今天" : shortLabel}
                    </span>
                  </div>
                );
              })}
            </div>
          </SectionCard>
        </div>
        </div>
      </div>
    </ToolShell>
  );
}
