import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AlertCircle,
  Download,
  FolderOpen,
  ImageDown,
  ImagePlus,
  Loader2,
  Play,
  Trash2,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  NativeOnlyNotice,
  SectionCard,
  SegmentedControl,
  ToolShell,
  formatBytes,
} from "@/components/ui";
import { api, isTauri, pickFiles, revealInFileManager } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { ImageConvertRequest, ImageConvertResult } from "@/types/tools";

type OutputFormat = ImageConvertRequest["format"];
type ResizeMode = "original" | "dimensions" | "percent";

interface BrowserFileItem {
  id: string;
  file: File;
  previewUrl: string;
}

interface BrowserConvertResult {
  id: string;
  inputName: string;
  outputName: string;
  originalBytes: number;
  outputBytes: number;
  width: number;
  height: number;
  downloadUrl?: string;
  error?: string;
}

const FORMATS: { value: OutputFormat; label: string; browserSupported: boolean }[] = [
  { value: "webp", label: "WebP", browserSupported: true },
  { value: "jpeg", label: "JPEG", browserSupported: true },
  { value: "png", label: "PNG", browserSupported: true },
  { value: "bmp", label: "BMP", browserSupported: false },
  { value: "gif", label: "GIF", browserSupported: false },
];

const IMAGE_EXTENSIONS = ["png", "jpg", "jpeg", "webp", "bmp", "gif"];
const QUEUE_VIRTUALIZE_THRESHOLD = 40;
const QUEUE_ROW_HEIGHT = 50;
const QUEUE_OVERSCAN = 10;

function basename(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx < 0 ? filePath : filePath.slice(idx + 1);
}

function dirname(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  if (idx === 2 && filePath[1] === ":") return filePath.slice(0, 3);
  return filePath.slice(0, idx);
}

function stripExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx > 0 ? name.slice(0, idx) : name;
}

function compressionBadge(original: number, output: number) {
  if (original <= 0) return <Badge tone="neutral">—</Badge>;
  const pct = ((output - original) / original) * 100;
  if (pct < -0.1) {
    return <Badge tone="green">{pct.toFixed(1)}%</Badge>;
  }
  if (pct > 0.1) {
    return <Badge tone="amber">+{pct.toFixed(1)}%</Badge>;
  }
  return <Badge tone="neutral">0%</Badge>;
}

function loadImageElement(src: string): Promise<HTMLImageElement> {
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => resolve(img);
    img.onerror = () => reject(new Error("无法解码该图片"));
    img.src = src;
  });
}

async function convertBrowserFile(
  item: BrowserFileItem,
  opts: {
    format: OutputFormat;
    quality: number;
    resizeMode: ResizeMode;
    resizeWidth: number | null;
    resizeHeight: number | null;
    scalePercent: number;
    keepAspect: boolean;
    suffix: string;
  },
): Promise<BrowserConvertResult> {
  const ext = opts.format === "jpeg" ? "jpg" : opts.format;
  const outputName = `${stripExt(item.file.name)}${opts.suffix}.${ext}`;
  try {
    const img = await loadImageElement(item.previewUrl);
    let targetW = img.naturalWidth;
    let targetH = img.naturalHeight;

    if (opts.resizeMode === "percent") {
      const ratio = Math.max(0.05, Math.min(4, opts.scalePercent / 100));
      targetW = Math.max(1, Math.round(targetW * ratio));
      targetH = Math.max(1, Math.round(targetH * ratio));
    } else if (opts.resizeMode === "dimensions") {
      const reqW = opts.resizeWidth && opts.resizeWidth > 0 ? opts.resizeWidth : null;
      const reqH = opts.resizeHeight && opts.resizeHeight > 0 ? opts.resizeHeight : null;
      if (reqW && reqH) {
        if (opts.keepAspect) {
          const scale = Math.min(reqW / targetW, reqH / targetH);
          targetW = Math.max(1, Math.round(targetW * scale));
          targetH = Math.max(1, Math.round(targetH * scale));
        } else {
          targetW = reqW;
          targetH = reqH;
        }
      } else if (reqW) {
        targetH = opts.keepAspect ? Math.max(1, Math.round((targetH * reqW) / targetW)) : targetH;
        targetW = reqW;
      } else if (reqH) {
        targetW = opts.keepAspect ? Math.max(1, Math.round((targetW * reqH) / targetH)) : targetW;
        targetH = reqH;
      }
    }

    const canvas = document.createElement("canvas");
    canvas.width = targetW;
    canvas.height = targetH;
    let blob: Blob;
    try {
      const ctx = canvas.getContext("2d");
      if (!ctx) throw new Error("浏览器 Canvas 上下文不可用");
      if (opts.format === "jpeg") {
        ctx.fillStyle = "#ffffff";
        ctx.fillRect(0, 0, targetW, targetH);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(img, 0, 0, targetW, targetH);

      const mime = `image/${opts.format}`;
      blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) =>
            b
              ? resolve(b)
              : reject(new Error(`当前浏览器不支持导出 ${opts.format.toUpperCase()}`)),
          mime,
          opts.format === "png" ? undefined : opts.quality / 100,
        );
      });
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
    const downloadUrl = URL.createObjectURL(blob);
    return {
      id: item.id,
      inputName: item.file.name,
      outputName,
      originalBytes: item.file.size,
      outputBytes: blob.size,
      width: targetW,
      height: targetH,
      downloadUrl,
    };
  } catch (err) {
    return {
      id: item.id,
      inputName: item.file.name,
      outputName,
      originalBytes: item.file.size,
      outputBytes: 0,
      width: 0,
      height: 0,
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

export default function ImageConverterTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Native state
  const [nativePaths, setNativePaths] = useState<string[]>([]);
  const [outputDir, setOutputDir] = useState("");
  const [nativeResults, setNativeResults] = useState<ImageConvertResult[]>([]);

  // Browser state
  const [browserFiles, setBrowserFiles] = useState<BrowserFileItem[]>([]);
  const [browserResults, setBrowserResults] = useState<BrowserConvertResult[]>([]);
  const [dragOver, setDragOver] = useState(false);

  // Shared conversion options
  const [format, setFormat] = useState<OutputFormat>("webp");
  const [quality, setQuality] = useState(82);
  const [resizeMode, setResizeMode] = useState<ResizeMode>("original");
  const [resizeWidth, setResizeWidth] = useState("");
  const [resizeHeight, setResizeHeight] = useState("");
  const [scalePercent, setScalePercent] = useState(100);
  const [keepAspect, setKeepAspect] = useState(true);
  const [suffix, setSuffix] = useState("");
  const [running, setRunning] = useState(false);

  // Clean up object URLs & queue virtual scrolling
  const mountedRef = useRef(true);
  const queueListRef = useRef<HTMLDivElement>(null);
  const queueScrollRafRef = useRef<number | null>(null);
  const [queueScrollTop, setQueueScrollTop] = useState(0);
  const [queueViewportHeight, setQueueViewportHeight] = useState(320);
  const browserFilesRef = useRef(browserFiles);
  browserFilesRef.current = browserFiles;
  const browserResultsRef = useRef(browserResults);
  browserResultsRef.current = browserResults;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (queueScrollRafRef.current !== null) cancelAnimationFrame(queueScrollRafRef.current);
      for (const f of browserFilesRef.current) URL.revokeObjectURL(f.previewUrl);
      for (const r of browserResultsRef.current) {
        if (r.downloadUrl) URL.revokeObjectURL(r.downloadUrl);
      }
    };
  }, []);

  const inputCount = native ? nativePaths.length : browserFiles.length;
  const isQueueVirtualized = inputCount > QUEUE_VIRTUALIZE_THRESHOLD;

  useEffect(() => {
    const el = queueListRef.current;
    if (!el) return;
    const update = () => {
      if (el.clientHeight > 0) {
        setQueueViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      }
    };
    update();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(update);
    observer.observe(el);
    return () => observer.disconnect();
  }, [inputCount, nativeResults.length, browserResults.length]);

  const handleQueueScroll = useCallback(() => {
    if (!isQueueVirtualized || !queueListRef.current) return;
    const nextTop = queueListRef.current.scrollTop;
    if (queueScrollRafRef.current !== null) return;
    queueScrollRafRef.current = requestAnimationFrame(() => {
      queueScrollRafRef.current = null;
      const latest = queueListRef.current?.scrollTop ?? nextTop;
      setQueueScrollTop((prev) => (prev === latest ? prev : latest));
    });
  }, [isQueueVirtualized]);

  const queueSlice = useMemo(() => {
    if (!isQueueVirtualized || inputCount === 0) {
      return { start: 0, end: inputCount, topSpacer: 0, bottomSpacer: 0 };
    }
    const first = Math.max(0, Math.floor(Math.max(0, queueScrollTop) / QUEUE_ROW_HEIGHT));
    const last = Math.min(
      inputCount - 1,
      Math.floor(Math.max(0, queueScrollTop + queueViewportHeight) / QUEUE_ROW_HEIGHT),
    );
    const start = Math.max(0, first - QUEUE_OVERSCAN);
    const end = Math.min(inputCount, last + QUEUE_OVERSCAN + 1);
    return {
      start,
      end,
      topSpacer: start * QUEUE_ROW_HEIGHT,
      bottomSpacer: Math.max(0, (inputCount - end) * QUEUE_ROW_HEIGHT),
    };
  }, [inputCount, isQueueVirtualized, queueScrollTop, queueViewportHeight]);

  const visibleNativePaths = useMemo(
    () => (isQueueVirtualized ? nativePaths.slice(queueSlice.start, queueSlice.end) : nativePaths),
    [isQueueVirtualized, nativePaths, queueSlice.end, queueSlice.start],
  );
  const visibleBrowserFiles = useMemo(
    () =>
      isQueueVirtualized ? browserFiles.slice(queueSlice.start, queueSlice.end) : browserFiles,
    [browserFiles, isQueueVirtualized, queueSlice.end, queueSlice.start],
  );

  const handlePickNativeImages = async () => {
    const picked = await pickFiles({
      multiple: true,
      title: "选择要转换的图片",
      filters: [{ name: "图片文件", extensions: IMAGE_EXTENSIONS }],
    });
    if (!picked || picked.length === 0) return;
    setNativePaths((prev) => {
      const seen = new Set(prev);
      const next = [...prev];
      for (const p of picked) {
        if (!seen.has(p)) {
          seen.add(p);
          next.push(p);
        }
      }
      return next;
    });
    if (!outputDir && picked[0]) {
      const parent = dirname(picked[0]);
      if (parent) {
        const sep = parent.includes("\\") ? "\\" : "/";
        const base = parent.endsWith(sep) ? parent : `${parent}${sep}`;
        setOutputDir(`${base}converted`);
      }
    }
  };

  const handlePickOutputDir = async () => {
    const picked = await pickFiles({ directory: true, title: "选择输出目录" });
    if (picked?.[0]) setOutputDir(picked[0]);
  };

  const addBrowserFiles = (files: FileList | File[]) => {
    const list = Array.from(files).filter((f) => f.type.startsWith("image/"));
    if (list.length === 0) {
      toast("请选择有效的图片文件", "error");
      return;
    }
    const items: BrowserFileItem[] = list.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      previewUrl: URL.createObjectURL(file),
    }));
    setBrowserFiles((prev) => [...prev, ...items]);
  };

  const handleClear = () => {
    if (native) {
      setNativePaths([]);
      setNativeResults([]);
    } else {
      for (const f of browserFiles) URL.revokeObjectURL(f.previewUrl);
      for (const r of browserResults) {
        if (r.downloadUrl) URL.revokeObjectURL(r.downloadUrl);
      }
      setBrowserFiles([]);
      setBrowserResults([]);
    }
  };

  const handleConvert = async () => {
    if (inputCount === 0) return;
    const parsedW = resizeWidth.trim() ? Math.max(1, Math.round(Number(resizeWidth))) : null;
    const parsedH = resizeHeight.trim() ? Math.max(1, Math.round(Number(resizeHeight))) : null;
    if (resizeMode === "dimensions" && parsedW !== null && !Number.isFinite(parsedW)) {
      toast("请输入有效的目标宽度", "error");
      return;
    }
    if (resizeMode === "dimensions" && parsedH !== null && !Number.isFinite(parsedH)) {
      toast("请输入有效的目标高度", "error");
      return;
    }

    setRunning(true);
    try {
      if (native) {
        if (!outputDir.trim()) {
          toast("请先选择输出目录", "error");
          return;
        }
        const req: ImageConvertRequest = {
          inputPaths: nativePaths,
          outputDir: outputDir.trim(),
          format,
          quality,
          resizeWidth: resizeMode === "dimensions" ? parsedW : null,
          resizeHeight: resizeMode === "dimensions" ? parsedH : null,
          scalePercent: resizeMode === "percent" ? scalePercent : null,
          keepAspect,
          suffix: suffix.trim() ? suffix.trim() : null,
        };
        const results = await api.convertImages(req);
        setNativeResults(results);
        const failCount = results.filter((r) => Boolean(r.error)).length;
        if (failCount === 0) {
          toast(`已成功转换 ${results.length} 张图片`, "success");
        } else {
          toast(`完成 ${results.length - failCount} 张，失败 ${failCount} 张`, "info");
        }
      } else {
        for (const r of browserResults) {
          if (r.downloadUrl) URL.revokeObjectURL(r.downloadUrl);
        }
        const results: BrowserConvertResult[] = [];
        for (const item of browserFiles) {
          const converted = await convertBrowserFile(item, {
            format,
            quality,
            resizeMode,
            resizeWidth: parsedW,
            resizeHeight: parsedH,
            scalePercent,
            keepAspect,
            suffix: suffix.trim(),
          });
          if (!mountedRef.current) {
            if (converted.downloadUrl) URL.revokeObjectURL(converted.downloadUrl);
            for (const r of results) {
              if (r.downloadUrl) URL.revokeObjectURL(r.downloadUrl);
            }
            return;
          }
          results.push(converted);
        }
        setBrowserResults(results);
        const failCount = results.filter((r) => Boolean(r.error)).length;
        toast(
          failCount === 0
            ? `已转换 ${results.length} 张图片，可点击下载`
            : `完成 ${results.length - failCount} 张，失败 ${failCount} 张`,
          failCount === 0 ? "success" : "info",
        );
      }
    } catch (err) {
      if (mountedRef.current) {
        toast(`批量转换失败: ${String(err)}`, "error");
      }
    } finally {
      if (mountedRef.current) setRunning(false);
    }
  };

  const summary = useMemo(() => {
    const list = native
      ? nativeResults.filter((r) => !r.error)
      : browserResults.filter((r) => !r.error);
    const orig = list.reduce((sum, r) => sum + r.originalBytes, 0);
    const out = list.reduce((sum, r) => sum + r.outputBytes, 0);
    return { count: list.length, orig, out };
  }, [native, nativeResults, browserResults]);

  const qualityApplicable = format === "jpeg" || format === "webp";

  const handleDownloadAllBrowser = () => {
    for (const r of browserResults) {
      if (!r.downloadUrl) continue;
      const a = document.createElement("a");
      a.href = r.downloadUrl;
      a.download = r.outputName;
      a.click();
    }
  };

  return (
    <ToolShell
      title="图片压缩 / 转换"
      description="PNG / JPG / WebP / BMP / GIF 批量格式互转、压缩与尺寸缩放"
      fullHeight
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => (native ? void handlePickNativeImages() : fileInputRef.current?.click())}
          >
            <ImagePlus className="h-3.5 w-3.5" />
            添加图片
          </Button>
          {inputCount > 0 && (
            <Button size="sm" variant="ghost" onClick={handleClear} disabled={running}>
              <Trash2 className="h-3.5 w-3.5" />
              清空
            </Button>
          )}
          <Button
            size="sm"
            variant="primary"
            onClick={() => void handleConvert()}
            disabled={inputCount === 0 || running}
          >
            {running ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Play className="h-3.5 w-3.5" />}
            {running ? "转换中..." : `开始转换 (${inputCount})`}
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        <NativeOnlyNotice message="浏览器预览模式支持通过 HTML5 Canvas 离线压缩与转换 PNG / JPEG / WebP；BMP / GIF 及直接写入本地目录请在桌面端使用。" />

        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) addBrowserFiles(e.target.files);
            e.target.value = "";
          }}
        />

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[310px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
          {/* Left: Conversion Settings */}
          <SectionCard
            title="转换参数"
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex-1 min-h-0 overflow-y-auto"
          >
            <div className="space-y-4">
              {/* Format */}
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  目标格式
                </label>
                <div className="grid grid-cols-5 gap-1">
                  {FORMATS.map((item) => {
                    const disabled = !native && !item.browserSupported;
                    const active = format === item.value;
                    return (
                      <button
                        key={item.value}
                        type="button"
                        disabled={disabled}
                        onClick={() => setFormat(item.value)}
                        title={disabled ? "浏览器模式暂不支持，请在桌面端使用" : item.label}
                        className={`h-8 cursor-pointer rounded-full border px-1 text-[11.5px] font-medium transition-colors disabled:cursor-not-allowed disabled:opacity-40 ${
                          active
                            ? "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {item.label}
                      </button>
                    );
                  })}
                </div>
              </div>

            {/* Quality */}
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--text-secondary)]">压缩质量</span>
                <span className="font-mono text-[var(--text-primary)]">
                  {qualityApplicable ? `${quality}%` : "无损 / 固定"}
                </span>
              </div>
              <input
                type="range"
                min={1}
                max={100}
                value={quality}
                onChange={(e) => setQuality(Number(e.target.value))}
                disabled={!qualityApplicable}
                className="w-full accent-[var(--accent)] disabled:opacity-40"
              />
              <div className="mt-1 flex justify-between text-[11px] text-[var(--text-muted)]">
                <span>体积更小</span>
                <span>{qualityApplicable ? "推荐 75–85" : `${format.toUpperCase()} 不使用质量参数`}</span>
                <span>画质更高</span>
              </div>
            </div>

            {/* Resize Mode */}
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                尺寸缩放
              </label>
              <SegmentedControl<ResizeMode>
                ariaLabel="尺寸缩放模式"
                size="xs"
                fullWidth
                value={resizeMode}
                onChange={setResizeMode}
                options={[
                  { value: "original", label: "保持原尺寸" },
                  { value: "dimensions", label: "指定宽高" },
                  { value: "percent", label: "按比例" },
                ]}
              />

              {resizeMode === "dimensions" && (
                <div className="mt-2.5 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="grid grid-cols-2 gap-2">
                    <div>
                      <span className="mb-1 block text-[11px] text-[var(--text-muted)]">宽度 (px)</span>
                      <input
                        type="number"
                        min={1}
                        placeholder="自动"
                        value={resizeWidth}
                        onChange={(e) => setResizeWidth(e.target.value)}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)]"
                      />
                    </div>
                    <div>
                      <span className="mb-1 block text-[11px] text-[var(--text-muted)]">高度 (px)</span>
                      <input
                        type="number"
                        min={1}
                        placeholder="自动"
                        value={resizeHeight}
                        onChange={(e) => setResizeHeight(e.target.value)}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)]"
                      />
                    </div>
                  </div>
                  <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={keepAspect}
                      onChange={(e) => setKeepAspect(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    保持原始宽高比
                  </label>
                </div>
              )}

              {resizeMode === "percent" && (
                <div className="mt-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                  <div className="mb-1 flex items-center justify-between text-[12px]">
                    <span className="text-[var(--text-secondary)]">缩放比例</span>
                    <span className="font-mono text-[var(--text-primary)]">{scalePercent}%</span>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={200}
                    step={5}
                    value={scalePercent}
                    onChange={(e) => setScalePercent(Number(e.target.value))}
                    className="w-full accent-[var(--accent)]"
                  />
                  <div className="mt-2 flex flex-wrap gap-1.5">
                    {[25, 50, 75, 100, 150].map((p) => (
                      <button
                        key={p}
                        type="button"
                        onClick={() => setScalePercent(p)}
                        className={`cursor-pointer rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium transition-colors ${
                          scalePercent === p
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                            : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {p}%
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>

            {/* Filename suffix */}
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                文件名后缀（可选）
              </label>
              <input
                type="text"
                placeholder="例如 _min 或 @0.5x"
                value={suffix}
                onChange={(e) => setSuffix(e.target.value)}
                className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
              />
            </div>

            {/* Output directory (native only) */}
            {native && (
              <div>
                <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                  输出目录
                </label>
                <div className="flex gap-1.5">
                  <input
                    type="text"
                    value={outputDir}
                    onChange={(e) => setOutputDir(e.target.value)}
                    placeholder="选择输出文件夹..."
                    className="h-8 min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  />
                  <Button variant="secondary" size="sm" onClick={() => void handlePickOutputDir()}>
                    <FolderOpen className="h-3.5 w-3.5" />
                    浏览
                  </Button>
                </div>
              </div>
            )}
          </div>
        </SectionCard>

        {/* Right: Queue & Results */}
        <div className="flex h-full min-h-0 flex-col gap-4">
          <SectionCard
            title={`待处理图片 (${inputCount})`}
            className={
              (native ? nativeResults.length > 0 : browserResults.length > 0)
                ? "flex max-h-[44%] min-h-0 shrink-0 flex-col"
                : "flex min-h-0 flex-1 flex-col"
            }
            bodyClassName="flex flex-1 min-h-0 flex-col"
            extra={
              inputCount > 0 ? (
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => (native ? void handlePickNativeImages() : fileInputRef.current?.click())}
                >
                  <ImagePlus className="h-3.5 w-3.5" />
                  继续添加
                </Button>
              ) : undefined
            }
          >
            {inputCount === 0 ? (
              <div
                onDragOver={(e) => {
                  if (native) return;
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  if (native) return;
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files?.length) addBrowserFiles(e.dataTransfer.files);
                }}
                className={`flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center transition-colors ${
                  dragOver
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                    : "border-[var(--border-strong)] bg-[var(--bg-surface)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/50"
                }`}
              >
                <div
                  className={`mb-3 flex h-10 w-10 items-center justify-center rounded-xl border transition-colors ${
                    dragOver
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                      : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                  }`}
                >
                  <ImageDown className="h-5 w-5" />
                </div>
                <p className="m-0 text-[13.5px] font-semibold text-[var(--text-primary)]">
                  尚未添加图片
                </p>
                <p className="mt-1.5 max-w-md text-[12px] leading-relaxed text-[var(--text-muted)]">
                  {native
                    ? "支持 PNG、JPG、WebP、BMP、GIF 批量导入与并发转换"
                    : "拖拽图片到此处，或点击下方按钮选择本地图片（完全在浏览器本地处理）"}
                </p>
                <div className="mt-4">
                  <Button
                    size="sm"
                    variant="primary"
                    onClick={() =>
                      native ? void handlePickNativeImages() : fileInputRef.current?.click()
                    }
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    选择图片
                  </Button>
                </div>
              </div>
            ) : (
              <div
                onDragOver={(e) => {
                  if (native) return;
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  if (native) return;
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files?.length) addBrowserFiles(e.dataTransfer.files);
                }}
                className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border bg-[var(--bg-surface)] transition-colors ${
                  dragOver
                    ? "border-[var(--accent)] bg-[var(--accent-soft)]/30"
                    : "border-[var(--border-color)]"
                }`}
              >
                <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                  <span>图片队列</span>
                  <span>操作</span>
                </div>
                <div
                  ref={queueListRef}
                  onScroll={handleQueueScroll}
                  className="min-h-0 flex-1 divide-y divide-[var(--border-subtle)] overflow-y-auto"
                >
                  {queueSlice.topSpacer > 0 && (
                    <div aria-hidden="true" style={{ height: queueSlice.topSpacer }} />
                  )}
                  {native
                    ? visibleNativePaths.map((p) => (
                        <div
                          key={p}
                          style={isQueueVirtualized ? { height: QUEUE_ROW_HEIGHT } : undefined}
                          className="flex items-center justify-between gap-3 px-3 py-2 text-[12px] transition-colors hover:bg-[var(--bg-hover-soft)]"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <img
                              src={convertFileSrc(p)}
                              alt={basename(p)}
                              loading="lazy"
                              decoding="async"
                              className="bg-checkerboard h-8 w-8 shrink-0 rounded-lg border border-[var(--border-color)] object-cover"
                              onError={(e) => {
                                e.currentTarget.style.display = "none";
                              }}
                            />
                            <div className="min-w-0">
                              <p className="truncate font-medium text-[var(--text-primary)]">{basename(p)}</p>
                              <p className="truncate font-mono text-[11px] text-[var(--text-muted)]">{p}</p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => setNativePaths((prev) => prev.filter((item) => item !== p))}
                            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-500"
                            title="移除"
                            aria-label="移除图片"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))
                    : visibleBrowserFiles.map((item) => (
                        <div
                          key={item.id}
                          style={isQueueVirtualized ? { height: QUEUE_ROW_HEIGHT } : undefined}
                          className="flex items-center justify-between gap-3 px-3 py-2 text-[12px] transition-colors hover:bg-[var(--bg-hover-soft)]"
                        >
                          <div className="flex min-w-0 items-center gap-2.5">
                            <img
                              src={item.previewUrl}
                              alt={item.file.name}
                              loading="lazy"
                              decoding="async"
                              className="bg-checkerboard h-8 w-8 shrink-0 rounded-lg border border-[var(--border-color)] object-cover"
                            />
                            <div className="min-w-0">
                              <p className="truncate font-medium text-[var(--text-primary)]">
                                {item.file.name}
                              </p>
                              <p className="text-[11px] text-[var(--text-muted)]">
                                {formatBytes(item.file.size)} · {item.file.type || "image"}
                              </p>
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              URL.revokeObjectURL(item.previewUrl);
                              setBrowserFiles((prev) => prev.filter((f) => f.id !== item.id));
                            }}
                            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-500"
                            title="移除"
                            aria-label="移除图片"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      ))}
                  {queueSlice.bottomSpacer > 0 && (
                    <div aria-hidden="true" style={{ height: queueSlice.bottomSpacer }} />
                  )}
                </div>
              </div>
            )}
          </SectionCard>

          {/* Results Table */}
          {(native ? nativeResults.length > 0 : browserResults.length > 0) && (
            <SectionCard
              title="转换结果"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="flex flex-1 min-h-0 flex-col"
              extra={
                <div className="flex items-center gap-2">
                  {summary.count > 0 && (
                    <div className="flex items-center gap-1.5 text-[11px] text-[var(--text-secondary)]">
                      <span>
                        {formatBytes(summary.orig)} → {formatBytes(summary.out)}
                      </span>
                      {compressionBadge(summary.orig, summary.out)}
                    </div>
                  )}
                  {!native && browserResults.some((r) => r.downloadUrl) && (
                    <Button size="xs" variant="secondary" onClick={handleDownloadAllBrowser}>
                      <Download className="h-3 w-3" />
                      全部下载
                    </Button>
                  )}
                  {native && outputDir && (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() =>
                        void revealInFileManager(outputDir).catch((e) =>
                          toast(`无法打开文件位置: ${String(e)}`, "error"),
                        )
                      }
                    >
                      <FolderOpen className="h-3 w-3" />
                      打开目录
                    </Button>
                  )}
                </div>
              }
            >
              <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                <table className="w-full text-left text-[12px]">
                  <thead className="sticky top-0 z-10 border-b border-[var(--border-color)] bg-[var(--bg-subtle)] text-[11px] font-medium text-[var(--text-muted)]">
                    <tr>
                      <th className="px-3 py-2 font-medium">文件</th>
                      <th className="px-3 py-2 font-medium">尺寸</th>
                      <th className="px-3 py-2 font-medium">大小变化</th>
                      <th className="px-3 py-2 font-medium">压缩率</th>
                      <th className="px-3 py-2 text-right font-medium">操作</th>
                    </tr>
                  </thead>
                  <tbody className="divide-y divide-[var(--border-subtle)]">
                    {native
                      ? nativeResults.map((r) => (
                          <tr
                            key={`${r.inputPath}-${r.outputPath}`}
                            className="transition-colors hover:bg-[var(--bg-hover-soft)]"
                          >
                            <td className="max-w-[220px] px-3 py-2.5">
                              <p className="truncate font-medium text-[var(--text-primary)]">
                                {basename(r.error ? r.inputPath : r.outputPath)}
                              </p>
                              {r.error && (
                                <p
                                  className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-rose-500"
                                  title={r.error}
                                >
                                  <AlertCircle className="h-3 w-3 shrink-0" />
                                  {r.error}
                                </p>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                              {r.error ? "—" : `${r.width} × ${r.height}`}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                              {r.error
                                ? formatBytes(r.originalBytes)
                                : `${formatBytes(r.originalBytes)} → ${formatBytes(r.outputBytes)}`}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              {r.error ? (
                                <Badge tone="red">失败</Badge>
                              ) : (
                                compressionBadge(r.originalBytes, r.outputBytes)
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 text-right">
                              {!r.error && (
                                <Button
                                  size="xs"
                                  variant="ghost"
                                  onClick={() =>
                                    void revealInFileManager(r.outputPath).catch((e) =>
                                      toast(`无法打开文件位置: ${String(e)}`, "error"),
                                    )
                                  }
                                >
                                  <FolderOpen className="h-3.5 w-3.5" />
                                  定位
                                </Button>
                              )}
                            </td>
                          </tr>
                        ))
                      : browserResults.map((r) => (
                          <tr key={r.id} className="transition-colors hover:bg-[var(--bg-hover-soft)]">
                            <td className="max-w-[220px] px-3 py-2.5">
                              <p className="truncate font-medium text-[var(--text-primary)]">
                                {r.error ? r.inputName : r.outputName}
                              </p>
                              {r.error && (
                                <p
                                  className="mt-0.5 flex items-center gap-1 truncate text-[11px] text-rose-500"
                                  title={r.error}
                                >
                                  <AlertCircle className="h-3 w-3 shrink-0" />
                                  {r.error}
                                </p>
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                              {r.error ? "—" : `${r.width} × ${r.height}`}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 font-mono text-[11px] text-[var(--text-secondary)]">
                              {r.error
                                ? formatBytes(r.originalBytes)
                                : `${formatBytes(r.originalBytes)} → ${formatBytes(r.outputBytes)}`}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5">
                              {r.error ? (
                                <Badge tone="red">失败</Badge>
                              ) : (
                                compressionBadge(r.originalBytes, r.outputBytes)
                              )}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2.5 text-right">
                              {r.downloadUrl && (
                                <a
                                  href={r.downloadUrl}
                                  download={r.outputName}
                                  className="inline-flex h-7 items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-3 text-[11.5px] font-medium text-[var(--text-secondary)] [box-shadow:var(--btn-secondary-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)]"
                                >
                                  <Download className="h-3 w-3" />
                                  下载
                                </a>
                              )}
                            </td>
                          </tr>
                        ))}
                  </tbody>
                </table>
              </div>
            </SectionCard>
          )}
        </div>
      </div>
      </div>
    </ToolShell>
  );
}
