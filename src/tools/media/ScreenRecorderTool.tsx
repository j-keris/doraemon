import React, { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  Circle,
  Film,
  FolderOpen,
  Loader2,
  Monitor,
  Scan,
  Square,
  Video,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  NativeOnlyNotice,
  PermissionNotice,
  SectionCard,
  ToolShell,
  formatBytes,
} from "@/components/ui";
import { api, isTauri, pickSavePath, revealInFileManager } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { RecorderStatus, RecordingResult, ScreenRegion } from "@/types/tools";

type RecordFormat = "gif" | "mp4";
type CaptureScope = "fullscreen" | "region";

const MAX_WIDTH_OPTIONS: { label: string; value: number | null }[] = [
  { label: "640", value: 640 },
  { label: "800", value: 800 },
  { label: "1024", value: 1024 },
  { label: "1280", value: 1280 },
  { label: "原始", value: null },
];

const MAX_DURATION_OPTIONS: { label: string; value: number | null }[] = [
  { label: "15s", value: 15 },
  { label: "30s", value: 30 },
  { label: "60s", value: 60 },
  { label: "不限", value: null },
];

function timestampSlug(): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}${pad(d.getSeconds())}`;
}

function buildDefaultPath(format: RecordFormat, dataDir?: string | null): string {
  const filename = `doraemon-${timestampSlug()}.${format}`;
  if (dataDir) {
    const posixHome = dataDir.match(/^(\/(?:Users|home)\/[^/]+)/);
    if (posixHome) return `${posixHome[1]}/Desktop/${filename}`;
    const winHome = dataDir.match(/^([A-Za-z]:\\Users\\[^\\]+)/);
    if (winHome) return `${winHome[1]}\\Desktop\\${filename}`;
  }
  return `~/Desktop/${filename}`;
}

function formatTimer(ms: number): string {
  const totalSec = Math.max(0, Math.floor(ms / 1000));
  const min = Math.floor(totalSec / 60);
  const sec = totalSec % 60;
  return `${String(min).padStart(2, "0")}:${String(sec).padStart(2, "0")}`;
}

function formatDurationReadable(ms: number): string {
  if (ms < 1000) return `${ms} ms`;
  return `${(ms / 1000).toFixed(1)} s`;
}

function normalizeEpochMs(ts?: number | null): number | null {
  if (!ts || !Number.isFinite(ts)) return null;
  return ts > 1e12 ? ts : ts * 1000;
}

export default function ScreenRecorderTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const platformInfo = useAppStore((s) => s.platformInfo);

  const [format, setFormat] = useState<RecordFormat>("gif");
  const [outputPath, setOutputPath] = useState(() =>
    buildDefaultPath("gif", platformInfo?.dataDir),
  );
  const [scope, setScope] = useState<CaptureScope>("fullscreen");
  const [region, setRegion] = useState<ScreenRegion>({
    x: 100,
    y: 100,
    width: 800,
    height: 600,
  });
  const [gifFps, setGifFps] = useState(8);
  const [mp4Fps, setMp4Fps] = useState(30);
  const [maxWidth, setMaxWidth] = useState<number | null>(1024);
  const [maxSeconds, setMaxSeconds] = useState<number | null>(30);

  const [status, setStatus] = useState<RecorderStatus>({
    recording: false,
    frameCount: 0,
    hasFfmpeg: Boolean(platformInfo?.hasFfmpeg),
    engine: "native",
  });
  const [busy, setBusy] = useState(false);
  const [startedAtMs, setStartedAtMs] = useState<number | null>(null);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [lastResult, setLastResult] = useState<RecordingResult | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewFailed, setPreviewFailed] = useState(false);

  const userEditedPathRef = useRef(false);
  const stoppingRef = useRef(false);
  const mountedRef = useRef(true);
  const activeRecRef = useRef<{
    outputPath: string;
    format: string;
    startedAtMs: number;
    frameCount: number;
  } | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const handleReveal = (targetPath: string) => {
    void revealInFileManager(targetPath).catch((e) =>
      toast(`无法打开文件位置: ${String(e)}`, "error"),
    );
  };

  // Sync default path once platformInfo.dataDir arrives (if user hasn't picked custom path)
  useEffect(() => {
    if (!userEditedPathRef.current && platformInfo?.dataDir && outputPath.startsWith("~/")) {
      setOutputPath(buildDefaultPath(format, platformInfo.dataDir));
    }
  }, [platformInfo?.dataDir, format, outputPath]);

  // Initial recorder status check
  useEffect(() => {
    if (!native) return;
    void api
      .getRecorderStatus()
      .then((s) => {
        setStatus(s);
        if (s.recording) {
          const startMs = normalizeEpochMs(s.startedAt) ?? Date.now();
          setStartedAtMs(startMs);
          if (s.outputPath) {
            activeRecRef.current = {
              outputPath: s.outputPath,
              format: s.format ?? "gif",
              startedAtMs: startMs,
              frameCount: s.frameCount,
            };
          }
        }
      })
      .catch(() => {
        // ignore transient error
      });
  }, [native]);

  // Poll recorder status every 500ms while recording
  useEffect(() => {
    if (!native || !status.recording) return;
    let active = true;
    const poll = setInterval(() => {
      if (stoppingRef.current) return;
      void api
        .getRecorderStatus()
        .then((next) => {
          if (!active || stoppingRef.current) return;
          if (next.recording) {
            setStatus(next);
            if (activeRecRef.current) {
              activeRecRef.current.frameCount = next.frameCount;
              if (next.outputPath) activeRecRef.current.outputPath = next.outputPath;
            }
            return;
          }

          // Real auto-stop (e.g. maxSeconds reached)
          stoppingRef.current = true;
          setBusy(true);
          const prevRec = activeRecRef.current;
          const savedPath = next.outputPath || prevRec?.outputPath || "";
          const savedFormat = next.format || prevRec?.format || format;
          const savedStarted = normalizeEpochMs(next.startedAt) ?? prevRec?.startedAtMs ?? null;
          const savedFrames = next.frameCount || prevRec?.frameCount || 0;

          setStatus(next);
          setStartedAtMs(null);

          void api
            .stopScreenRecording()
            .then((res) => {
              if (!mountedRef.current) return;
              activeRecRef.current = null;
              setLastResult(res);
              setStatus((prev) => ({ ...prev, recording: false, frameCount: res.frameCount }));
              setPreviewFailed(false);
              setPreviewUrl(`${convertFileSrc(res.outputPath)}?t=${Date.now()}`);
              if (!userEditedPathRef.current) {
                setOutputPath(buildDefaultPath(format, platformInfo?.dataDir));
              }
              toast(`录制已自动停止并保存 (${formatBytes(res.bytes)})`, "info");
            })
            .catch(() => {
              if (!mountedRef.current) return;
              activeRecRef.current = null;
              if (savedPath) {
                setLastResult({
                  outputPath: savedPath,
                  format: savedFormat,
                  bytes: 0,
                  durationMs: savedStarted ? Math.max(0, Date.now() - savedStarted) : 0,
                  frameCount: savedFrames,
                });
                setPreviewFailed(false);
                setPreviewUrl(`${convertFileSrc(savedPath)}?t=${Date.now()}`);
              }
              toast("录制已自动停止", "info");
            })
            .finally(() => {
              stoppingRef.current = false;
              if (mountedRef.current) setBusy(false);
            });
        })
        .catch(() => {
          // ignore transient poll error
        });
    }, 500);
    return () => {
      active = false;
      clearInterval(poll);
    };
  }, [native, status.recording, format, platformInfo?.dataDir, toast]);

  // Smooth elapsed timer tick
  useEffect(() => {
    if (!status.recording || !startedAtMs) {
      setElapsedMs(0);
      return;
    }
    setElapsedMs(Date.now() - startedAtMs);
    const tick = setInterval(() => {
      setElapsedMs(Date.now() - startedAtMs);
    }, 250);
    return () => clearInterval(tick);
  }, [status.recording, startedAtMs]);

  const handleFormatChange = (next: RecordFormat) => {
    setFormat(next);
    setOutputPath((prev) => {
      if (/\.(gif|mp4)$/i.test(prev)) {
        return prev.replace(/\.(gif|mp4)$/i, `.${next}`);
      }
      return buildDefaultPath(next, platformInfo?.dataDir);
    });
  };

  const handlePickSavePath = async () => {
    const picked = await pickSavePath({
      title: `选择 ${format.toUpperCase()} 保存路径`,
      defaultPath: outputPath || buildDefaultPath(format, platformInfo?.dataDir),
      filters: [
        format === "gif"
          ? { name: "GIF 动图", extensions: ["gif"] }
          : { name: "MP4 视频", extensions: ["mp4"] },
      ],
    });
    if (picked) {
      userEditedPathRef.current = true;
      setOutputPath(picked);
    }
  };

  const activeFps = format === "gif" ? gifFps : mp4Fps;

  const handleStart = async () => {
    if (!native || busy || stoppingRef.current || status.recording) return;
    let targetPath = outputPath.trim();
    if (!targetPath) {
      targetPath = buildDefaultPath(format, platformInfo?.dataDir);
      setOutputPath(targetPath);
    }
    if (scope === "region" && (region.width <= 0 || region.height <= 0)) {
      toast("自定义区域的宽高必须大于 0", "error");
      return;
    }
    setBusy(true);
    try {
      const nextStatus = await api.startScreenRecording({
        format,
        outputPath: targetPath,
        region: scope === "region" ? region : null,
        fps: activeFps,
        maxWidth,
        maxSeconds,
      });
      const startMs = normalizeEpochMs(nextStatus.startedAt) ?? Date.now();
      activeRecRef.current = {
        outputPath: nextStatus.outputPath || targetPath,
        format: nextStatus.format || format,
        startedAtMs: startMs,
        frameCount: nextStatus.frameCount,
      };
      setStatus(nextStatus);
      setStartedAtMs(startMs);
      setLastResult(null);
      setPreviewUrl(null);
      setPreviewFailed(false);
      toast(`已开始录制 ${format.toUpperCase()}`, "info");
    } catch (err) {
      toast(`启动录制失败: ${String(err)}`, "error");
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    if (!native || busy || stoppingRef.current || !status.recording) return;
    stoppingRef.current = true;
    setBusy(true);
    try {
      const res = await api.stopScreenRecording();
      activeRecRef.current = null;
      setLastResult(res);
      setStatus((prev) => ({ ...prev, recording: false, frameCount: res.frameCount }));
      setStartedAtMs(null);
      setPreviewFailed(false);
      setPreviewUrl(`${convertFileSrc(res.outputPath)}?t=${Date.now()}`);
      if (!userEditedPathRef.current) {
        setOutputPath(buildDefaultPath(format, platformInfo?.dataDir));
      }
      toast(`录制已保存 (${formatBytes(res.bytes)})`, "success");
    } catch (err) {
      toast(`停止录制失败: ${String(err)}`, "error");
      try {
        const current = await api.getRecorderStatus();
        setStatus(current);
        if (!current.recording) {
          setStartedAtMs(null);
          activeRecRef.current = null;
        }
      } catch {
        // ignore
      }
    } finally {
      stoppingRef.current = false;
      setBusy(false);
    }
  };

  const hasFfmpeg = status.hasFfmpeg || Boolean(platformInfo?.hasFfmpeg);

  return (
    <ToolShell
      title="区域录屏 / GIF"
      description="轻量录制屏幕或指定区域，支持原生 MP4 与免依赖 Rust 内置 GIF 导出"
      actions={
        <div className="flex items-center gap-2">
          <Badge tone={hasFfmpeg ? "green" : "neutral"}>
            {hasFfmpeg ? "FFmpeg 已就绪" : "未检测到 FFmpeg"}
          </Badge>
          {status.engine && <Badge tone="blue">{status.engine}</Badge>}
        </div>
      }
    >
      <NativeOnlyNotice message="屏幕录制需要原生系统录屏权限与编码器，请通过 pnpm tauri dev 在桌面端使用。" />

      <PermissionNotice
        kind="screen_recording"
        message="未授予 macOS「屏幕录制」权限，录屏可能仅捕获桌面壁纸或启动失败。"
        className="mb-4"
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_340px]">
        {/* Left: Controls & Completed Result */}
        <div className="space-y-4">
          <SectionCard
            title="录制参数"
            extra={
              <span className="text-[11px] text-[var(--text-muted)]">
                macOS 原生 screencapture (MP4) · Rust 零依赖内置 GIF 编码器
              </span>
            }
          >
            <div className="space-y-4">
              {/* Format */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  输出格式
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={status.recording}
                    onClick={() => handleFormatChange("gif")}
                    className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition disabled:opacity-50 ${
                      format === "gif"
                        ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)] hover:border-[var(--accent)]/40"
                    }`}
                  >
                    <Film
                      className={`h-4 w-4 ${
                        format === "gif" ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
                      }`}
                    />
                    <div>
                      <p className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                        GIF 动图
                      </p>
                      <p className="text-[10.5px] text-[var(--text-muted)]">
                        内置 Rust 编码，免装 FFmpeg
                      </p>
                    </div>
                  </button>
                  <button
                    type="button"
                    disabled={status.recording}
                    onClick={() => handleFormatChange("mp4")}
                    className={`flex items-center gap-2.5 rounded-xl border px-3.5 py-2.5 text-left transition disabled:opacity-50 ${
                      format === "mp4"
                        ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)] hover:border-[var(--accent)]/40"
                    }`}
                  >
                    <Video
                      className={`h-4 w-4 ${
                        format === "mp4" ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
                      }`}
                    />
                    <div>
                      <p className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                        MP4 视频
                      </p>
                      <p className="text-[10.5px] text-[var(--text-muted)]">
                        原生 screencapture / FFmpeg
                      </p>
                    </div>
                  </button>
                </div>
              </div>

              {/* Output path */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  输出路径
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    disabled={status.recording}
                    value={outputPath}
                    onChange={(e) => {
                      userEditedPathRef.current = true;
                      setOutputPath(e.target.value);
                    }}
                    className="min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[11.5px] outline-none focus:border-[var(--accent)] disabled:opacity-50"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={!native || status.recording}
                    onClick={() => void handlePickSavePath()}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    选择
                  </Button>
                </div>
              </div>

              {/* Capture scope */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  录制范围
                </label>
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={status.recording}
                    onClick={() => setScope("fullscreen")}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition disabled:opacity-50 ${
                      scope === "fullscreen"
                        ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Monitor className="h-3.5 w-3.5" />
                    全屏
                  </button>
                  <button
                    type="button"
                    disabled={status.recording}
                    onClick={() => setScope("region")}
                    className={`inline-flex items-center justify-center gap-1.5 rounded-lg border px-3 py-1.5 text-[12px] font-medium transition disabled:opacity-50 ${
                      scope === "region"
                        ? "border-[var(--accent)] bg-[var(--accent)] text-white"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    <Scan className="h-3.5 w-3.5" />
                    自定义区域
                  </button>
                </div>

                {scope === "region" && (
                  <div className="mt-2.5 grid grid-cols-4 gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-2.5">
                    {(
                      [
                        ["x", "X"],
                        ["y", "Y"],
                        ["width", "宽度"],
                        ["height", "高度"],
                      ] as const
                    ).map(([field, label]) => (
                      <div key={field}>
                        <span className="mb-0.5 block text-[10.5px] text-[var(--text-muted)]">
                          {label} (px)
                        </span>
                        <input
                          type="number"
                          min={field === "width" || field === "height" ? 1 : 0}
                          disabled={status.recording}
                          value={region[field]}
                          onChange={(e) =>
                            setRegion((prev) => ({
                              ...prev,
                              [field]: Math.max(0, Math.round(Number(e.target.value) || 0)),
                            }))
                          }
                          className="w-full rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 py-1 font-mono text-[12px] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    ))}
                  </div>
                )}
              </div>

              {/* FPS */}
              <div>
                <div className="mb-1 flex items-center justify-between text-[12px]">
                  <span className="font-medium text-[var(--text-secondary)]">帧率 (FPS)</span>
                  <span className="font-mono text-[var(--text-primary)]">{activeFps} FPS</span>
                </div>
                {format === "gif" ? (
                  <>
                    <input
                      type="range"
                      min={2}
                      max={15}
                      step={1}
                      disabled={status.recording}
                      value={gifFps}
                      onChange={(e) => setGifFps(Number(e.target.value))}
                      className="w-full accent-[var(--accent)] disabled:opacity-40"
                    />
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                      GIF 推荐 6–10 FPS（约每 {Math.round(1000 / gifFps)} ms 采样一帧），兼顾流畅度与体积。
                    </p>
                  </>
                ) : (
                  <>
                    <input
                      type="range"
                      min={15}
                      max={60}
                      step={5}
                      disabled={status.recording}
                      value={mp4Fps}
                      onChange={(e) => setMp4Fps(Number(e.target.value))}
                      className="w-full accent-[var(--accent)] disabled:opacity-40"
                    />
                    <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                      提示：FFmpeg 后端精确遵循目标 FPS；macOS 原生 screencapture 将由系统自动调节最佳帧率。
                    </p>
                  </>
                )}
              </div>

              {/* Max Width & Safety Cap */}
              <div className="grid gap-4 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                    最大宽度 (px)
                  </label>
                  <div className="flex flex-wrap gap-1">
                    {MAX_WIDTH_OPTIONS.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        disabled={status.recording}
                        onClick={() => setMaxWidth(opt.value)}
                        className={`rounded-md border px-2 py-1 font-mono text-[11px] font-medium transition disabled:opacity-45 ${
                          maxWidth === opt.value
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
                <div>
                  <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                    最长录制保护
                  </label>
                  <div className="flex flex-wrap gap-1">
                    {MAX_DURATION_OPTIONS.map((opt) => (
                      <button
                        key={opt.label}
                        type="button"
                        disabled={status.recording}
                        onClick={() => setMaxSeconds(opt.value)}
                        className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition disabled:opacity-45 ${
                          maxSeconds === opt.value
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </div>
          </SectionCard>

          {/* Completed Recording Card */}
          {lastResult && (
            <SectionCard
              title="录制完成"
              extra={
                <div className="flex items-center gap-1.5">
                  <Badge tone="green">{lastResult.format.toUpperCase()}</Badge>
                  <CopyButton text={lastResult.outputPath} label="复制路径" size="xs" />
                  <Button
                    size="xs"
                    variant="secondary"
                    onClick={() => handleReveal(lastResult.outputPath)}
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    在访达中显示
                  </Button>
                </div>
              }
            >
              <div className="space-y-3">
                <div className="grid grid-cols-3 gap-2.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 text-center">
                  <div>
                    <p className="text-[10.5px] text-[var(--text-muted)]">文件大小</p>
                    <p className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                      {lastResult.bytes > 0 ? formatBytes(lastResult.bytes) : "—"}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10.5px] text-[var(--text-muted)]">录制时长</p>
                    <p className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                      {formatDurationReadable(lastResult.durationMs)}
                    </p>
                  </div>
                  <div>
                    <p className="text-[10.5px] text-[var(--text-muted)]">捕获帧数</p>
                    <p className="mt-0.5 font-mono text-[13px] font-semibold text-[var(--text-primary)]">
                      {lastResult.frameCount} 帧
                    </p>
                  </div>
                </div>

                <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">
                  {lastResult.outputPath}
                </p>

                {previewUrl && !previewFailed && (
                  <div className="bg-checkerboard flex max-h-72 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-color)] p-2">
                    {lastResult.format.toLowerCase() === "gif" ? (
                      <img
                        src={previewUrl}
                        alt="录制的 GIF 预览"
                        onError={() => setPreviewFailed(true)}
                        className="max-h-64 rounded-lg object-contain"
                      />
                    ) : (
                      <video
                        src={previewUrl}
                        controls
                        muted
                        loop
                        playsInline
                        onError={() => setPreviewFailed(true)}
                        className="max-h-64 rounded-lg object-contain"
                      />
                    )}
                  </div>
                )}

                {previewUrl && previewFailed && (
                  <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-amber-500/30 bg-amber-500/8 px-3.5 py-3 text-[12px] text-amber-800 dark:text-amber-200">
                    <div className="flex min-w-0 items-start gap-2">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
                      <div>
                        <p className="font-medium">
                          应用内无法加载
                          {lastResult.format.toLowerCase() === "gif" ? " GIF " : "视频"}预览
                        </p>
                        <p className="mt-0.5 text-[11px] opacity-85">
                          录屏文件已保存到本地，可点击右侧按钮在系统文件管理器中打开播放。
                        </p>
                      </div>
                    </div>
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => handleReveal(lastResult.outputPath)}
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      {platformInfo?.os === "macos" ? "在访达中打开" : "在文件夹中打开"}
                    </Button>
                  </div>
                )}
              </div>
            </SectionCard>
          )}
        </div>

        {/* Right: Big Start / Stop Control Panel */}
        <SectionCard title="控制台" className="h-fit">
          <div className="flex flex-col items-center py-6 text-center">
            {/* Status Indicator */}
            <div className="mb-4 flex items-center gap-2">
              {status.recording ? (
                <>
                  <span className="relative flex h-3 w-3">
                    <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-rose-400 opacity-75" />
                    <span className="relative inline-flex h-3 w-3 rounded-full bg-rose-500" />
                  </span>
                  <span className="text-[12.5px] font-semibold text-rose-600 dark:text-rose-400">
                    正在录制 {(status.format ?? format).toUpperCase()}
                  </span>
                </>
              ) : (
                <>
                  <span className="h-2.5 w-2.5 rounded-full bg-zinc-400/60" />
                  <span className="text-[12.5px] text-[var(--text-muted)]">待机就绪</span>
                </>
              )}
            </div>

            {/* Elapsed Timer */}
            <div className="font-mono text-[42px] leading-none font-semibold tracking-tight tabular-nums text-[var(--text-primary)]">
              {status.recording ? formatTimer(elapsedMs) : "00:00"}
            </div>

            {/* Live frame count / cap */}
            <div className="mt-3 flex items-center gap-2 text-[12px] text-[var(--text-secondary)]">
              <Badge tone={status.recording ? "red" : "neutral"}>
                {status.recording ? `已捕获 ${status.frameCount} 帧` : `${activeFps} FPS`}
              </Badge>
              {maxSeconds !== null && (
                <Badge tone="neutral">上限 {maxSeconds}s</Badge>
              )}
            </div>

            {/* Action Button */}
            <div className="mt-7 w-full">
              {status.recording ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void handleStop()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-rose-600 px-5 py-3 text-[14px] font-semibold text-white shadow-sm transition hover:bg-rose-700 disabled:opacity-50"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Square className="h-4 w-4 fill-current" />
                  )}
                  {busy ? "正在封装保存..." : "停止录制"}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={!native || busy}
                  onClick={() => void handleStart()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-[var(--accent)] px-5 py-3 text-[14px] font-semibold text-white shadow-sm transition hover:bg-[var(--accent-hover)] disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {busy ? (
                    <Loader2 className="h-4 w-4 animate-spin" />
                  ) : (
                    <Circle className="h-4 w-4 fill-rose-400 text-rose-200" />
                  )}
                  {busy ? "启动中..." : `开始录制 ${format.toUpperCase()}`}
                </button>
              )}
            </div>

            {!hasFfmpeg && platformInfo?.os !== "macos" && (
              <p className="mt-4 flex items-start gap-1.5 rounded-lg border border-amber-500/25 bg-amber-500/5 p-2.5 text-left text-[11px] text-amber-700 dark:text-amber-300">
                <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                <span>
                  {platformInfo?.os === "windows"
                    ? "Windows 平台录制 MP4 与 GIF 需要先安装 FFmpeg（winget install Gyan.FFmpeg）。"
                    : "Linux 平台录制 MP4 / GIF 需要系统安装 FFmpeg。"}
                </span>
              </p>
            )}

            <p className="mt-4 text-[11px] leading-relaxed text-[var(--text-muted)]">
              {format === "gif"
                ? "停止录制后将自动通过内置 Rust 编码器生成 GIF，帧数较多时请稍候片刻。"
                : "macOS 默认使用系统原生 screencapture 录制 MP4，低 CPU 占用且无需额外依赖。"}
            </p>
          </div>
        </SectionCard>
      </div>
    </ToolShell>
  );
}
