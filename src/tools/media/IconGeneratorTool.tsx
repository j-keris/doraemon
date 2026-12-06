import React, { useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import {
  AlertTriangle,
  AppWindow,
  Check,
  FileCode,
  FolderOpen,
  ImagePlus,
  Loader2,
  Sparkles,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  NativeOnlyNotice,
  SectionCard,
  ToolShell,
} from "@/components/ui";
import { api, isTauri, pickFiles, revealInFileManager } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { IconGenResult } from "@/types/tools";

const ALL_SIZES = [16, 24, 32, 48, 64, 128, 180, 192, 256, 512, 1024] as const;

interface Preset {
  label: string;
  sizes: number[];
  ico: boolean;
  icns: boolean;
  manifest: boolean;
}

const PRESETS: Preset[] = [
  {
    label: "全套",
    sizes: [...ALL_SIZES],
    ico: true,
    icns: true,
    manifest: true,
  },
  {
    label: "Web/Favicon",
    sizes: [16, 24, 32, 48, 64, 180],
    ico: true,
    icns: false,
    manifest: false,
  },
  {
    label: "macOS",
    sizes: [16, 32, 64, 128, 256, 512, 1024],
    ico: false,
    icns: true,
    manifest: false,
  },
  {
    label: "PWA",
    sizes: [48, 128, 180, 192, 256, 512],
    ico: false,
    icns: false,
    manifest: true,
  },
];

function dirname(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  if (idx < 0) return "";
  if (idx === 0) return "/";
  if (idx === 2 && filePath[1] === ":") return filePath.slice(0, 3);
  return filePath.slice(0, idx);
}

function basename(filePath: string): string {
  const idx = Math.max(filePath.lastIndexOf("/"), filePath.lastIndexOf("\\"));
  return idx < 0 ? filePath : filePath.slice(idx + 1);
}

export default function IconGeneratorTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [inputPath, setInputPath] = useState("");
  const [sourceName, setSourceName] = useState("");
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [objectUrl, setObjectUrl] = useState<string | null>(null);
  const [dimensions, setDimensions] = useState<{ w: number; h: number } | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const [selectedSizes, setSelectedSizes] = useState<number[]>([...ALL_SIZES]);
  const [generateIco, setGenerateIco] = useState(true);
  const [generateIcns, setGenerateIcns] = useState(true);
  const [generateManifest, setGenerateManifest] = useState(true);
  const [outputDir, setOutputDir] = useState("");

  const [running, setRunning] = useState(false);
  const [result, setResult] = useState<IconGenResult | null>(null);

  const objectUrlRef = useRef(objectUrl);
  objectUrlRef.current = objectUrl;
  useEffect(() => {
    return () => {
      if (objectUrlRef.current) URL.revokeObjectURL(objectUrlRef.current);
    };
  }, []);

  const loadBrowserFile = (file: File) => {
    if (!file.type.startsWith("image/")) {
      toast("请选择有效的图片文件", "error");
      return;
    }
    if (objectUrl) URL.revokeObjectURL(objectUrl);
    const url = URL.createObjectURL(file);
    setObjectUrl(url);
    setPreviewUrl(url);
    setSourceName(file.name);
    setInputPath("");
    setDimensions(null);
    setResult(null);
  };

  const handlePickSource = async () => {
    if (!native) {
      fileInputRef.current?.click();
      return;
    }
    const picked = await pickFiles({
      multiple: false,
      title: "选择源图标图片（建议 1024×1024 PNG）",
      filters: [{ name: "图片文件", extensions: ["png", "jpg", "jpeg", "webp", "bmp"] }],
    });
    const path = picked?.[0];
    if (!path) return;
    if (objectUrl) {
      URL.revokeObjectURL(objectUrl);
      setObjectUrl(null);
    }
    setInputPath(path);
    setSourceName(basename(path));
    setPreviewUrl(convertFileSrc(path));
    setDimensions(null);
    setResult(null);
    if (!outputDir) {
      const parent = dirname(path);
      if (parent) {
        const sep = parent.includes("\\") ? "\\" : "/";
        const base = parent.endsWith(sep) ? parent : `${parent}${sep}`;
        setOutputDir(`${base}app-icons`);
      }
    }
  };

  const handlePickOutputDir = async () => {
    const picked = await pickFiles({ directory: true, title: "选择输出目录" });
    if (picked?.[0]) setOutputDir(picked[0]);
  };

  const toggleSize = (size: number) => {
    setSelectedSizes((prev) =>
      prev.includes(size)
        ? prev.filter((s) => s !== size)
        : [...prev, size].sort((a, b) => a - b),
    );
  };

  const applyPreset = (preset: Preset) => {
    setSelectedSizes([...preset.sizes]);
    setGenerateIco(preset.ico);
    setGenerateIcns(preset.icns);
    setGenerateManifest(preset.manifest);
  };

  const handleGenerate = async () => {
    if (!native) return;
    if (!inputPath) {
      toast("请先选择源图标图片", "error");
      return;
    }
    if (!outputDir.trim()) {
      toast("请先选择输出目录", "error");
      return;
    }
    if (selectedSizes.length === 0 && !generateIco && !generateIcns && !generateManifest) {
      toast("请至少勾选一个输出尺寸或封装格式", "error");
      return;
    }
    setRunning(true);
    try {
      const res = await api.generateAppIcons({
        inputPath,
        outputDir: outputDir.trim(),
        sizes: selectedSizes,
        generateIco,
        generateIcns,
        generateManifest,
      });
      setResult(res);
      toast(`已生成 ${res.generatedFiles.length} 个图标文件`, "success");
    } catch (err) {
      toast(`生成图标失败: ${String(err)}`, "error");
    } finally {
      setRunning(false);
    }
  };

  const isNonSquare = dimensions && dimensions.w !== dimensions.h;
  const isLowRes = dimensions && Math.min(dimensions.w, dimensions.h) < 512;

  return (
    <ToolShell
      title="应用图标生成"
      description="一键从单张图导出 .icns / .ico / Favicon 与多尺寸 PNG 套件"
      actions={
        <>
          <Button variant="secondary" onClick={() => void handlePickSource()}>
            <ImagePlus className="h-3.5 w-3.5" />
            选择源图
          </Button>
          <Button
            variant="primary"
            disabled={!native || !inputPath || running}
            onClick={() => void handleGenerate()}
          >
            {running ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Sparkles className="h-3.5 w-3.5" />
            )}
            {running ? "生成中..." : "生成图标套件"}
          </Button>
        </>
      }
    >
      <NativeOnlyNotice message="浏览器预览模式支持拖入图片实时预览 macOS / iOS / 圆形 / Favicon 裁切效果；导出 .icns / .ico / 多尺寸 PNG 文件需在桌面端使用。" />

      <input
        ref={fileInputRef}
        type="file"
        accept="image/*"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0];
          if (file) loadBrowserFile(file);
          e.target.value = "";
        }}
      />

      <div className="grid gap-4 lg:grid-cols-[minmax(0,1fr)_380px]">
        {/* Left: Live Shape Preview & Result */}
        <div className="space-y-4">
          <SectionCard
            title="源图与多平台形态预览"
            extra={
              dimensions ? (
                <div className="flex items-center gap-1.5">
                  <Badge tone="neutral">
                    {dimensions.w} × {dimensions.h}
                  </Badge>
                  {isNonSquare && <Badge tone="amber">非正方形</Badge>}
                  {isLowRes && <Badge tone="amber">建议 ≥ 512px</Badge>}
                </div>
              ) : undefined
            }
          >
            <div
              onDragOver={(e) => {
                e.preventDefault();
                setDragOver(true);
              }}
              onDragLeave={() => setDragOver(false)}
              onDrop={(e) => {
                e.preventDefault();
                setDragOver(false);
                if (native) {
                  toast("桌面端请点击「选择源图」使用系统文件选择器导入图片", "info");
                  return;
                }
                const file = e.dataTransfer.files?.[0];
                if (file) loadBrowserFile(file);
              }}
              className={`rounded-xl transition ${dragOver ? "ring-2 ring-[var(--accent)]" : ""}`}
            >
              {!previewUrl ? (
                <EmptyState
                  icon={<AppWindow className="h-10 w-10" />}
                  title="选择或拖入源图标图片"
                  description="推荐使用 1024×1024 透明底 PNG，可实时预览 macOS 圆角、iOS、圆形与浏览器标签页效果"
                  action={
                    <Button variant="primary" onClick={() => void handlePickSource()}>
                      <ImagePlus className="h-4 w-4" />
                      选择源图
                    </Button>
                  }
                />
              ) : (
                <div className="space-y-4">
                  {/* Hidden probe image to read natural dimensions reliably */}
                  <img
                    src={previewUrl}
                    alt=""
                    className="hidden"
                    onLoad={(e) =>
                      setDimensions({
                        w: e.currentTarget.naturalWidth,
                        h: e.currentTarget.naturalHeight,
                      })
                    }
                  />

                  <div className="bg-checkerboard grid grid-cols-2 gap-5 rounded-xl border border-[var(--border-color)] p-6 sm:grid-cols-4">
                    {/* macOS squircle */}
                    <div className="flex flex-col items-center gap-2">
                      <div className="flex h-20 w-20 items-center justify-center rounded-[22.5%] bg-white/10 shadow-[0_8px_20px_rgba(0,0,0,0.22)] ring-1 ring-black/10 overflow-hidden">
                        <img
                          src={previewUrl}
                          alt="macOS icon preview"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        macOS Squircle
                      </span>
                    </div>

                    {/* iOS rounded */}
                    <div className="flex flex-col items-center gap-2">
                      <div className="h-20 w-20 overflow-hidden rounded-[18px] shadow-md ring-1 ring-black/10">
                        <img
                          src={previewUrl}
                          alt="iOS icon preview"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        iOS / iPadOS
                      </span>
                    </div>

                    {/* Circle */}
                    <div className="flex flex-col items-center gap-2">
                      <div className="h-20 w-20 overflow-hidden rounded-full shadow-md ring-1 ring-black/10">
                        <img
                          src={previewUrl}
                          alt="Circle icon preview"
                          className="h-full w-full object-cover"
                        />
                      </div>
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        圆形 / Android
                      </span>
                    </div>

                    {/* Favicon tab mockup */}
                    <div className="flex flex-col items-center justify-center gap-2">
                      <div className="flex h-20 flex-col items-center justify-center gap-2">
                        <div className="flex items-center gap-1.5 rounded-t-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1.5 shadow-xs">
                          <img
                            src={previewUrl}
                            alt="Favicon 16"
                            className="h-4 w-4 rounded-[3px] object-cover"
                          />
                          <span className="text-[10px] text-[var(--text-secondary)]">My App</span>
                        </div>
                        <div className="flex items-center gap-2">
                          <img
                            src={previewUrl}
                            alt="Favicon 32"
                            className="h-8 w-8 rounded-md object-cover shadow-xs"
                          />
                          <img
                            src={previewUrl}
                            alt="Favicon 24"
                            className="h-6 w-6 rounded object-cover shadow-xs"
                          />
                        </div>
                      </div>
                      <span className="text-[11px] font-medium text-[var(--text-secondary)]">
                        Favicon 16 / 32
                      </span>
                    </div>
                  </div>

                  <div className="flex flex-wrap items-center justify-between gap-2 text-[12px] text-[var(--text-secondary)]">
                    <span className="truncate font-mono text-[11px]">
                      {inputPath || sourceName}
                    </span>
                    <Button size="xs" variant="ghost" onClick={() => void handlePickSource()}>
                      更换源图
                    </Button>
                  </div>

                  {(isNonSquare || isLowRes) && (
                    <div className="flex items-center gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 px-3 py-2 text-[11.5px] text-amber-700 dark:text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {isNonSquare && "源图不是正方形，导出时可能会拉伸或裁切。"}
                        {isLowRes && "源图分辨率低于 512px，放大至 512/1024px 可能出现模糊。"}
                      </span>
                    </div>
                  )}
                </div>
              )}
            </div>
          </SectionCard>

          {/* Generated Files Output */}
          {result && (
            <SectionCard
              title={`已生成文件 (${result.generatedFiles.length})`}
              extra={
                <Button
                  size="xs"
                  variant="secondary"
                  onClick={() =>
                    void revealInFileManager(result.outputDir).catch((e) =>
                      toast(`无法打开文件位置: ${String(e)}`, "error"),
                    )
                  }
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  打开输出目录
                </Button>
              }
            >
              <div className="max-h-60 divide-y divide-[var(--border-color)] overflow-y-auto rounded-lg border border-[var(--border-color)]">
                {result.generatedFiles.map((filePath) => (
                  <div
                    key={filePath}
                    className="flex items-center justify-between gap-2 px-3 py-1.5 text-[12px] hover:bg-[var(--bg-subtle)]"
                  >
                    <span className="truncate font-mono text-[11.5px] text-[var(--text-primary)]">
                      {basename(filePath)}
                    </span>
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() =>
                        void revealInFileManager(filePath).catch((e) =>
                          toast(`无法打开文件位置: ${String(e)}`, "error"),
                        )
                      }
                    >
                      定位
                    </Button>
                  </div>
                ))}
              </div>

              {result.manifestJson && (
                <div className="mt-4">
                  <div className="mb-1.5 flex items-center justify-between">
                    <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-secondary)]">
                      <FileCode className="h-3.5 w-3.5" />
                      manifest.json 预览
                    </span>
                    <CopyButton text={result.manifestJson} size="xs" />
                  </div>
                  <pre className="max-h-56 overflow-auto rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[11px] leading-relaxed text-[var(--text-primary)]">
                    {result.manifestJson}
                  </pre>
                </div>
              )}
            </SectionCard>
          )}
        </div>

        {/* Right: Sizes & Packaging Options */}
        <SectionCard title="导出配置" className="h-fit">
          <div className="space-y-4">
            {/* Presets */}
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                快速预设
              </label>
              <div className="grid grid-cols-2 gap-1.5">
                {PRESETS.map((preset) => (
                  <button
                    key={preset.label}
                    type="button"
                    onClick={() => applyPreset(preset)}
                    className="rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1.5 text-[12px] font-medium text-[var(--text-secondary)] transition hover:border-[var(--accent)]/50 hover:text-[var(--text-primary)]"
                  >
                    {preset.label}
                  </button>
                ))}
              </div>
            </div>

            {/* PNG size checklist */}
            <div>
              <div className="mb-1.5 flex items-center justify-between text-[12px]">
                <span className="font-medium text-[var(--text-secondary)]">
                  PNG 尺寸 ({selectedSizes.length}/{ALL_SIZES.length})
                </span>
                <button
                  type="button"
                  onClick={() =>
                    setSelectedSizes(
                      selectedSizes.length === ALL_SIZES.length ? [] : [...ALL_SIZES],
                    )
                  }
                  className="text-[11px] text-[var(--accent)] hover:underline"
                >
                  {selectedSizes.length === ALL_SIZES.length ? "取消全选" : "全选"}
                </button>
              </div>
              <div className="grid grid-cols-3 gap-1.5">
                {ALL_SIZES.map((size) => {
                  const checked = selectedSizes.includes(size);
                  return (
                    <button
                      key={size}
                      type="button"
                      onClick={() => toggleSize(size)}
                      className={`inline-flex items-center justify-center gap-1 rounded-lg border px-2 py-1.5 font-mono text-[11.5px] transition ${
                        checked
                          ? "border-[var(--accent)] bg-[var(--accent-soft)] font-medium text-[var(--accent-text)]"
                          : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      {checked && <Check className="h-3 w-3" />}
                      {size}
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Package outputs */}
            <div className="space-y-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3">
              <p className="text-[11.5px] font-medium text-[var(--text-secondary)]">附加打包产物</p>
              <label className="flex cursor-pointer items-center justify-between text-[12px]">
                <span className="text-[var(--text-primary)]">favicon.ico</span>
                <input
                  type="checkbox"
                  checked={generateIco}
                  onChange={(e) => setGenerateIco(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-[12px]">
                <span className="text-[var(--text-primary)]">AppIcon.icns (macOS)</span>
                <input
                  type="checkbox"
                  checked={generateIcns}
                  onChange={(e) => setGenerateIcns(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-[12px]">
                <span className="text-[var(--text-primary)]">manifest.json (Web/PWA)</span>
                <input
                  type="checkbox"
                  checked={generateManifest}
                  onChange={(e) => setGenerateManifest(e.target.checked)}
                  className="rounded accent-[var(--accent)]"
                />
              </label>
            </div>

            {/* Output dir */}
            <div>
              <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                输出目录
              </label>
              <div className="flex gap-1.5">
                <input
                  type="text"
                  value={outputDir}
                  onChange={(e) => setOutputDir(e.target.value)}
                  disabled={!native}
                  placeholder={native ? "选择输出文件夹..." : "仅桌面端可用"}
                  className="min-w-0 flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-[11px] outline-none focus:border-[var(--accent)] disabled:opacity-50"
                />
                <Button
                  variant="secondary"
                  size="sm"
                  disabled={!native}
                  onClick={() => void handlePickOutputDir()}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                </Button>
              </div>
            </div>
          </div>
        </SectionCard>
      </div>
    </ToolShell>
  );
}
