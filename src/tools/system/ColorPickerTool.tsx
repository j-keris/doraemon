import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardPaste,
  ImagePlus,
  Palette,
  Pipette,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  PermissionNotice,
  SectionCard,
  ToolShell,
} from "@/components/ui";
import { api, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { ColorHistoryItem } from "@/types/tools";

const LOCAL_HISTORY_KEY = "doraemon.color_history.v1";
const LOUPE_GRID = 11;
const LOUPE_CELL = 11;
const LOUPE_SIZE = LOUPE_GRID * LOUPE_CELL;

interface EyeDropperCtor {
  new (): { open: () => Promise<{ sRGBHex: string }> };
}

function normalizeHex(raw: string): string {
  const s = raw.trim().replace(/^#/, "");
  if (/^[0-9a-fA-F]{3}$/.test(s)) {
    return (
      "#" +
      s
        .split("")
        .map((c) => c + c)
        .join("")
        .toUpperCase()
    );
  }
  if (/^[0-9a-fA-F]{6}$/.test(s)) return `#${s.toUpperCase()}`;
  return "#0071E3";
}

function hexToRgb(hex: string): { r: number; g: number; b: number } {
  const clean = normalizeHex(hex).slice(1);
  return {
    r: parseInt(clean.slice(0, 2), 16),
    g: parseInt(clean.slice(2, 4), 16),
    b: parseInt(clean.slice(4, 6), 16),
  };
}

function rgbToHex(r: number, g: number, b: number): string {
  return (
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

function rgbToHsl(r: number, g: number, b: number): string {
  const rn = r / 255;
  const gn = g / 255;
  const bn = b / 255;
  const max = Math.max(rn, gn, bn);
  const min = Math.min(rn, gn, bn);
  const l = (max + min) / 2;
  let h = 0;
  let s = 0;
  if (max !== min) {
    const d = max - min;
    s = l > 0.5 ? d / (2 - max - min) : d / (max + min);
    if (max === rn) h = ((gn - bn) / d + (gn < bn ? 6 : 0)) / 6;
    else if (max === gn) h = ((bn - rn) / d + 2) / 6;
    else h = ((rn - gn) / d + 4) / 6;
  }
  return `hsl(${Math.round(h * 360)}, ${Math.round(s * 100)}%, ${Math.round(l * 100)}%)`;
}

function srgbToLinear(c: number): number {
  const v = c / 255;
  return v <= 0.04045 ? v / 12.92 : Math.pow((v + 0.055) / 1.055, 2.4);
}

function rgbToOklch(r: number, g: number, b: number): string {
  const lr = srgbToLinear(r);
  const lg = srgbToLinear(g);
  const lb = srgbToLinear(b);
  const l = Math.cbrt(0.4122214708 * lr + 0.5363325363 * lg + 0.0514459929 * lb);
  const m = Math.cbrt(0.2119034982 * lr + 0.6806995451 * lg + 0.1073969566 * lb);
  const s = Math.cbrt(0.0883024619 * lr + 0.2817188376 * lg + 0.6299787005 * lb);
  const L = 0.2104542553 * l + 0.7936177850 * m - 0.0040720468 * s;
  const A = 1.9779984951 * l - 2.4285922050 * m + 0.4505937099 * s;
  const B = 0.0259040371 * l + 0.7827717662 * m - 0.8086757660 * s;
  const C = Math.sqrt(A * A + B * B);
  let H = (Math.atan2(B, A) * 180) / Math.PI;
  if (H < 0) H += 360;
  const lPct = (Math.max(0, Math.min(1, L)) * 100).toFixed(1);
  const cVal = C < 0.0001 ? "0" : C.toFixed(4);
  const hVal = C < 0.0001 ? "0" : H.toFixed(1);
  return `oklch(${lPct}% ${cVal} ${hVal})`;
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function makeSpectrumSampleDataUrl(): string {
  const c = document.createElement("canvas");
  c.width = 720;
  c.height = 360;
  const ctx = c.getContext("2d")!;
  const hueGrad = ctx.createLinearGradient(0, 0, 720, 0);
  hueGrad.addColorStop(0, "#ef4444");
  hueGrad.addColorStop(0.17, "#f59e0b");
  hueGrad.addColorStop(0.33, "#eab308");
  hueGrad.addColorStop(0.5, "#10b981");
  hueGrad.addColorStop(0.67, "#0ea5e9");
  hueGrad.addColorStop(0.83, "#6366f1");
  hueGrad.addColorStop(1, "#ec4899");
  ctx.fillStyle = hueGrad;
  ctx.fillRect(0, 0, 720, 220);

  const shadeGrad = ctx.createLinearGradient(0, 0, 0, 220);
  shadeGrad.addColorStop(0, "rgba(255,255,255,0.45)");
  shadeGrad.addColorStop(0.5, "rgba(255,255,255,0)");
  shadeGrad.addColorStop(1, "rgba(0,0,0,0.5)");
  ctx.fillStyle = shadeGrad;
  ctx.fillRect(0, 0, 720, 220);

  // macOS-style system swatches strip
  const apple = [
    "#FF3B30",
    "#FF9500",
    "#FFCC00",
    "#34C759",
    "#00C7BE",
    "#30B0C7",
    "#007AFF",
    "#5856D6",
    "#AF52DE",
    "#FF2D55",
    "#1C1C1E",
    "#F2F2F7",
  ];
  const sw = 720 / apple.length;
  apple.forEach((hex, idx) => {
    ctx.fillStyle = hex;
    ctx.fillRect(idx * sw, 220, sw + 1, 140);
  });
  const url = c.toDataURL("image/png");
  c.width = 0;
  c.height = 0;
  return url;
}

function loadLocalHistory(): ColorHistoryItem[] {
  try {
    const raw = localStorage.getItem(LOCAL_HISTORY_KEY);
    if (raw) return JSON.parse(raw) as ColorHistoryItem[];
  } catch {
    // ignore
  }
  const now = Date.now();
  return [
    { id: "c1", hex: "#0071E3", label: "System Blue", createdAt: now - 60_000 },
    { id: "c2", hex: "#34C759", label: "System Green", createdAt: now - 120_000 },
    { id: "c3", hex: "#FF3B30", label: "System Red", createdAt: now - 180_000 },
    { id: "c4", hex: "#AF52DE", label: "System Purple", createdAt: now - 240_000 },
    { id: "c5", hex: "#FF9500", label: "System Orange", createdAt: now - 300_000 },
  ];
}

export default function ColorPickerTool() {
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const pendingAction = useAppStore((s) => s.pendingAction);
  const consumeAction = useAppStore((s) => s.consumeAction);
  const toast = useAppStore((s) => s.toast);

  const [selectedHex, setSelectedHex] = useState("#0071E3");
  const [history, setHistory] = useState<ColorHistoryItem[]>([]);
  const [imageUrl, setImageUrl] = useState<string>(() => makeSpectrumSampleDataUrl());
  const [hoverInfo, setHoverInfo] = useState<{
    x: number;
    y: number;
    hex: string;
    boxW: number;
    boxH: number;
  } | null>(null);

  const stageRef = useRef<HTMLDivElement>(null);
  const imgCanvasRef = useRef<HTMLCanvasElement>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement>(null);
  const imgDataRef = useRef<ImageData | null>(null);
  const canvasRectRef = useRef<DOMRect | null>(null);
  const moveRafRef = useRef<number | null>(null);
  const pendingPointerRef = useRef<{ clientX: number; clientY: number } | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    const invalidateRect = () => {
      canvasRectRef.current = null;
    };
    window.addEventListener("resize", invalidateRect, { passive: true });
    window.addEventListener("scroll", invalidateRect, { capture: true, passive: true });
    return () => {
      window.removeEventListener("resize", invalidateRect);
      window.removeEventListener("scroll", invalidateRect, true);
      if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
      const mainCanvas = imgCanvasRef.current;
      if (mainCanvas) {
        mainCanvas.width = 0;
        mainCanvas.height = 0;
      }
      const loupeCanvas = loupeCanvasRef.current;
      if (loupeCanvas) {
        loupeCanvas.width = 0;
        loupeCanvas.height = 0;
      }
      imgDataRef.current = null;
      canvasRectRef.current = null;
    };
  }, []);

  const hasEyeDropper =
    typeof window !== "undefined" && "EyeDropper" in window;

  const loadHistory = useCallback(async () => {
    if (isTauri()) {
      try {
        setHistory(await api.listColorHistory());
      } catch {
        // ignore
      }
    } else {
      setHistory(loadLocalHistory());
    }
  }, []);

  useEffect(() => {
    void loadHistory();
  }, [loadHistory]);

  const recordColor = useCallback(
    async (rawHex: string, copy = true) => {
      const hex = normalizeHex(rawHex);
      setSelectedHex(hex);
      if (copy) {
        await copyText(hex).catch(() => {});
        toast(`已取色并复制 ${hex}`, "success");
      }
      if (isTauri()) {
        try {
          const item = await api.addColorHistory(hex);
          setHistory((prev) => [item, ...prev.filter((c) => c.hex.toUpperCase() !== hex)]);
        } catch {
          // ignore
        }
      } else {
        setHistory((prev) => {
          const next: ColorHistoryItem[] = [
            { id: `c-${Date.now()}`, hex, createdAt: Date.now() },
            ...prev.filter((c) => c.hex.toUpperCase() !== hex),
          ].slice(0, 60);
          localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(next));
          return next;
        });
      }
    },
    [toast],
  );

  const handleLaunchScreenPicker = useCallback(async () => {
    if (!isTauri()) {
      toast("全屏放大镜取色需在桌面端使用，可直接使用下方色板或浏览器吸管", "info");
      return;
    }
    try {
      await api.openCaptureWindow("color");
    } catch (e) {
      toast(`启动屏幕取色失败: ${String(e)}`, "error");
    }
  }, [toast]);

  const handleEyeDropper = async () => {
    if (!hasEyeDropper) return;
    try {
      const Ctor = (window as unknown as { EyeDropper: EyeDropperCtor }).EyeDropper;
      const result = await new Ctor().open();
      if (result?.sRGBHex) {
        await recordColor(result.sRGBHex, true);
      }
    } catch {
      // user cancelled EyeDropper
    }
  };

  // Consume handoffs & actions
  useEffect(() => {
    const incoming = consumeHandoff("color-picker");
    if (!incoming) return;
    if (incoming.colorHex) {
      setSelectedHex(normalizeHex(incoming.colorHex));
      void loadHistory();
    }
    if (incoming.imageDataUrl) {
      setImageUrl(incoming.imageDataUrl);
    }
  }, [handoff, consumeHandoff, loadHistory]);

  useEffect(() => {
    if (consumeAction("color-picker")) {
      void handleLaunchScreenPicker();
    }
  }, [pendingAction, consumeAction, handleLaunchScreenPicker]);

  // Paste image listener
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void fileToDataUrl(file).then((url) => {
              setImageUrl(url);
              toast("已加载粘贴图片，移动鼠标即可放大镜取色", "success");
            });
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [toast]);

  // Draw active image to picking canvas with race guard
  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const canvas = imgCanvasRef.current;
      if (!canvas) return;
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      imgDataRef.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
      canvasRectRef.current = null;
    };
    img.src = imageUrl;
    return () => {
      cancelled = true;
    };
  }, [imageUrl]);

  const drawLoupeAt = useCallback((canvas: HTMLCanvasElement, px: number, py: number) => {
    const loupe = loupeCanvasRef.current;
    if (!loupe) return;
    if (loupe.width !== LOUPE_SIZE) loupe.width = LOUPE_SIZE;
    if (loupe.height !== LOUPE_SIZE) loupe.height = LOUPE_SIZE;
    const lctx = loupe.getContext("2d");
    if (!lctx) return;
    const half = Math.floor(LOUPE_GRID / 2);
    lctx.fillStyle = "#111111";
    lctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
    lctx.imageSmoothingEnabled = false;
    lctx.drawImage(
      canvas,
      px - half,
      py - half,
      LOUPE_GRID,
      LOUPE_GRID,
      0,
      0,
      LOUPE_SIZE,
      LOUPE_SIZE,
    );
    lctx.strokeStyle = "rgba(255,255,255,0.2)";
    lctx.lineWidth = 1;
    for (let i = 1; i < LOUPE_GRID; i += 1) {
      const p = i * LOUPE_CELL + 0.5;
      lctx.beginPath();
      lctx.moveTo(p, 0);
      lctx.lineTo(p, LOUPE_SIZE);
      lctx.moveTo(0, p);
      lctx.lineTo(LOUPE_SIZE, p);
      lctx.stroke();
    }
    const cp = half * LOUPE_CELL;
    lctx.strokeStyle = "#000";
    lctx.lineWidth = 2;
    lctx.strokeRect(cp, cp, LOUPE_CELL, LOUPE_CELL);
    lctx.strokeStyle = "#fff";
    lctx.lineWidth = 1;
    lctx.strokeRect(cp, cp, LOUPE_CELL, LOUPE_CELL);
  }, []);

  const handleCanvasEnter = (e: React.MouseEvent<HTMLCanvasElement>) => {
    canvasRectRef.current = e.currentTarget.getBoundingClientRect();
  };

  const handleCanvasLeave = () => {
    canvasRectRef.current = null;
    pendingPointerRef.current = null;
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    setHoverInfo(null);
  };

  const handleCanvasMove = (e: React.MouseEvent<HTMLCanvasElement>) => {
    if (!imgCanvasRef.current || !imgDataRef.current) return;
    pendingPointerRef.current = { clientX: e.clientX, clientY: e.clientY };
    if (moveRafRef.current !== null) return;
    moveRafRef.current = requestAnimationFrame(() => {
      moveRafRef.current = null;
      const pt = pendingPointerRef.current;
      const canvas = imgCanvasRef.current;
      const data = imgDataRef.current;
      if (!pt || !canvas || !data) return;
      const rect = canvasRectRef.current ?? canvas.getBoundingClientRect();
      canvasRectRef.current = rect;
      if (rect.width === 0 || rect.height === 0) return;
      const relX = pt.clientX - rect.left;
      const relY = pt.clientY - rect.top;
      const px = Math.max(0, Math.min(canvas.width - 1, Math.floor((relX / rect.width) * canvas.width)));
      const py = Math.max(0, Math.min(canvas.height - 1, Math.floor((relY / rect.height) * canvas.height)));
      const idx = (py * data.width + px) * 4;
      const hex = rgbToHex(data.data[idx], data.data[idx + 1], data.data[idx + 2]);
      setHoverInfo({ x: relX, y: relY, hex, boxW: rect.width, boxH: rect.height });
      drawLoupeAt(canvas, px, py);
    });
  };

  const handlePasteBtn = async () => {
    if (isTauri()) {
      const img = await api.getCurrentClipboardImage().catch(() => null);
      if (img) {
        setImageUrl(img);
        toast("已加载剪贴板图片", "success");
      } else {
        toast("剪贴板中暂无图片", "info");
      }
      return;
    }
    toast("请按 ⌘V / Ctrl+V 直接粘贴图片，或点击「打开图片」", "info");
  };

  const handleDeleteHistory = async (id: string) => {
    if (isTauri()) {
      await api.deleteColorHistory(id).catch(() => {});
    }
    setHistory((prev) => {
      const next = prev.filter((c) => c.id !== id);
      if (!isTauri()) localStorage.setItem(LOCAL_HISTORY_KEY, JSON.stringify(next));
      return next;
    });
  };

  const handleClearHistory = async () => {
    if (isTauri()) {
      await api.clearColorHistory().catch(() => {});
    } else {
      localStorage.setItem(LOCAL_HISTORY_KEY, "[]");
    }
    setHistory([]);
    toast("已清空历史色板", "info");
  };

  const formats = useMemo(() => {
    const { r, g, b } = hexToRgb(selectedHex);
    const hex = normalizeHex(selectedHex);
    return [
      { label: "HEX", value: hex },
      { label: "RGB", value: `rgb(${r}, ${g}, ${b})` },
      { label: "HSL", value: rgbToHsl(r, g, b) },
      { label: "OKLCH", value: rgbToOklch(r, g, b) },
      { label: "CSS", value: `--color: ${hex};` },
      {
        label: "Swift",
        value: `Color(red: ${(r / 255).toFixed(3)}, green: ${(g / 255).toFixed(3)}, blue: ${(b / 255).toFixed(3)})`,
      },
    ];
  }, [selectedHex]);

  return (
    <ToolShell
      title="屏幕取色器"
      description="像素级放大镜吸管取色，一键复制 HEX / RGB / HSL / OKLCH / CSS / Swift 并保存历史色板"
      fullHeight
      actions={
        <>
          <Button variant="primary" size="sm" onClick={() => void handleLaunchScreenPicker()}>
            <Pipette className="h-3.5 w-3.5" />
            屏幕放大镜取色
          </Button>
          {hasEyeDropper && (
            <Button variant="secondary" size="sm" onClick={() => void handleEyeDropper()}>
              <Sparkles className="h-3.5 w-3.5" />
              浏览器吸管
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => void handlePasteBtn()}>
            <ClipboardPaste className="h-3.5 w-3.5" />
            粘贴图片
          </Button>
          <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            打开图片
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void fileToDataUrl(f).then(setImageUrl);
            }}
            className="hidden"
          />
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3">
        <PermissionNotice
          kind="screen_recording"
          message="未授予 macOS「屏幕录制」权限，全屏放大镜吸管可能无法读取其他应用像素。"
          className="shrink-0"
        />
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[340px_minmax(0,1fr)]">
          {/* Left: Full-height scrollable selected color readout + formats */}
          <SectionCard
            title="当前选中颜色"
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex-1 min-h-0 overflow-y-auto"
            extra={
              <Button
                size="xs"
                variant="secondary"
                onClick={() => sendHandoff({ target: "color-studio", colorHex: selectedHex })}
              >
                <Palette className="h-3 w-3" />
                发送到颜色工具
              </Button>
            }
          >
            <div className="mb-4 flex items-center gap-3.5">
              <label
                title="点击微调颜色"
                className="relative h-16 w-16 shrink-0 cursor-pointer overflow-hidden rounded-xl border border-[var(--border-color)] shadow-xs"
                style={{ backgroundColor: selectedHex }}
              >
                <input
                  type="color"
                  value={normalizeHex(selectedHex)}
                  onChange={(e) => setSelectedHex(e.target.value.toUpperCase())}
                  onBlur={(e) => void recordColor(e.target.value, false)}
                  className="absolute inset-0 cursor-pointer opacity-0"
                />
              </label>
              <div className="min-w-0 flex-1">
                <div className="font-mono text-[22px] font-bold tracking-tight text-[var(--text-primary)] tabular-nums">
                  {normalizeHex(selectedHex)}
                </div>
                <p className="mt-0.5 text-[11.5px] leading-snug text-[var(--text-muted)]">
                  点击色块微调，或在右侧图片上移动单击像素取色
                </p>
              </div>
            </div>

            <div className="space-y-2">
              {formats.map((fmt) => (
                <div
                  key={fmt.label}
                  className="flex items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                >
                  <div className="flex min-w-0 flex-1 items-center gap-2">
                    <span className="w-11 shrink-0 font-mono text-[10.5px] font-semibold text-[var(--text-muted)]">
                      {fmt.label}
                    </span>
                    <code
                      title={fmt.value}
                      className="truncate font-mono text-[11.5px] text-[var(--text-primary)] select-all tabular-nums"
                    >
                      {fmt.value}
                    </code>
                  </div>
                  <CopyButton text={fmt.value} size="xs" />
                </div>
              ))}
            </div>
          </SectionCard>

          {/* Right: History swatch strip + full-height Image Magnifier Loupe Canvas */}
          <div className="flex h-full min-h-0 flex-col gap-3.5">
            <SectionCard
              title={`历史色板 (${history.length})`}
              className="shrink-0"
              bodyClassName="max-h-[138px] overflow-y-auto p-3"
              noPadding
              extra={
                history.length > 0 && (
                  <Button size="xs" variant="ghost" onClick={() => void handleClearHistory()}>
                    <Trash2 className="h-3 w-3" />
                    清空
                  </Button>
                )
              }
            >
              {history.length === 0 ? (
                <EmptyState
                  compact
                  title="暂无取色历史"
                  description="点击取色后会自动保存在这里"
                  className="py-4"
                />
              ) : (
                <div className="grid grid-cols-5 gap-2 sm:grid-cols-6 xl:grid-cols-8">
                  {history.map((item) => {
                    const active = item.hex.toUpperCase() === normalizeHex(selectedHex);
                    return (
                      <div key={item.id} className="group relative">
                        <button
                          type="button"
                          onClick={() => {
                            setSelectedHex(normalizeHex(item.hex));
                            void copyText(normalizeHex(item.hex));
                            toast(`已复制 ${normalizeHex(item.hex)}`, "success");
                          }}
                          title={`${item.hex} · 点击复制`}
                          className={`flex w-full cursor-pointer flex-col items-center gap-1 rounded-lg border p-1 transition-colors ${
                            active
                              ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                              : "border-[var(--border-color)] bg-[var(--bg-subtle)]/55 hover:border-[var(--border-strong)] hover:bg-[var(--bg-subtle)]"
                          }`}
                        >
                          <span
                            className="h-6 w-full rounded-[5px] border border-[var(--border-color)]"
                            style={{ backgroundColor: item.hex }}
                          />
                          <span className="font-mono text-[9.5px] text-[var(--text-secondary)] tabular-nums">
                            {item.hex.toUpperCase()}
                          </span>
                        </button>
                        <button
                          type="button"
                          onClick={() => void handleDeleteHistory(item.id)}
                          aria-label="删除颜色"
                          className="absolute -top-1 -right-1 hidden h-4 w-4 cursor-pointer items-center justify-center rounded-full bg-[var(--text-primary)] text-[var(--bg-surface)] shadow group-hover:inline-flex"
                        >
                          <X className="h-2.5 w-2.5" />
                        </button>
                      </div>
                    );
                  })}
                </div>
              )}
            </SectionCard>

            <SectionCard
              title="图片放大镜取色画布"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="flex min-h-0 flex-1 flex-col gap-2"
              extra={
                <div className="flex items-center gap-1.5">
                  <Badge tone="neutral">拖放 / ⌘V 粘贴图片</Badge>
                  {isTauri() && (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() =>
                        void api
                          .captureScreen("fullscreen")
                          .then((snap) => {
                            if (snap?.dataUrl) setImageUrl(snap.dataUrl);
                          })
                          .catch((e) => toast(`截屏失败: ${String(e)}`, "error"))
                      }
                    >
                      截取当前屏幕
                    </Button>
                  )}
                </div>
              }
            >
              <div
                ref={stageRef}
                onDragOver={(e) => e.preventDefault()}
                onDrop={(e) => {
                  e.preventDefault();
                  const file = e.dataTransfer.files?.[0];
                  if (file && file.type.startsWith("image/")) {
                    void fileToDataUrl(file).then(setImageUrl);
                  }
                }}
                className="bg-checkerboard relative flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-color)] p-3"
              >
                <div className="relative inline-flex max-h-full max-w-full min-h-0 items-center justify-center">
                  <canvas
                    ref={imgCanvasRef}
                    onMouseEnter={handleCanvasEnter}
                    onMouseMove={handleCanvasMove}
                    onMouseLeave={handleCanvasLeave}
                    onClick={() => {
                      if (hoverInfo) void recordColor(hoverInfo.hex, true);
                    }}
                    className="block max-h-full max-w-full cursor-crosshair rounded-lg shadow-sm"
                  />
                  {hoverInfo &&
                    (() => {
                      const tx =
                        hoverInfo.x + LOUPE_SIZE + 32 > hoverInfo.boxW
                          ? Math.max(4, hoverInfo.x - LOUPE_SIZE - 26)
                          : hoverInfo.x + 18;
                      const ty =
                        hoverInfo.y + LOUPE_SIZE + 56 > hoverInfo.boxH
                          ? Math.max(4, hoverInfo.y - LOUPE_SIZE - 52)
                          : hoverInfo.y + 18;
                      return (
                        <div
                          style={{
                            transform: `translate3d(${tx}px, ${ty}px, 0)`,
                            willChange: "transform",
                          }}
                          className="pointer-events-none absolute top-0 left-0 z-20 flex flex-col items-center rounded-xl border border-white/15 bg-[#181818]/95 p-1.5 shadow-2xl"
                        >
                          <canvas
                            ref={loupeCanvasRef}
                            width={LOUPE_SIZE}
                            height={LOUPE_SIZE}
                            className="block rounded-md"
                          />
                          <div className="mt-1.5 flex items-center gap-1.5 font-mono text-[11px] font-semibold text-white tabular-nums">
                            <span
                              className="h-3 w-3 rounded-[4px] border border-white/30"
                              style={{ backgroundColor: hoverInfo.hex }}
                            />
                            <span>{hoverInfo.hex}</span>
                          </div>
                        </div>
                      );
                    })()}
                </div>
              </div>
              <p className="m-0 shrink-0 text-[11.5px] text-[var(--text-muted)]">
                在画布上移动鼠标即可使用 11×11 像素放大镜定位，单击即复制 HEX 并存入历史色板。
              </p>
            </SectionCard>
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
