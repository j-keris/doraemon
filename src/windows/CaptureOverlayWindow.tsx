import React, {
  forwardRef,
  memo,
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type ReactNode,
} from "react";
import {
  ArrowUpRight,
  Check,
  Circle,
  Download,
  Droplet,
  Grid2x2,
  Highlighter,
  ListOrdered,
  Minus,
  Pencil,
  Pin,
  QrCode,
  Redo2,
  ScanText,
  Square,
  Type,
  Undo2,
  X,
} from "lucide-react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api, copyImageDataUrl, copyText, isTauri, pickSavePath } from "@/lib/tauri";
import { registerTauriListeners } from "@/lib/useTauriEvents";
import { useWindowReveal } from "@/lib/useWindowReveal";
import type { CaptureRect, CaptureSnapshot, DetectedWindow, ToolId } from "@/types/tools";
import {
  DEVOO_ANNOTATION_COLORS,
  SCREENSHOT_OVERLAY,
  TEXT_LINE_HEIGHT,
  TEXT_SIZES,
  WHEEL_GESTURE_GAP_MS,
  annotationAt,
  annotationBounds,
  canvasToPngDataUrlAsync,
  clearCanvasSurface,
  constrainShape,
  drawAnnotation,
  drawAnnotations,
  isMeaningfulAnnotation,
  isPreciseWheel,
  moveAnnotation,
  nextAnnotationId,
  nextStepNumber,
  normalizeSelectionToPixelGrid,
  nudgeSelectionRect,
  rectFromDrag,
  regionHandleAt,
  releaseAnnotationScratchCanvases,
  renderCommittedLayer,
  textBounds,
  textFont,
  type Annotation,
  type DrawableTool,
  type Point,
  type Rect,
  type ResizeHandle,
} from "@/lib/annotationEngine";

const HANDLES: readonly ResizeHandle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const HANDLE_CURSORS: Record<ResizeHandle, string> = {
  nw: "nwse-resize",
  n: "ns-resize",
  ne: "nesw-resize",
  e: "ew-resize",
  se: "nwse-resize",
  s: "ns-resize",
  sw: "nesw-resize",
  w: "ew-resize",
};

/** Devoo Magnifier sampling grid (odd so pointer sits centered) and magnification factor. */
const MAG_SAMPLE = 15;
const MAG_ZOOM = 8;
const MAG_VIEW = MAG_SAMPLE * MAG_ZOOM; // 120px
const MAG_OFFSET = 20;

const MIN_SELECTION = 4;
const DRAG_THRESHOLD = 3;
const HANDLE_TOLERANCE = 6;
const TOOLBAR_GAP = 8;
const ELEMENT_CACHE_LIMIT = 400;
const AX_DEBOUNCE_MS = 75;
const WHEEL_STEP = 60;
const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);
const LAST_REGION_KEY_PREFIX = "doraemon.capture.lastRegion.";

interface PixelColor {
  r: number;
  g: number;
  b: number;
}

interface ToolStyle {
  color: string;
  size: number;
}

interface EditingText {
  id: string | null; // null = new text annotation; string = editing existing annotation
  at: Point;
  color: string;
  size: number;
  text: string;
}

const DEFAULT_TOOL_STYLES = (): Record<DrawableTool, ToolStyle> => ({
  rect: { color: "#FF3B30", size: 1 },
  ellipse: { color: "#FF3B30", size: 1 },
  line: { color: "#FF3B30", size: 1 },
  arrow: { color: "#FF3B30", size: 1 },
  pen: { color: "#FF3B30", size: 1 },
  highlighter: { color: "#FFCC00", size: 1 },
  text: { color: "#FF3B30", size: 1 },
  mosaic: { color: "#FF3B30", size: 1 },
  blur: { color: "#FF3B30", size: 1 },
  step: { color: "#FF3B30", size: 1 },
});

const OVERLAY_TOOLS: ReadonlyArray<{
  id: DrawableTool;
  label: string;
  key: string;
  icon: React.ComponentType<{ className?: string; strokeWidth?: number }>;
}> = [
  { id: "rect", label: "矩形", key: "R", icon: Square },
  { id: "ellipse", label: "椭圆", key: "E", icon: Circle },
  { id: "line", label: "直线", key: "L", icon: Minus },
  { id: "arrow", label: "箭头", key: "A", icon: ArrowUpRight },
  { id: "pen", label: "画笔", key: "P", icon: Pencil },
  { id: "highlighter", label: "荧光笔", key: "M", icon: Highlighter },
  { id: "text", label: "文字", key: "T", icon: Type },
  { id: "mosaic", label: "马赛克", key: "X", icon: Grid2x2 },
  { id: "blur", label: "模糊", key: "B", icon: Droplet },
  { id: "step", label: "序号", key: "N", icon: ListOrdered },
];

const SIZE_LABELS: Record<"text" | "strength" | "stroke", readonly [string, string, string]> = {
  text: ["小字号", "中字号", "大字号"],
  strength: ["弱强度", "中强度", "强强度"],
  stroke: ["细线条", "中线条", "粗线条"],
};

function rgbToHex({ r, g, b }: PixelColor): string {
  return (
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0"))
      .join("")
      .toUpperCase()
  );
}

function rgbToHsl({ r, g, b }: PixelColor): string {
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

let pixelSampleCanvas: HTMLCanvasElement | null = null;
let pixelSampleCtx: CanvasRenderingContext2D | null = null;

/**
 * Reads a single pixel from the GPU-backed frame canvas without allocating or reading back
 * a full-screen ImageData buffer (4 bytes vs ~60 MB on 5K Retina displays).
 */
function sampleFramePixel(
  frame: HTMLCanvasElement | null,
  viewport: { w: number; h: number },
  pt: Point,
): { color: PixelColor; px: number; py: number } | null {
  if (!frame || frame.width <= 0 || frame.height <= 0 || viewport.w <= 0 || viewport.h <= 0) {
    return null;
  }
  const px = Math.min(frame.width - 1, Math.max(0, Math.floor((pt.x * frame.width) / viewport.w)));
  const py = Math.min(frame.height - 1, Math.max(0, Math.floor((pt.y * frame.height) / viewport.h)));
  try {
    if (!pixelSampleCanvas) {
      pixelSampleCanvas = document.createElement("canvas");
      pixelSampleCanvas.width = 1;
      pixelSampleCanvas.height = 1;
      pixelSampleCtx = pixelSampleCanvas.getContext("2d", { willReadFrequently: true });
    }
    if (!pixelSampleCtx) return null;
    pixelSampleCtx.clearRect(0, 0, 1, 1);
    pixelSampleCtx.drawImage(frame, px, py, 1, 1, 0, 0, 1, 1);
    const d = pixelSampleCtx.getImageData(0, 0, 1, 1).data;
    return {
      color: { r: d[0], g: d[1], b: d[2] },
      px,
      py,
    };
  } catch {
    return null;
  }
}

function sameRectApprox(a: Rect, b: Rect, tol = 2): boolean {
  return (
    Math.abs(a.x - b.x) <= tol &&
    Math.abs(a.y - b.y) <= tol &&
    Math.abs(a.w - b.w) <= tol &&
    Math.abs(a.h - b.h) <= tol
  );
}

function clampRectToViewport(r: Rect, vw: number, vh: number): Rect | null {
  const x0 = Math.max(0, Math.min(vw, r.x));
  const y0 = Math.max(0, Math.min(vh, r.y));
  const x1 = Math.max(0, Math.min(vw, r.x + r.w));
  const y1 = Math.max(0, Math.min(vh, r.y + r.h));
  const w = x1 - x0;
  const h = y1 - y0;
  if (w < MIN_SELECTION || h < MIN_SELECTION) return null;
  return { x: x0, y: y0, w, h };
}

function rectContains(r: Rect, pt: Point): boolean {
  return pt.x >= r.x && pt.x <= r.x + r.w && pt.y >= r.y && pt.y <= r.y + r.h;
}

function mergeSnapCandidates(
  pt: Point,
  axRects: readonly CaptureRect[],
  win: DetectedWindow | null,
  vw: number,
  vh: number,
): Rect[] {
  const raw: Rect[] = [];
  for (const r of axRects) {
    const clamped = clampRectToViewport({ x: r.x, y: r.y, w: r.width, h: r.height }, vw, vh);
    if (clamped && rectContains(clamped, pt)) raw.push(clamped);
  }
  if (win) {
    const winRect = clampRectToViewport(
      { x: win.x, y: win.y, w: win.width, h: win.height },
      vw,
      vh,
    );
    if (winRect && rectContains(winRect, pt)) raw.push(winRect);
  }
  raw.sort((a, b) => a.w * a.h - b.w * b.h);
  // Append full display as outermost wheel-scroll level (matches devoo snapCandidates)
  if (vw >= MIN_SELECTION && vh >= MIN_SELECTION) {
    raw.push({ x: 0, y: 0, w: vw, h: vh });
  }

  const deduped: Rect[] = [];
  for (const item of raw) {
    if (!deduped.some((existing) => sameRectApprox(existing, item, 2))) {
      deduped.push(item);
    }
  }
  return deduped;
}

function findTopWindowAt(windows: readonly DetectedWindow[], pt: Point): DetectedWindow | null {
  for (const win of windows) {
    if (
      pt.x >= win.x &&
      pt.x <= win.x + win.width &&
      pt.y >= win.y &&
      pt.y <= win.y + win.height
    ) {
      return win;
    }
  }
  return null;
}

function handlePos(rect: Rect, h: ResizeHandle): Point {
  return {
    x: h.includes("w") ? rect.x : h.includes("e") ? rect.x + rect.w : rect.x + rect.w / 2,
    y: h.includes("n") ? rect.y : h.includes("s") ? rect.y + rect.h : rect.y + rect.h / 2,
  };
}

function resizeRectByHandle(
  start: Rect,
  handle: ResizeHandle,
  pt: Point,
  bounds: { w: number; h: number },
  square = false,
): Rect {
  const cx = Math.max(0, Math.min(bounds.w, pt.x));
  const cy = Math.max(0, Math.min(bounds.h, pt.y));
  if (square && handle.length === 2) {
    const anchor = {
      x: handle.includes("w") ? start.x + start.w : start.x,
      y: handle.includes("n") ? start.y + start.h : start.y,
    };
    return rectFromDrag(anchor, { x: cx, y: cy }, bounds, true);
  }
  let left = start.x;
  let right = start.x + start.w;
  let top = start.y;
  let bottom = start.y + start.h;
  if (handle.includes("w")) left = cx;
  if (handle.includes("e")) right = cx;
  if (handle.includes("n")) top = cy;
  if (handle.includes("s")) bottom = cy;
  return {
    x: Math.min(left, right),
    y: Math.min(top, bottom),
    w: Math.max(MIN_SELECTION, Math.abs(right - left)),
    h: Math.max(MIN_SELECTION, Math.abs(bottom - top)),
  };
}

function loadLastRegion(label: string, vw: number, vh: number): Rect | null {
  try {
    const raw = localStorage.getItem(`${LAST_REGION_KEY_PREFIX}${label}`);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as Partial<Rect>;
    if (
      typeof parsed.x !== "number" ||
      typeof parsed.y !== "number" ||
      typeof parsed.w !== "number" ||
      typeof parsed.h !== "number"
    ) {
      return null;
    }
    return clampRectToViewport(parsed as Rect, vw, vh);
  } catch {
    return null;
  }
}

function saveLastRegion(label: string, rect: Rect): void {
  try {
    localStorage.setItem(`${LAST_REGION_KEY_PREFIX}${label}`, JSON.stringify(rect));
  } catch {
    // ignore storage errors
  }
}

function makeBrowserDemoSnapshot(displayLabel: string): CaptureSnapshot {
  const w = Math.max(960, window.innerWidth);
  const h = Math.max(600, window.innerHeight);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;

  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#1c2541");
  grad.addColorStop(0.5, "#1b4965");
  grad.addColorStop(1, "#3a506b");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);

  const win1: DetectedWindow = {
    id: 101,
    pid: 1001,
    owner: "Safari",
    title: "Doraemon Preview",
    x: Math.round(w * 0.08),
    y: Math.round(h * 0.14),
    width: Math.round(w * 0.56),
    height: Math.round(h * 0.66),
  };
  const win2: DetectedWindow = {
    id: 102,
    pid: 1002,
    owner: "Terminal",
    title: "zsh — doraemon",
    x: Math.round(w * 0.54),
    y: Math.round(h * 0.24),
    width: Math.round(w * 0.36),
    height: Math.round(h * 0.52),
  };
  const win3: DetectedWindow = {
    id: 103,
    pid: 1003,
    owner: "Palette",
    title: "Studio Swatches",
    x: Math.round(w * 0.14),
    y: Math.round(h * 0.54),
    width: Math.round(w * 0.38),
    height: Math.round(h * 0.2),
  };

  ctx.fillStyle = "#f2f2ed";
  ctx.fillRect(win1.x, win1.y, win1.width, win1.height);
  ctx.fillStyle = "#eaeae4";
  ctx.fillRect(win1.x, win1.y, win1.width, 40);
  ctx.fillStyle = "#1f1f1e";
  ctx.font = "600 18px -apple-system, sans-serif";
  ctx.fillText("Doraemon 截图预览画布（吸附 / 滚轮切层级 / 放大镜）", win1.x + 24, win1.y + 92);
  ctx.fillStyle = "#5c5c58";
  ctx.font = "14px -apple-system, sans-serif";
  ctx.fillText("Alt 临时取消吸附 · C 复制色值 · R 重复上次区域 · 方向键微调", win1.x + 24, win1.y + 124);

  ctx.fillStyle = "#fdfdf8";
  ctx.fillRect(win3.x, win3.y, win3.width, win3.height);
  const colors = ["#FF3B30", "#FFCC00", "#34C759", "#417CDD", "#181818", "#FDFDF8"];
  const sw = Math.floor((win3.width - 40) / colors.length) - 8;
  colors.forEach((hex, i) => {
    ctx.fillStyle = hex;
    ctx.fillRect(win3.x + 20 + i * (sw + 8), win3.y + 24, sw, Math.max(36, win3.height - 48));
  });

  ctx.fillStyle = "#181818";
  ctx.fillRect(win2.x, win2.y, win2.width, win2.height);
  ctx.fillStyle = "#1f1f1f";
  ctx.fillRect(win2.x, win2.y, win2.width, 32);
  ctx.fillStyle = "#7ca8f0";
  ctx.font = "13px monospace";
  ctx.fillText("$ pnpm tauri dev", win2.x + 18, win2.y + 66);
  ctx.fillStyle = "#e4e4e7";
  ctx.fillText("SECRET_KEY=sk-blur-demo-94f281a", win2.x + 18, win2.y + 96);
  ctx.fillText("✓ capture overlay pool ready", win2.x + 18, win2.y + 126);

  const dataUrl = c.toDataURL("image/png");
  clearCanvasSurface(c);
  return {
    id: `demo-${Date.now()}`,
    dataUrl,
    width: w,
    height: h,
    path: "",
    mode: "screenshot",
    displayLabel,
    displayX: 0,
    displayY: 0,
    displayWidth: w,
    displayHeight: h,
    scaleFactor: 1,
    windows: [win2, win3, win1],
  };
}

function mockDemoElements(win: DetectedWindow, pt: Point): CaptureRect[] {
  const header: CaptureRect = {
    x: win.x,
    y: win.y,
    width: win.width,
    height: Math.min(40, Math.max(24, Math.round(win.height * 0.16))),
  };
  const body: CaptureRect = {
    x: win.x + 14,
    y: win.y + header.height + 10,
    width: Math.max(24, win.width - 28),
    height: Math.max(24, win.height - header.height - 24),
  };
  const out: CaptureRect[] = [];
  if (pt.y <= header.y + header.height) out.push(header);
  else if (
    pt.x >= body.x &&
    pt.x <= body.x + body.width &&
    pt.y >= body.y &&
    pt.y <= body.y + body.height
  ) {
    out.push(body);
  }
  return out;
}

/** Custom lightweight CSS tooltip for Deep Graphite HUD */
function CssTooltip({
  label,
  placeBelow = false,
  children,
}: {
  label: string;
  placeBelow?: boolean;
  children: ReactNode;
}) {
  return (
    <span className="relative inline-flex [&:hover>[role=tooltip]]:opacity-100 [&:focus-within>[role=tooltip]]:opacity-100">
      {children}
      <span
        role="tooltip"
        className={`pointer-events-none absolute left-1/2 z-40 -translate-x-1/2 whitespace-nowrap rounded-lg border border-white/10 bg-[#181818]/95 px-2 py-0.5 text-[11px] leading-[1.35] text-white/90 shadow-[0_8px_24px_rgba(0,0,0,0.48)] backdrop-blur-md opacity-0 transition-opacity duration-150 delay-200 ${
          placeBelow ? "top-full mt-1.5" : "bottom-full mb-1.5"
        }`}
      >
        {label}
      </span>
    </span>
  );
}

function ToolbarIconButton({
  label,
  active = false,
  disabled = false,
  placeBelow = false,
  onClick,
  children,
}: {
  label: string;
  active?: boolean;
  disabled?: boolean;
  placeBelow?: boolean;
  onClick: () => void;
  children: ReactNode;
}) {
  return (
    <CssTooltip label={label} placeBelow={placeBelow}>
      <button
        type="button"
        aria-label={label}
        aria-pressed={active || undefined}
        aria-disabled={disabled || undefined}
        onMouseDown={(e) => e.preventDefault()}
        onClick={disabled ? undefined : onClick}
        className={`inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#417CDD] ${
          active
            ? "bg-[#417CDD]/24 text-[#7CA8F0] ring-1 ring-inset ring-[#417CDD]/42"
            : "bg-transparent text-white/60"
        } ${
          disabled
            ? "cursor-default opacity-35"
            : "cursor-pointer hover:bg-white/[0.08] hover:text-white/95"
        }`}
      >
        {children}
      </button>
    </CssTooltip>
  );
}

const ToolbarDivider = () => (
  <span className="mx-1 h-4 w-px shrink-0 bg-white/12" />
);

interface MagnifierTrackerHandle {
  updatePoint(pt: Point | null): void;
}

/**
 * Isolated rAF-coalesced pixel magnifier matching devoo/src/features/screenshot/Magnifier.tsx.
 * Prevents 60-120Hz pointermove from forcing full overlay React re-renders.
 */
const MagnifierTracker = memo(
  forwardRef<
    MagnifierTrackerHandle,
    {
      active: boolean;
      colorMode: boolean;
      frame: HTMLCanvasElement | null;
      frameVersion: number;
      viewport: { w: number; h: number };
      scaleFactor: number;
    }
  >(function MagnifierTracker(
    { active, colorMode, frame, frameVersion, viewport, scaleFactor },
    ref,
  ) {
    const [point, setPoint] = useState<Point | null>(null);
    const canvasRef = useRef<HTMLCanvasElement>(null);
    const pendingRef = useRef<Point | null>(null);
    const rafRef = useRef<number | null>(null);

    useImperativeHandle(
      ref,
      () => ({
        updatePoint(next: Point | null) {
          pendingRef.current = next;
          if (next === null) {
            if (rafRef.current !== null) {
              cancelAnimationFrame(rafRef.current);
              rafRef.current = null;
            }
            setPoint(null);
            return;
          }
          if (rafRef.current !== null) return;
          rafRef.current = requestAnimationFrame(() => {
            rafRef.current = null;
            setPoint(pendingRef.current);
          });
        },
      }),
      [],
    );

    useEffect(() => {
      return () => {
        if (rafRef.current !== null) cancelAnimationFrame(rafRef.current);
        clearCanvasSurface(canvasRef.current);
      };
    }, []);

    const effectivePoint =
      point ?? (colorMode ? { x: Math.round(viewport.w / 2), y: Math.round(viewport.h / 2) } : null);
    const fx =
      effectivePoint && frame && viewport.w > 0
        ? Math.floor((effectivePoint.x * frame.width) / viewport.w)
        : 0;
    const fy =
      effectivePoint && frame && viewport.h > 0
        ? Math.floor((effectivePoint.y * frame.height) / viewport.h)
        : 0;

    useEffect(() => {
      if (!active || !effectivePoint || !frame || frame.width === 0 || frame.height === 0) return;
      const canvas = canvasRef.current;
      if (!canvas) return;
      const dpr = window.devicePixelRatio || 1;
      const pixels = Math.round(MAG_VIEW * dpr);
      if (canvas.width !== pixels) canvas.width = pixels;
      if (canvas.height !== pixels) canvas.height = pixels;
      const ctx = canvas.getContext("2d");
      if (!ctx) return;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.imageSmoothingEnabled = false;
      ctx.fillStyle = SCREENSHOT_OVERLAY.backdrop;
      ctx.fillRect(0, 0, MAG_VIEW, MAG_VIEW);
      const half = Math.floor(MAG_SAMPLE / 2);
      ctx.drawImage(frame, fx - half, fy - half, MAG_SAMPLE, MAG_SAMPLE, 0, 0, MAG_VIEW, MAG_VIEW);
      const center = half * MAG_ZOOM;
      ctx.fillStyle = SCREENSHOT_OVERLAY.crosshair;
      ctx.fillRect(0, center, MAG_VIEW, MAG_ZOOM);
      ctx.fillRect(center, 0, MAG_ZOOM, MAG_VIEW);
      ctx.strokeStyle = SCREENSHOT_OVERLAY.edge;
      ctx.lineWidth = 1;
      ctx.strokeRect(center + 0.5, center + 0.5, MAG_ZOOM - 1, MAG_ZOOM - 1);
    }, [active, effectivePoint, frame, frameVersion, fx, fy]);

    if (!active || !effectivePoint || !frame || frame.width === 0 || frame.height === 0) return null;

    const sampled = sampleFramePixel(frame, viewport, effectivePoint);
    const hex = sampled ? rgbToHex(sampled.color) : "—";
    const width = MAG_VIEW + 2;
    const height = colorMode ? MAG_VIEW + 86 : MAG_VIEW + 58;
    const rawLeft =
      effectivePoint.x + MAG_OFFSET + width > viewport.w
        ? effectivePoint.x - MAG_OFFSET - width
        : effectivePoint.x + MAG_OFFSET;
    const rawTop =
      effectivePoint.y + MAG_OFFSET + height > viewport.h
        ? effectivePoint.y - MAG_OFFSET - height
        : effectivePoint.y + MAG_OFFSET;
    const left = Math.max(0, Math.min(rawLeft, Math.max(0, viewport.w - width)));
    const top = Math.max(0, Math.min(rawTop, Math.max(0, viewport.h - height)));

    return (
      <div
        className="pointer-events-none fixed top-0 left-0 z-30 overflow-hidden rounded-xl border border-white/10 bg-[#181818]/96 text-white/90 shadow-[0_12px_28px_-6px_rgba(0,0,0,0.62)]"
        style={{
          width,
          transform: `translate3d(${left}px, ${top}px, 0)`,
          willChange: "transform",
        }}
      >
        <canvas ref={canvasRef} style={{ width: MAG_VIEW, height: MAG_VIEW, display: "block" }} />
        <div className="flex flex-col gap-0.5 border-t border-white/10 px-2 py-1.5 font-mono text-[11px] leading-[1.35] tabular-nums">
          <div className="text-white/60">
            {Math.floor(effectivePoint.x * scaleFactor)}, {Math.floor(effectivePoint.y * scaleFactor)}
          </div>
          <div className="flex items-center gap-1.5">
            <span
              className="inline-block h-3 w-3 shrink-0 rounded-[4px] border border-white/20"
              style={{ background: sampled ? hex : "transparent" }}
            />
            <span className="font-semibold text-white/92">{hex}</span>
          </div>
          {colorMode && sampled ? (
            <>
              <div className="truncate text-[9.5px] text-white/60">
                rgb({sampled.color.r},{sampled.color.g},{sampled.color.b})
              </div>
              <div className="truncate text-[9px] text-white/44">
                {rgbToHsl(sampled.color)}
              </div>
            </>
          ) : (
            <div className="font-sans text-[10px] text-white/44">
              按 C 复制色值
            </div>
          )}
        </div>
      </div>
    );
  }),
);

type DragMode =
  | { kind: "create"; anchor: Point; moved: boolean; snapTarget: Rect | null }
  | { kind: "move"; start: Rect; origin: Point }
  | { kind: "resize"; start: Rect; handle: ResizeHandle }
  | { kind: "draw" }
  | { kind: "move-annotation"; original: Annotation; origin: Point; moved: boolean };

interface HoverSnapState {
  windowId: number;
  candidates: Rect[];
  level: number;
}

export default function CaptureOverlayWindow({
  mode,
  displayLabel,
}: {
  mode: "screenshot" | "color" | "ocr" | "qr";
  displayLabel?: string;
}) {
  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
  const modLabel = isMac ? "⌘" : "Ctrl+";
  const resolvedLabel = displayLabel || "capture-0";

  const rootRef = useRef<HTMLDivElement>(null);
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const annCanvasRef = useRef<HTMLCanvasElement>(null);
  const toolbarRef = useRef<HTMLDivElement>(null);
  const magnifierRef = useRef<MagnifierTrackerHandle>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const pointerRef = useRef<Point | null>(null);
  const elementCacheRef = useRef<Map<string, CaptureRect[]>>(new Map());
  const axTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const hoverRafRef = useRef<number | null>(null);
  const pendingHoverPtRef = useRef<Point | null>(null);
  const dragRafRef = useRef<number | null>(null);
  const pendingDragRef = useRef<{ pt: Point; shiftKey: boolean; strokePts: Point[] } | null>(null);
  const axSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelAccumRef = useRef(0);
  const wheelGestureRef = useRef({ lastTs: 0, stepped: false });
  const snapshotIdRef = useRef<string>("");
  const latestGenRef = useRef<number>(0);
  const closedGenRef = useRef<number>(0);

  const [snapshot, setSnapshot] = useState<CaptureSnapshot | null>(null);
  const [frameReadyId, setFrameReadyId] = useState("");
  const [frameError, setFrameError] = useState(false);
  const [forceVisible, setForceVisible] = useState(false);
  const [frameVersion, setFrameVersion] = useState(0);
  const [activeMode, setActiveMode] = useState(mode);
  const [activeDisplay, setActiveDisplay] = useState(true);
  const [overToolbar, setOverToolbar] = useState(false);
  const [viewport, setViewport] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [toolbarSize, setToolbarSize] = useState({ width: 580, height: 38 });
  const [lastRegion, setLastRegion] = useState<Rect | null>(null);
  const [selection, setSelection] = useState<Rect | null>(null);
  const [hoverSnap, setHoverSnap] = useState<HoverSnapState | null>(null);
  const [altPressed, setAltPressed] = useState(false);
  const [drag, setDrag] = useState<DragMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);

  // Per-tool annotation styles & state
  const [tool, setTool] = useState<DrawableTool | null>(null);
  const [styles, setStyles] = useState<Record<DrawableTool, ToolStyle>>(DEFAULT_TOOL_STYLES);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [selectedAnnId, setSelectedAnnId] = useState<string | null>(null);
  const [undoStack, setUndoStack] = useState<Annotation[][]>([]);
  const [redoStack, setRedoStack] = useState<Annotation[][]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [movingAnn, setMovingAnn] = useState<Annotation | null>(null);
  const [editing, setEditing] = useState<EditingText | null>(null);

  const hoverSnapRef = useRef(hoverSnap);
  hoverSnapRef.current = hoverSnap;
  const dragRef = useRef(drag);
  dragRef.current = drag;
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const snapshotRef = useRef(snapshot);
  snapshotRef.current = snapshot;
  const activeModeRef = useRef(activeMode);
  activeModeRef.current = activeMode;
  const viewportRef = useRef(viewport);
  viewportRef.current = viewport;
  const updateHoverSnapRef = useRef<(pt: Point) => void>(() => {});
  const syncCursorRef = useRef<(pt: Point) => void>(() => {});

  const flashStatus = useCallback((msg: string, durationMs = 1500) => {
    setStatusText(msg);
    if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setStatusText(null);
    }, durationMs);
  }, []);

  const clearPendingAx = useCallback(() => {
    axSeqRef.current += 1;
    if (axTimerRef.current) {
      clearTimeout(axTimerRef.current);
      axTimerRef.current = null;
    }
  }, []);

  const cancelHoverRaf = useCallback(() => {
    if (hoverRafRef.current !== null) {
      cancelAnimationFrame(hoverRafRef.current);
      hoverRafRef.current = null;
    }
  }, []);

  const cancelDragRaf = useCallback(() => {
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    pendingDragRef.current = null;
  }, []);

  const clearSelectionAndAnnotations = useCallback(
    (clearCache = false) => {
      clearPendingAx();
      cancelDragRaf();
      setSelection(null);
      setHoverSnap(null);
      setDrag(null);
      setTool(null);
      setAnnotations([]);
      setSelectedAnnId(null);
      setUndoStack([]);
      setRedoStack([]);
      setDraft(null);
      setMovingAnn(null);
      setEditing(null);
      setOverToolbar(false);
      setBusy(false);
      wheelAccumRef.current = 0;
      wheelGestureRef.current = { lastTs: 0, stepped: false };
      if (clearCache) elementCacheRef.current.clear();
    },
    [cancelDragRaf, clearPendingAx],
  );

  const releaseCanvases = useCallback(() => {
    clearCanvasSurface(frameCanvasRef.current);
    clearCanvasSurface(committedCanvasRef.current);
    clearCanvasSurface(annCanvasRef.current);
    releaseAnnotationScratchCanvases();
  }, []);

  const closeOverlay = useCallback(
    async (restoreMain = true) => {
      if (!isTauri()) {
        clearSelectionAndAnnotations(false);
        flashStatus("已取消（浏览器预览模式）");
        return;
      }
      try {
        await api.closeAllCaptureWindows(restoreMain);
      } catch {
        await api.closeWindowByLabel(resolvedLabel).catch(() => {});
      } finally {
        setBusy(false);
      }
    },
    [clearSelectionAndAnnotations, flashStatus, resolvedLabel],
  );

  const notifySelectionStarted = useCallback(() => {
    if (!isTauri()) return;
    void import("@tauri-apps/api/event")
      .then(({ emit }) => emit("doraemon://capture-selection-started", { label: resolvedLabel }))
      .catch(() => {});
  }, [resolvedLabel]);

  useEffect(() => {
    return () => {
      clearPendingAx();
      cancelHoverRaf();
      cancelDragRaf();
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      releaseCanvases();
      committedCanvasRef.current = null;
    };
  }, [cancelDragRaf, cancelHoverRaf, clearPendingAx, releaseCanvases]);

  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    const onFocus = () => setActiveDisplay(true);
    window.addEventListener("resize", onResize);
    window.addEventListener("focus", onFocus);
    return () => {
      window.removeEventListener("resize", onResize);
      window.removeEventListener("focus", onFocus);
    };
  }, []);

  // Track Alt key to temporarily disable window/element snapping
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltPressed(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltPressed(false);
    };
    const onBlur = () => {
      setAltPressed(false);
      if (!selectionRef.current && !dragRef.current) {
        cancelHoverRaf();
        clearPendingAx();
        setActiveDisplay(false);
        pointerRef.current = null;
        magnifierRef.current?.updatePoint(null);
        setHoverSnap(null);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, [cancelHoverRaf, clearPendingAx]);

  // Multi-display & pooled overlay lifecycle
  useEffect(() => {
    let disposed = false;

    const clearDisplayedOverlay = () => {
      snapshotIdRef.current = "";
      clearSelectionAndAnnotations(true);
      pointerRef.current = null;
      magnifierRef.current?.updatePoint(null);
      setStatusText(null);
      setForceVisible(false);
      setFrameReadyId("");
      setFrameError(false);
      setSnapshot(null);
      releaseCanvases();
    };

    const applyClearedState = (clearedGen?: number) => {
      if (disposed) return;
      const gen = typeof clearedGen === "number" && clearedGen > 0 ? clearedGen : 0;
      if (gen > 0 && gen < latestGenRef.current) return;
      if (gen > 0) {
        latestGenRef.current = Math.max(latestGenRef.current, gen);
        closedGenRef.current = Math.max(closedGenRef.current, gen);
      }
      clearDisplayedOverlay();
    };

    const applyIncomingSnapshot = (snap: CaptureSnapshot) => {
      if (disposed) return;
      if (snap.displayLabel && resolvedLabel && snap.displayLabel !== resolvedLabel) return;
      const snapGen =
        typeof snap.captureGen === "number" && snap.captureGen > 0 ? snap.captureGen : 0;
      if (snapGen > 0) {
        // Reject snapshots explicitly closed at this/newer gen, older gens, or already applied same-gen id.
        if (snapGen <= closedGenRef.current || snapGen < latestGenRef.current) return;
        if (snapGen === latestGenRef.current && snapshotIdRef.current === snap.id) return;
        latestGenRef.current = snapGen;
      } else if (snap.id && snapshotIdRef.current === snap.id) {
        return;
      }
      snapshotIdRef.current = snap.id;
      clearSelectionAndAnnotations(true);
      setAltPressed(false);
      setStatusText(null);
      setForceVisible(false);
      setFrameReadyId("");
      setFrameError(false);

      const nextMode =
        snap.mode === "screenshot" ||
        snap.mode === "color" ||
        snap.mode === "ocr" ||
        snap.mode === "qr"
          ? snap.mode
          : mode;
      setActiveMode(nextMode);

      const vw = window.innerWidth || snap.displayWidth || 0;
      const vh = window.innerHeight || snap.displayHeight || 0;
      if (vw > 0 && vh > 0) {
        setViewport((prev) => (prev.w === vw && prev.h === vh ? prev : { w: vw, h: vh }));
      }

      const hasInitialCursor =
        typeof snap.initialCursorX === "number" &&
        Number.isFinite(snap.initialCursorX) &&
        typeof snap.initialCursorY === "number" &&
        Number.isFinite(snap.initialCursorY);
      if (hasInitialCursor && vw > 0 && vh > 0) {
        const initPt: Point = {
          x: Math.max(0, Math.min(vw, snap.initialCursorX as number)),
          y: Math.max(0, Math.min(vh, snap.initialCursorY as number)),
        };
        pointerRef.current = initPt;
        setActiveDisplay(true);
        magnifierRef.current?.updatePoint(initPt);
        if (nextMode !== "color") {
          const win = findTopWindowAt(snap.windows ?? [], initPt);
          const candidates = mergeSnapCandidates(initPt, [], win, vw, vh);
          if (candidates.length > 0) {
            setHoverSnap({ windowId: win?.id ?? 0, candidates, level: 0 });
          }
        }
      } else {
        pointerRef.current = null;
        magnifierRef.current?.updatePoint(null);
        setActiveDisplay(document.hasFocus() || !isTauri());
      }

      setSnapshot(snap);
      setLastRegion(loadLastRegion(resolvedLabel, vw, vh));
    };

    const applyOverlayState = (state: {
      captureGen?: number;
      phase?: "opening" | "ready" | "closed";
      snapshot?: CaptureSnapshot | null;
    }) => {
      if (disposed || !state) return;
      const stateGen =
        typeof state.captureGen === "number" && state.captureGen > 0 ? state.captureGen : 0;
      if (stateGen > 0 && stateGen < latestGenRef.current) return;
      if (state.phase === "ready" && state.snapshot) {
        const snap =
          stateGen > 0 && !state.snapshot.captureGen
            ? { ...state.snapshot, captureGen: stateGen }
            : state.snapshot;
        applyIncomingSnapshot(snap);
      } else if (state.phase === "opening") {
        // Session is mid-capture: drop any older displayed snapshot and advance latestGen,
        // without marking closedGen so the same generation's upcoming `ready` is accepted.
        if (stateGen > latestGenRef.current) {
          latestGenRef.current = stateGen;
          clearDisplayedOverlay();
        }
      } else if (state.phase === "closed" || (!state.snapshot && stateGen > 0)) {
        applyClearedState(stateGen);
      }
    };

    let stopListening: (() => void) | null = null;
    if (isTauri()) {
      // Immediate fetch on mount for minimum cold-start latency.
      void api
        .getCaptureOverlayState(resolvedLabel)
        .then(applyOverlayState)
        .catch(() => {});

      stopListening = registerTauriListeners(async (bind) => {
        await bind<CaptureSnapshot>("doraemon://capture-ready", (p) => {
          if (p) applyIncomingSnapshot(p);
        });
        await bind<{ captureGen?: number } | null>("doraemon://capture-cleared", (p) => {
          applyClearedState(p?.captureGen);
        });
        // Re-fetch authoritative session state after both ready & cleared listeners are active
        // so neither a capture-ready nor a capture-cleared during setup can be missed.
        if (!disposed) {
          void api
            .getCaptureOverlayState(resolvedLabel)
            .then(applyOverlayState)
            .catch(() => {});
        }
        await bind("doraemon://capture-force-reveal", () => {
          setForceVisible(true);
          if (!snapshotIdRef.current) {
            void api
              .getCaptureOverlayState(resolvedLabel)
              .then(applyOverlayState)
              .catch(() => {});
          }
        });
        await bind<{ x?: number; y?: number }>("doraemon://capture-cursor-move", (p) => {
          if (
            !p ||
            typeof p.x !== "number" ||
            typeof p.y !== "number" ||
            !snapshotRef.current ||
            dragRef.current ||
            selectionRef.current
          ) {
            return;
          }
          const vp = viewportRef.current;
          if (vp.w <= 0 || vp.h <= 0) return;
          const pt: Point = {
            x: Math.max(0, Math.min(vp.w, p.x)),
            y: Math.max(0, Math.min(vp.h, p.y)),
          };
          setActiveDisplay(true);
          pointerRef.current = pt;
          magnifierRef.current?.updatePoint(pt);
          if (activeModeRef.current === "color") return;
          syncCursorRef.current(pt);
          updateHoverSnapRef.current(pt);
        });
        await bind("doraemon://capture-cursor-leave", () => {
          cancelHoverRaf();
          if (!selectionRef.current && !dragRef.current) {
            clearPendingAx();
            setActiveDisplay(false);
            pointerRef.current = null;
            magnifierRef.current?.updatePoint(null);
            setHoverSnap(null);
          }
        });
        await bind<{ label?: string }>("doraemon://capture-selection-started", (p) => {
          if (p?.label && p.label !== resolvedLabel) {
            clearSelectionAndAnnotations(false);
            setActiveDisplay(false);
          }
        });
      });
    } else {
      const demo = makeBrowserDemoSnapshot(resolvedLabel);
      snapshotIdRef.current = demo.id;
      setSnapshot({ ...demo, mode });
      setActiveMode(mode);
      setLastRegion(loadLastRegion(resolvedLabel, demo.width, demo.height));
    }

    return () => {
      disposed = true;
      stopListening?.();
    };
  }, [cancelHoverRaf, clearPendingAx, clearSelectionAndAnnotations, mode, releaseCanvases, resolvedLabel]);

  const snapshotSrc = useMemo(() => {
    if (!snapshot) return "";
    if (snapshot.dataUrl) return snapshot.dataUrl;
    if (snapshot.frameKey && isTauri()) return convertFileSrc(snapshot.frameKey, "capture-frame");
    if (snapshot.path && isTauri()) return convertFileSrc(snapshot.path);
    return "";
  }, [snapshot]);

  // Draw snapshot into GPU-backed frame canvas before revealing overlay to prevent a black flash.
  useEffect(() => {
    const snapId = snapshot?.id ?? "";
    if (!snapId || !snapshotSrc) {
      setFrameReadyId("");
      setFrameError(false);
      clearCanvasSurface(frameCanvasRef.current);
      return;
    }
    let cancelled = false;
    setFrameError(false);
    const img = new Image();
    if (!snapshotSrc.startsWith("data:")) {
      img.crossOrigin = "anonymous";
    }
    const commitLoadedImage = () => {
      if (cancelled || snapshotIdRef.current !== snapId) return;
      const canvas = frameCanvasRef.current;
      if (!canvas || img.naturalWidth <= 0 || img.naturalHeight <= 0) {
        clearCanvasSurface(frameCanvasRef.current);
        setFrameReadyId("");
        setFrameError(true);
        return;
      }
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d");
      if (!ctx) {
        clearCanvasSurface(frameCanvasRef.current);
        setFrameReadyId("");
        setFrameError(true);
        return;
      }
      ctx.drawImage(img, 0, 0);
      setFrameError(false);
      setFrameReadyId(snapId);
      setFrameVersion((v) => v + 1);
    };
    img.onload = () => {
      if (cancelled) return;
      if (typeof img.decode === "function") {
        void img.decode().catch(() => {}).finally(commitLoadedImage);
      } else {
        commitLoadedImage();
      }
    };
    img.onerror = () => {
      console.warn("[capture] failed to load snapshot image:", snapshotSrc);
      if (!cancelled && snapshotIdRef.current === snapId) {
        clearCanvasSurface(frameCanvasRef.current);
        setFrameReadyId("");
        setFrameError(true);
      }
    };
    img.src = snapshotSrc;
    return () => {
      cancelled = true;
    };
  }, [snapshot?.id, snapshotSrc]);

  // Update window + debounced AX element auto-snap candidates when hovering before selection
  const updateHoverSnap = useCallback(
    (pt: Point) => {
      if (!snapshot || activeMode === "color" || selection || drag || altPressed) {
        clearPendingAx();
        setHoverSnap(null);
        return;
      }
      const windows = snapshot.windows ?? [];
      const win = findTopWindowAt(windows, pt);
      const winId = win?.id ?? 0;

      const applyCandidates = (axRects: readonly CaptureRect[]) => {
        const candidates = mergeSnapCandidates(pt, axRects, win, viewport.w, viewport.h);
        if (candidates.length === 0) {
          setHoverSnap(null);
          return;
        }
        setHoverSnap((prev) => {
          if (prev && prev.windowId === winId) {
            const prevRect = prev.candidates[prev.level];
            const preservedIdx = prevRect
              ? candidates.findIndex((c) => sameRectApprox(c, prevRect, 2))
              : -1;
            const sameList =
              prev.candidates.length === candidates.length &&
              prev.candidates.every((c, idx) => sameRectApprox(c, candidates[idx], 1));
            if (sameList) return prev;
            return {
              windowId: winId,
              candidates,
              level: preservedIdx >= 0 ? preservedIdx : 0,
            };
          }
          return { windowId: winId, candidates, level: 0 };
        });
      };

      if (!win) {
        clearPendingAx();
        applyCandidates([]);
        return;
      }

      const cacheKey = `${win.pid}:${Math.round(pt.x / 8)}:${Math.round(pt.y / 8)}`;
      const cached = elementCacheRef.current.get(cacheKey);
      if (cached) {
        clearPendingAx();
        applyCandidates(cached);
        return;
      }

      // Avoid flashing back to the full window rect if the pointer is still inside the current
      // hovered candidate of the same window while the debounced AX query settles.
      const curHover = hoverSnapRef.current;
      const curRect = curHover && curHover.windowId === winId ? curHover.candidates[curHover.level] : null;
      if (!curRect || !rectContains(curRect, pt)) {
        applyCandidates([]);
      }

      if (!isTauri()) {
        const demoRects = mockDemoElements(win, pt);
        elementCacheRef.current.set(cacheKey, demoRects);
        applyCandidates(demoRects);
        return;
      }

      clearPendingAx();
      const seq = axSeqRef.current;
      const snapId = snapshot.id;
      const displayX = snapshot.displayX ?? 0;
      const displayY = snapshot.displayY ?? 0;
      const displayWidth = snapshot.displayWidth || viewport.w;
      const displayHeight = snapshot.displayHeight || viewport.h;

      axTimerRef.current = setTimeout(() => {
        axTimerRef.current = null;
        void api
          .inspectCaptureElement({
            pid: win.pid,
            globalX: displayX + pt.x,
            globalY: displayY + pt.y,
            displayX,
            displayY,
            displayWidth,
            displayHeight,
          })
          .then((rects) => {
            if (seq !== axSeqRef.current || snapshotIdRef.current !== snapId) return;
            const safeRects = Array.isArray(rects) ? rects : [];
            const cache = elementCacheRef.current;
            if (cache.size >= ELEMENT_CACHE_LIMIT) {
              const oldest = cache.keys().next().value;
              if (oldest !== undefined) cache.delete(oldest);
            }
            cache.set(cacheKey, safeRects);
            applyCandidates(safeRects);
          })
          .catch(() => {});
      }, AX_DEBOUNCE_MS);
    },
    [activeMode, altPressed, clearPendingAx, drag, selection, snapshot, viewport.h, viewport.w],
  );
  updateHoverSnapRef.current = updateHoverSnap;

  useEffect(() => {
    if (altPressed || selection || drag || activeMode === "color") {
      clearPendingAx();
      if (altPressed || selection || activeMode === "color") setHoverSnap(null);
    } else if (pointerRef.current && snapshot) {
      updateHoverSnap(pointerRef.current);
    }
  }, [activeMode, altPressed, clearPendingAx, drag, selection, snapshot, updateHoverSnap]);

  // Visible committed annotations (hides the text item being re-edited or annotation being dragged)
  const hiddenAnnId = editing?.id ?? movingAnn?.id ?? null;
  const visibleAnnotations = useMemo(
    () => (hiddenAnnId ? annotations.filter((a) => a.id !== hiddenAnnId) : annotations),
    [annotations, hiddenAnnId],
  );

  // Offscreen committed annotation cache (allocated lazily only when annotations exist)
  useEffect(() => {
    const frame = frameCanvasRef.current;
    if (
      !frame ||
      !frame.width ||
      !frame.height ||
      !snapshot ||
      viewport.w <= 0 ||
      viewport.h <= 0 ||
      visibleAnnotations.length === 0
    ) {
      clearCanvasSurface(committedCanvasRef.current);
      return;
    }
    if (!committedCanvasRef.current) {
      committedCanvasRef.current = document.createElement("canvas");
    }
    const dpr = window.devicePixelRatio || 1;
    renderCommittedLayer(
      committedCanvasRef.current,
      frame,
      visibleAnnotations,
      viewport.w,
      viewport.h,
      {
        includeBaseImage: false,
        dpr,
        scale: 1,
        sourceScaleX: frame.width / viewport.w,
        sourceScaleY: frame.height / viewport.h,
      },
    );
  }, [frameVersion, snapshot, viewport.h, viewport.w, visibleAnnotations]);

  // Fast composite of display annotation layer (allocated lazily only when needed)
  const liveAnnotation = draft ?? movingAnn;
  useEffect(() => {
    const annCanvas = annCanvasRef.current;
    const frame = frameCanvasRef.current;
    if (
      !annCanvas ||
      !frame ||
      !frame.width ||
      !snapshot ||
      viewport.w <= 0 ||
      viewport.h <= 0 ||
      !selection ||
      (visibleAnnotations.length === 0 && !liveAnnotation)
    ) {
      clearCanvasSurface(annCanvasRef.current);
      return;
    }
    const dpr = window.devicePixelRatio || 1;
    const tw = Math.round(viewport.w * dpr);
    const th = Math.round(viewport.h * dpr);
    if (annCanvas.width !== tw || annCanvas.height !== th) {
      annCanvas.width = tw;
      annCanvas.height = th;
    }
    const ctx = annCanvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.clearRect(0, 0, tw, th);

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath();
    ctx.rect(selection.x, selection.y, selection.w, selection.h);
    ctx.clip();

    const cache = committedCanvasRef.current;
    if (cache && cache.width === tw && cache.height === th && visibleAnnotations.length > 0) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(cache, 0, 0);
      ctx.restore();
    } else if (visibleAnnotations.length > 0) {
      drawAnnotations(
        ctx,
        visibleAnnotations,
        frame,
        1,
        frame.width / viewport.w,
        frame.height / viewport.h,
      );
    }

    if (liveAnnotation) {
      drawAnnotation(
        ctx,
        liveAnnotation,
        frame,
        1,
        frame.width / viewport.w,
        frame.height / viewport.h,
        true,
      );
    }
    ctx.restore();
  }, [frameVersion, liveAnnotation, selection, snapshot, viewport.h, viewport.w, visibleAnnotations]);

  useEffect(() => {
    if (editing) requestAnimationFrame(() => textAreaRef.current?.focus());
  }, [editing?.id, editing?.at.x, editing?.at.y]);

  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;

  const commitAnnotations = useCallback((next: Annotation[]) => {
    const prev = annotationsRef.current;
    annotationsRef.current = next;
    setUndoStack((u) => [...u.slice(-49), prev]);
    setRedoStack([]);
    setAnnotations(next);
  }, []);

  const commitEditing = useCallback((): Annotation[] => {
    if (!editing) return annotations;
    const trimmed = editing.text.replace(/\s+$/, "");
    const current = editing;
    setEditing(null);
    if (!trimmed) {
      if (current.id) {
        const next = annotations.filter((a) => a.id !== current.id);
        commitAnnotations(next);
        setSelectedAnnId(null);
        return next;
      }
      return annotations;
    }
    if (current.id) {
      const next = annotations.map((a) =>
        a.id === current.id
          ? ({
              id: current.id,
              kind: "text",
              at: current.at,
              text: trimmed,
              color: current.color,
              size: current.size,
            } as Annotation)
          : a,
      );
      commitAnnotations(next);
      return next;
    }
    const created: Annotation = {
      id: nextAnnotationId(),
      kind: "text",
      at: current.at,
      text: trimmed,
      color: current.color,
      size: current.size,
    };
    const next = [...annotations, created];
    commitAnnotations(next);
    return next;
  }, [annotations, commitAnnotations, editing]);

  const startEditing = useCallback(
    (at: Point, existing?: Extract<Annotation, { kind: "text" }>) => {
      if (existing) {
        setSelectedAnnId(null);
        setEditing({
          id: existing.id,
          at: existing.at,
          color: existing.color,
          size: existing.size,
          text: existing.text,
        });
        return;
      }
      const st = styles.text;
      setSelectedAnnId(null);
      setEditing({ id: null, at, color: st.color, size: st.size, text: "" });
    },
    [styles.text],
  );

  const undo = useCallback(() => {
    if (undoStack.length === 0) return;
    setRedoStack((r) => [...r, annotations]);
    setAnnotations(undoStack[undoStack.length - 1]);
    setUndoStack((u) => u.slice(0, -1));
    setSelectedAnnId(null);
  }, [annotations, undoStack]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    setUndoStack((u) => [...u, annotations]);
    setAnnotations(redoStack[redoStack.length - 1]);
    setRedoStack((r) => r.slice(0, -1));
    setSelectedAnnId(null);
  }, [annotations, redoStack]);

  const cropSelectionDataUrlAsync = useCallback(
    async (
      rect: Rect,
      list: Annotation[],
    ): Promise<{ dataUrl: string; width: number; height: number } | null> => {
      const frame = frameCanvasRef.current;
      if (!frame || !frame.width || !frame.height || viewport.w <= 0 || viewport.h <= 0) return null;
      const rx = frame.width / viewport.w;
      const ry = frame.height / viewport.h;
      const sx = Math.max(0, Math.round(rect.x * rx));
      const sy = Math.max(0, Math.round(rect.y * ry));
      const sw = Math.max(1, Math.min(frame.width - sx, Math.round(rect.w * rx)));
      const sh = Math.max(1, Math.min(frame.height - sy, Math.round(rect.h * ry)));

      const out = document.createElement("canvas");
      out.width = sw;
      out.height = sh;
      try {
        const ctx = out.getContext("2d");
        if (!ctx) return null;
        ctx.drawImage(frame, sx, sy, sw, sh, 0, 0, sw, sh);
        if (list.length > 0) {
          ctx.save();
          ctx.setTransform(rx, 0, 0, ry, -rect.x * rx, -rect.y * ry);
          drawAnnotations(ctx, list, frame, 1, rx, ry);
          ctx.restore();
        }
        const dataUrl = await canvasToPngDataUrlAsync(out);
        return { dataUrl, width: sw, height: sh };
      } finally {
        clearCanvasSurface(out);
      }
    },
    [viewport.h, viewport.w],
  );

  const emitHandoffAndOpen = useCallback(
    async (target: ToolId, payload: { imageDataUrl?: string; colorHex?: string }) => {
      if (isTauri()) {
        const { emit } = await import("@tauri-apps/api/event");
        await api.showMainWindow(target);
        await emit("doraemon://handoff", { target, ...payload });
      }
    },
    [],
  );

  const runAction = useCallback(
    async (action: "copy" | "save" | "pin" | "ocr" | "qr", rectOverride?: Rect) => {
      const rect = rectOverride ?? selection;
      if (
        !rect ||
        rect.w < MIN_SELECTION ||
        rect.h < MIN_SELECTION ||
        busy ||
        !snapshot ||
        frameReadyId !== snapshot.id ||
        frameError
      ) {
        return;
      }
      const list = commitEditing();
      saveLastRegion(resolvedLabel, rect);
      setLastRegion(rect);
      setBusy(true);
      try {
        const cropped = await cropSelectionDataUrlAsync(rect, list);
        if (!cropped) {
          setBusy(false);
          return;
        }
        if (action === "copy") {
          await copyImageDataUrl(cropped.dataUrl);
          if (!isTauri()) {
            flashStatus("已复制截图（浏览器预览模式）");
            setBusy(false);
            return;
          }
          await closeOverlay(true);
        } else if (action === "save") {
          if (isTauri()) {
            let suspended = false;
            try {
              // Temporarily hide Level-1000 capture overlays so macOS NSSavePanel is never trapped behind them.
              await api.setCaptureWindowsSuspended(true);
              suspended = true;
              const path = await pickSavePath({
                title: "保存截图",
                defaultPath: `doraemon-${Date.now()}.png`,
                filters: [{ name: "PNG 图片", extensions: ["png"] }],
              });
              if (!path) {
                await api.setCaptureWindowsSuspended(false).catch(() => {});
                suspended = false;
                setBusy(false);
                return;
              }
              await api.saveDataUrlImage(cropped.dataUrl, path);
              suspended = false;
              await closeOverlay(true);
            } catch (err) {
              if (suspended) {
                await api.setCaptureWindowsSuspended(false).catch(() => {});
              }
              throw err;
            }
          } else {
            const a = document.createElement("a");
            a.href = cropped.dataUrl;
            a.download = `doraemon-${Date.now()}.png`;
            a.click();
            flashStatus("已下载 PNG");
            setBusy(false);
          }
        } else if (action === "pin") {
          if (isTauri()) {
            await api.createPinWindow({
              imageDataUrl: cropped.dataUrl,
              title: "屏幕贴图",
              width: Math.max(1, Math.round(rect.w)),
              height: Math.max(1, Math.round(rect.h)),
            });
            await closeOverlay(true);
          } else {
            flashStatus("已生成贴图（桌面端会弹出悬浮窗）");
            setBusy(false);
          }
        } else if (action === "ocr") {
          await emitHandoffAndOpen("ocr", { imageDataUrl: cropped.dataUrl });
          await closeOverlay(false);
        } else if (action === "qr") {
          await emitHandoffAndOpen("qrcode", { imageDataUrl: cropped.dataUrl });
          await closeOverlay(false);
        }
      } catch (e) {
        flashStatus(`操作失败: ${String(e)}`, 2400);
        setBusy(false);
      }
    },
    [
      busy,
      closeOverlay,
      commitEditing,
      cropSelectionDataUrlAsync,
      emitHandoffAndOpen,
      flashStatus,
      frameError,
      frameReadyId,
      resolvedLabel,
      selection,
      snapshot,
    ],
  );

  const copyPointerColor = useCallback(
    async (opts: { asRgb?: boolean; dismiss: boolean; point?: Point | null }) => {
      if (busy || !snapshot || frameReadyId !== snapshot.id || frameError) return;
      const pt = opts.point ?? pointerRef.current ?? { x: viewport.w / 2, y: viewport.h / 2 };
      const sampled = sampleFramePixel(frameCanvasRef.current, viewport, pt);
      if (!sampled) return;
      const hex = rgbToHex(sampled.color);
      const value = opts.asRgb
        ? `rgb(${sampled.color.r}, ${sampled.color.g}, ${sampled.color.b})`
        : hex;
      if (opts.dismiss) setBusy(true);
      try {
        await copyText(value);
        if (isTauri()) {
          await api.addColorHistory(hex).catch(() => {});
          if (opts.dismiss) {
            const { emit } = await import("@tauri-apps/api/event");
            await emit("doraemon://handoff", { target: "color-picker", colorHex: hex }).catch(
              () => {},
            );
          }
        }
        if (opts.dismiss) {
          await closeOverlay(true);
        } else {
          flashStatus(`已复制 ${value}`, 1400);
        }
      } catch (e) {
        flashStatus(`复制颜色失败: ${String(e)}`, 2200);
        if (opts.dismiss) setBusy(false);
      }
    },
    [busy, closeOverlay, flashStatus, frameError, frameReadyId, snapshot, viewport],
  );

  const selectRegion = useCallback(
    (raw: Rect) => {
      const normalized =
        normalizeSelectionToPixelGrid(raw, viewport, snapshot?.scaleFactor || 1) ?? raw;
      setHoverSnap(null);
      setActiveDisplay(true);
      setSelection(normalized);
      notifySelectionStarted();
      if (activeMode === "ocr") void runAction("ocr", normalized);
      else if (activeMode === "qr") void runAction("qr", normalized);
    },
    [activeMode, notifySelectionStarted, runAction, snapshot?.scaleFactor, viewport],
  );

  const activeSnapRect =
    !selection && !drag && !altPressed && hoverSnap
      ? (hoverSnap.candidates[hoverSnap.level] ?? null)
      : null;

  const selectedAnnotation = useMemo(
    () => (selectedAnnId ? (annotations.find((a) => a.id === selectedAnnId) ?? null) : null),
    [annotations, selectedAnnId],
  );

  const styleTool: DrawableTool | null = editing
    ? "text"
    : selectedAnnotation
      ? selectedAnnotation.kind
      : tool;

  const activeStyle: ToolStyle | null = editing
    ? { color: editing.color, size: editing.size }
    : selectedAnnotation
      ? { color: selectedAnnotation.color, size: selectedAnnotation.size }
      : tool
        ? styles[tool]
        : null;

  const applyStyle = useCallback(
    (patch: Partial<ToolStyle>) => {
      if (!styleTool) return;
      setStyles((prev) => ({ ...prev, [styleTool]: { ...prev[styleTool], ...patch } }));
      if (editing) {
        setEditing((cur) => (cur ? { ...cur, ...patch } : cur));
        return;
      }
      if (selectedAnnotation) {
        commitAnnotations(
          annotations.map((a) =>
            a.id === selectedAnnotation.id ? ({ ...a, ...patch } as Annotation) : a,
          ),
        );
      }
    },
    [annotations, commitAnnotations, editing, selectedAnnotation, styleTool],
  );

  // Dynamic cursor update without triggering React re-renders on every mouse move
  const syncCursor = useCallback(
    (pt: Point) => {
      const el = rootRef.current;
      if (!el) return;
      if (activeMode === "color" || !selection) {
        el.style.cursor = "crosshair";
        return;
      }
      if (activeMode === "screenshot") {
        const handle = regionHandleAt(selection, pt, HANDLE_TOLERANCE);
        if (handle) {
          el.style.cursor = HANDLE_CURSORS[handle];
          return;
        }
      }
      if (!rectContains(selection, pt)) {
        el.style.cursor = "default";
        return;
      }
      if (!tool) {
        el.style.cursor = "move";
        return;
      }
      el.style.cursor = tool === "text" ? "text" : "crosshair";
    },
    [activeMode, annotations, selection, tool],
  );
  syncCursorRef.current = syncCursor;

  // Keyboard shortcuts matching devoo RegionScreenshotOverlay + Doraemon QR/color support.
  // Stabilized via ref so dragging a selection never detaches/re-attaches the global listener.
  const onKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {});
  onKeyDownRef.current = (e: KeyboardEvent) => {
    if (e.isComposing || e.keyCode === 229) return;
    if (!snapshot || !frameReadyRef.current) {
      if (e.key === "Escape") {
        e.preventDefault();
        void closeOverlay(true);
      }
      return;
    }
    if (busy) return;
    const mod = isMac ? e.metaKey : e.ctrlKey;
    const k = e.key.toLowerCase();

    if (editing) {
      if (e.key === "Escape" || (mod && e.key === "Enter")) {
        e.preventDefault();
        commitEditing();
      }
      return;
    }

    if (e.key === "Escape") {
      e.preventDefault();
      void closeOverlay(true);
      return;
    }

    if (activeMode === "color") {
      if (e.key === "Enter" || (!mod && k === "c")) {
        e.preventDefault();
        void copyPointerColor({ asRgb: e.shiftKey, dismiss: true });
      }
      return;
    }

    if (!selection) {
      if (e.key === " ") {
        e.preventDefault();
        selectRegion({ x: 0, y: 0, w: viewport.w, h: viewport.h });
      } else if (k === "r" && !mod && !e.altKey && lastRegion) {
        e.preventDefault();
        selectRegion(lastRegion);
      } else if (k === "c" && !mod && !e.altKey) {
        e.preventDefault();
        void copyPointerColor({ asRgb: e.shiftKey, dismiss: false });
      } else if (e.key === "Enter" && activeSnapRect) {
        e.preventDefault();
        selectRegion(activeSnapRect);
      }
      return;
    }

    if (mod && k === "z") {
      e.preventDefault();
      if (e.shiftKey) redo();
      else undo();
      return;
    }
    if (mod && k === "y") {
      e.preventDefault();
      redo();
      return;
    }
    if (e.key === "Enter" || (mod && k === "c")) {
      e.preventDefault();
      void runAction("copy");
      return;
    }
    if (mod && k === "s") {
      e.preventDefault();
      void runAction("save");
      return;
    }
    if (mod && k === "t") {
      e.preventDefault();
      void runAction("pin");
      return;
    }
    if (!mod && !e.altKey && !e.shiftKey && k === "o") {
      e.preventDefault();
      void runAction("ocr");
      return;
    }
    if (!mod && !e.altKey && !e.shiftKey && k === "q") {
      e.preventDefault();
      void runAction("qr");
      return;
    }
    if ((e.key === "Delete" || e.key === "Backspace") && selectedAnnotation) {
      e.preventDefault();
      commitAnnotations(annotations.filter((a) => a.id !== selectedAnnotation.id));
      setSelectedAnnId(null);
      return;
    }
    if (ARROW_KEYS.has(e.key) && !mod) {
      e.preventDefault();
      const step = e.shiftKey ? 10 : 1 / (snapshot.scaleFactor || 1);
      if (selectedAnnotation) {
        const dx = e.key === "ArrowLeft" ? -step : e.key === "ArrowRight" ? step : 0;
        const dy = e.key === "ArrowUp" ? -step : e.key === "ArrowDown" ? step : 0;
        const moved = moveAnnotation(selectedAnnotation, dx, dy);
        commitAnnotations(annotations.map((a) => (a.id === moved.id ? moved : a)));
        return;
      }
      setSelection((cur) =>
        cur ? nudgeSelectionRect(cur, e.key, step, viewport, e.altKey) : cur,
      );
      return;
    }
    if (!mod && !e.altKey && e.key.length === 1) {
      const hit =
        k === "h"
          ? OVERLAY_TOOLS.find((t) => t.id === "highlighter")
          : OVERLAY_TOOLS.find((t) => t.key.toLowerCase() === k);
      if (hit) {
        e.preventDefault();
        setTool((cur) => (cur === hit.id ? null : hit.id));
        setSelectedAnnId(null);
        return;
      }
      if (k === "c") {
        e.preventDefault();
        void copyPointerColor({ asRgb: e.shiftKey, dismiss: false });
      }
    }
  };

  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyDownRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (activeMode === "color" || selection || drag || altPressed) return;
    if (!hoverSnap || hoverSnap.candidates.length <= 1) return;
    const precise = isPreciseWheel(e.nativeEvent);
    const gesture = wheelGestureRef.current;
    if (precise) {
      if (e.timeStamp - gesture.lastTs > WHEEL_GESTURE_GAP_MS) {
        gesture.stepped = false;
        wheelAccumRef.current = 0;
      }
      gesture.lastTs = e.timeStamp;
      if (gesture.stepped) return;
    }
    wheelAccumRef.current += e.deltaY;
    if (Math.abs(wheelAccumRef.current) < WHEEL_STEP) return;
    const delta = wheelAccumRef.current < 0 ? 1 : -1;
    wheelAccumRef.current = 0;
    if (precise) gesture.stepped = true;
    setHoverSnap((prev) =>
      prev
        ? {
            ...prev,
            level: Math.max(0, Math.min(prev.candidates.length - 1, prev.level + delta)),
          }
        : prev,
    );
  };

  const handleContextMenu = (e: React.MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    if (!snapshot) {
      void closeOverlay(true);
      return;
    }
    if (editing) {
      setEditing(null);
      return;
    }
    if (selection) {
      clearSelectionAndAnnotations(false);
      const pt = { x: e.clientX, y: e.clientY };
      pointerRef.current = pt;
      magnifierRef.current?.updatePoint(pt);
      updateHoverSnap(pt);
      return;
    }
    void closeOverlay(true);
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0 || busy || !snapshot || !frameReadyRef.current) return;
    cancelDragRaf();
    const pt = { x: e.clientX, y: e.clientY };
    setActiveDisplay(true);
    pointerRef.current = pt;
    magnifierRef.current?.updatePoint(pt);

    if (activeMode === "color") {
      void copyPointerColor({ asRgb: e.shiftKey, dismiss: true, point: pt });
      return;
    }

    if (editing) {
      commitEditing();
      return;
    }

    if (!selection) {
      e.currentTarget.setPointerCapture(e.pointerId);
      let snapTarget: Rect | null = null;
      if (!e.altKey) {
        if (activeSnapRect) {
          snapTarget = activeSnapRect;
        } else {
          const win = findTopWindowAt(snapshot.windows ?? [], pt);
          const candidates = mergeSnapCandidates(pt, [], win, viewport.w, viewport.h);
          snapTarget = candidates[0] ?? null;
        }
      }
      setDrag({
        kind: "create",
        anchor: pt,
        moved: false,
        snapTarget,
      });
      return;
    }

    if (activeMode === "screenshot") {
      const handle = regionHandleAt(selection, pt, HANDLE_TOLERANCE);
      if (handle) {
        e.currentTarget.setPointerCapture(e.pointerId);
        setSelectedAnnId(null);
        setDrag({ kind: "resize", start: selection, handle });
        return;
      }
    }

    if (!rectContains(selection, pt)) {
      setSelectedAnnId(null);
      return;
    }

    // Select & move existing annotation when no drawing tool is active, or when clicking active selection
    const hit = annotationAt(annotations, pt);
    if (hit && (!tool || hit.id === selectedAnnId)) {
      setSelectedAnnId(hit.id);
      setMovingAnn(hit);
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag({ kind: "move-annotation", original: hit, origin: pt, moved: false });
      return;
    }
    setSelectedAnnId(null);

    if (tool === "text") {
      startEditing(pt);
      return;
    }
    if (tool === "step") {
      const st = styles.step;
      commitAnnotations([
        ...annotations,
        {
          id: nextAnnotationId(),
          kind: "step",
          at: pt,
          num: nextStepNumber(annotations),
          color: st.color,
          size: st.size,
        },
      ]);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool) {
      const st = styles[tool];
      setDrag({ kind: "draw" });
      if (tool === "pen" || tool === "highlighter") {
        setDraft({ id: nextAnnotationId(), kind: tool, points: [pt], color: st.color, size: st.size });
      } else {
        setDraft({
          id: nextAnnotationId(),
          kind: tool,
          from: pt,
          to: pt,
          color: st.color,
          size: st.size,
        });
      }
      return;
    }
    setDrag({ kind: "move", start: selection, origin: pt });
  };

  const flushPendingDragMove = useCallback(() => {
    const curDrag = dragRef.current;
    const payload = pendingDragRef.current;
    pendingDragRef.current = null;
    if (!curDrag || !payload) return;
    const vp = viewportRef.current;
    const { pt, shiftKey, strokePts } = payload;

    if (curDrag.kind === "create") {
      const moved =
        curDrag.moved || Math.hypot(pt.x - curDrag.anchor.x, pt.y - curDrag.anchor.y) > DRAG_THRESHOLD;
      if (!moved) return;
      if (!curDrag.moved) {
        notifySelectionStarted();
        const nextDrag: DragMode = { ...curDrag, moved: true };
        dragRef.current = nextDrag;
        setDrag(nextDrag);
        setHoverSnap(null);
      }
      setSelection(rectFromDrag(curDrag.anchor, pt, vp, shiftKey));
    } else if (curDrag.kind === "move") {
      const dx = pt.x - curDrag.origin.x;
      const dy = pt.y - curDrag.origin.y;
      setSelection({
        x: Math.max(0, Math.min(vp.w - curDrag.start.w, curDrag.start.x + dx)),
        y: Math.max(0, Math.min(vp.h - curDrag.start.h, curDrag.start.y + dy)),
        w: curDrag.start.w,
        h: curDrag.start.h,
      });
    } else if (curDrag.kind === "resize") {
      setSelection(resizeRectByHandle(curDrag.start, curDrag.handle, pt, vp, shiftKey));
    } else if (curDrag.kind === "draw") {
      setDraft((cur) => {
        if (!cur) return cur;
        if ("points" in cur) {
          if (strokePts.length === 0) return cur;
          return { ...cur, points: [...cur.points, ...strokePts] };
        }
        if ("from" in cur) {
          const to = shiftKey ? constrainShape(cur.kind, cur.from, pt) : pt;
          return { ...cur, to };
        }
        return cur;
      });
    } else if (curDrag.kind === "move-annotation") {
      const dx = pt.x - curDrag.origin.x;
      const dy = pt.y - curDrag.origin.y;
      if (!curDrag.moved && Math.hypot(dx, dy) < 2) return;
      if (!curDrag.moved) {
        const nextDrag: DragMode = { ...curDrag, moved: true };
        dragRef.current = nextDrag;
        setDrag(nextDrag);
      }
      setMovingAnn(moveAnnotation(curDrag.original, dx, dy));
    }
  }, [notifySelectionStarted]);

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    if (!snapshot) return;
    const pt = {
      x: Math.max(0, Math.min(viewport.w, e.clientX)),
      y: Math.max(0, Math.min(viewport.h, e.clientY)),
    };
    pointerRef.current = pt;
    magnifierRef.current?.updatePoint(pt);

    if (activeMode === "color") return;

    if (!drag) {
      pendingHoverPtRef.current = pt;
      if (hoverRafRef.current === null) {
        hoverRafRef.current = requestAnimationFrame(() => {
          hoverRafRef.current = null;
          const latest = pendingHoverPtRef.current;
          if (!latest) return;
          syncCursor(latest);
          if (!selection) updateHoverSnap(latest);
        });
      }
      return;
    }

    const prev = pendingDragRef.current;
    const strokePts = prev ? prev.strokePts : [];
    const last = strokePts[strokePts.length - 1];
    if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
      strokePts.push(pt);
    }
    pendingDragRef.current = { pt, shiftKey: e.shiftKey, strokePts };
    if (dragRafRef.current === null) {
      dragRafRef.current = requestAnimationFrame(() => {
        dragRafRef.current = null;
        flushPendingDragMove();
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (dragRafRef.current !== null) {
      cancelAnimationFrame(dragRafRef.current);
      dragRafRef.current = null;
    }
    const pending = pendingDragRef.current;
    pendingDragRef.current = null;

    if (!drag) return;
    const current = drag;
    dragRef.current = null;
    setDrag(null);
    const scale = snapshot?.scaleFactor || 1;

    if (current.kind === "create") {
      let moved = current.moved;
      let finalSel = selection;
      if (pending) {
        moved = moved || Math.hypot(pending.pt.x - current.anchor.x, pending.pt.y - current.anchor.y) > DRAG_THRESHOLD;
        if (moved) {
          finalSel = rectFromDrag(current.anchor, pending.pt, viewport, pending.shiftKey);
        }
      }
      if (!moved) {
        if (current.snapTarget) selectRegion(current.snapTarget);
        return;
      }
      if (!finalSel || finalSel.w < MIN_SELECTION || finalSel.h < MIN_SELECTION) {
        setSelection(null);
        updateHoverSnap({ x: e.clientX, y: e.clientY });
        return;
      }
      const norm = normalizeSelectionToPixelGrid(finalSel, viewport, scale) ?? finalSel;
      setSelection(norm);
      if (activeMode === "ocr") void runAction("ocr", norm);
      else if (activeMode === "qr") void runAction("qr", norm);
    } else if (current.kind === "move" || current.kind === "resize") {
      let finalSel = selection;
      if (pending) {
        if (current.kind === "move") {
          const dx = pending.pt.x - current.origin.x;
          const dy = pending.pt.y - current.origin.y;
          finalSel = {
            x: Math.max(0, Math.min(viewport.w - current.start.w, current.start.x + dx)),
            y: Math.max(0, Math.min(viewport.h - current.start.h, current.start.y + dy)),
            w: current.start.w,
            h: current.start.h,
          };
        } else {
          finalSel = resizeRectByHandle(current.start, current.handle, pending.pt, viewport, pending.shiftKey);
        }
      }
      if (finalSel) {
        const norm = normalizeSelectionToPixelGrid(finalSel, viewport, scale);
        setSelection(norm && norm.w >= 1 && norm.h >= 1 ? norm : current.start);
      }
    } else if (current.kind === "draw" && draft) {
      let finalDraft = draft;
      if (pending) {
        if ("points" in finalDraft && pending.strokePts.length > 0) {
          finalDraft = { ...finalDraft, points: [...finalDraft.points, ...pending.strokePts] };
        } else if ("from" in finalDraft) {
          const to = pending.shiftKey
            ? constrainShape(finalDraft.kind, finalDraft.from, pending.pt)
            : pending.pt;
          finalDraft = { ...finalDraft, to };
        }
      }
      if (isMeaningfulAnnotation(finalDraft)) {
        commitAnnotations([...annotations, finalDraft]);
      }
      setDraft(null);
    } else if (current.kind === "move-annotation") {
      let finalMoved = movingAnn;
      let didMove = current.moved;
      if (pending) {
        const dx = pending.pt.x - current.origin.x;
        const dy = pending.pt.y - current.origin.y;
        if (didMove || Math.hypot(dx, dy) >= 2) {
          didMove = true;
          finalMoved = moveAnnotation(current.original, dx, dy);
        }
      }
      setMovingAnn(null);
      if (didMove && finalMoved) {
        commitAnnotations(annotations.map((a) => (a.id === finalMoved.id ? finalMoved : a)));
      }
    }
  };

  const handleDoubleClick = (e: React.MouseEvent<HTMLDivElement>) => {
    if (activeMode !== "screenshot" || !selection || editing) return;
    const pt = { x: e.clientX, y: e.clientY };
    const hit = annotationAt(annotations, pt);
    if (hit?.kind === "text") {
      startEditing(pt, hit);
      return;
    }
    if (!tool && rectContains(selection, pt)) {
      void runAction("copy");
    }
  };

  const isRegionDragging = drag !== null && drag.kind !== "move-annotation" && drag.kind !== "draw";
  const isSelected = Boolean(
    selection && selection.w >= MIN_SELECTION && selection.h >= MIN_SELECTION && !isRegionDragging,
  );
  const showToolbar = Boolean(activeMode === "screenshot" && isSelected && activeDisplay);

  useLayoutEffect(() => {
    if (!showToolbar) return;
    const el = toolbarRef.current;
    if (!el) return;
    const measure = () => {
      const { offsetWidth: width, offsetHeight: height } = el;
      if (width > 0 && height > 0) {
        setToolbarSize((prev) =>
          prev.width === width && prev.height === height ? prev : { width, height },
        );
      }
    };
    measure();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [showToolbar]);

  const toolbarPlacement = useMemo<{
    style: CSSProperties;
    flipAbove: boolean;
    tooltipBelow: boolean;
  } | null>(() => {
    if (!showToolbar || !selection) return null;
    const pad = 8;
    const bottom = selection.y + selection.h;
    const extra = styleTool ? toolbarSize.height + TOOLBAR_GAP : 0;
    const totalH = toolbarSize.height + extra;
    const belowOk = bottom + TOOLBAR_GAP + totalH <= viewport.h - pad;
    const aboveOk = selection.y - TOOLBAR_GAP - totalH >= pad;
    const flipAbove = !belowOk && aboveOk;
    const top = belowOk
      ? bottom + TOOLBAR_GAP
      : aboveOk
        ? selection.y - TOOLBAR_GAP - totalH
        : Math.max(pad, Math.min(bottom, viewport.h - pad) - TOOLBAR_GAP - totalH);
    const left = Math.max(
      pad,
      Math.min(selection.x + selection.w - toolbarSize.width, viewport.w - pad - toolbarSize.width),
    );
    return {
      style: { left, top },
      flipAbove,
      tooltipBelow: top < 40,
    };
  }, [selection, showToolbar, styleTool, toolbarSize.height, toolbarSize.width, viewport.h, viewport.w]);

  const highlight = activeMode !== "color" ? (selection ?? activeSnapRect) : null;
  const scale = snapshot?.scaleFactor || 1;
  const sizeLabel = useMemo(() => {
    if (!highlight) return null;
    const f = frameCanvasRef.current;
    if (f && f.width > 0 && viewport.w > 0) {
      const w = Math.round((highlight.w / viewport.w) * f.width);
      const h = Math.round((highlight.h / viewport.h) * f.height);
      return `${w} × ${h}`;
    }
    return `${Math.round(highlight.w * scale)} × ${Math.round(highlight.h * scale)}`;
  }, [highlight, scale, viewport.h, viewport.w, frameVersion]);

  const sizeLabelTop = highlight
    ? highlight.y - 28 >= 8
      ? highlight.y - 28
      : Math.max(highlight.y, 8) + 6
    : 0;

  const editingBounds = editing ? textBounds(editing.text || " ", editing.at, editing.size) : null;

  const showMagnifier = Boolean(
    snapshot &&
      !overToolbar &&
      !editing &&
      (activeMode === "color" || ((!selection || isRegionDragging) && drag?.kind !== "move")),
  );

  const sizeKey: "text" | "strength" | "stroke" =
    styleTool === "text"
      ? "text"
      : styleTool === "mosaic" || styleTool === "blur"
        ? "strength"
        : "stroke";
  const showStyleColors = styleTool !== null && styleTool !== "mosaic" && styleTool !== "blur";

  const surfaceClass =
    "border-white/10 bg-[#181818]/94 text-white/90 shadow-[0_18px_44px_-10px_rgba(0,0,0,0.68)] backdrop-blur-xl";
  const pillSurfaceClass =
    "border-white/10 bg-[#181818]/94 text-white/90 shadow-[0_8px_22px_-6px_rgba(0,0,0,0.56)]";

  const frameReady = Boolean(snapshot && !frameError && snapshotSrc && frameReadyId === snapshot.id);
  const frameReadyRef = useRef(frameReady);
  frameReadyRef.current = frameReady;
  const captureSeq =
    typeof snapshot?.captureGen === "number" && snapshot.captureGen > 0
      ? snapshot.captureGen
      : null;

  // Reveal the native NSWindow only after the frozen frame canvas has been committed by WebKit.
  useWindowReveal({
    ready: frameReady,
    seq: captureSeq,
    triggerKey: snapshot?.id ?? null,
    delayMs: 16,
  });

  const activeSelectedAnn = movingAnn ?? selectedAnnotation;

  return (
    <div
      ref={rootRef}
      className="fixed inset-0 overflow-hidden select-none"
      style={{
        cursor: "crosshair",
        visibility: frameReady || forceVisible || frameError ? "visible" : "hidden",
        background: "transparent",
      }}
      onPointerEnter={(e) => {
        if (!snapshot || busy) return;
        setActiveDisplay(true);
        window.focus();
        const pt = {
          x: Math.max(0, Math.min(viewport.w, e.clientX)),
          y: Math.max(0, Math.min(viewport.h, e.clientY)),
        };
        pointerRef.current = pt;
        magnifierRef.current?.updatePoint(pt);
        if (activeMode !== "color" && !drag) {
          syncCursor(pt);
          if (!selection) updateHoverSnap(pt);
        }
      }}
      onPointerLeave={() => {
        cancelHoverRaf();
        if (!selection && !drag) {
          setActiveDisplay(false);
          pointerRef.current = null;
          magnifierRef.current?.updatePoint(null);
          setHoverSnap(null);
        }
      }}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={handlePointerUp}
      onWheel={handleWheel}
      onDoubleClick={handleDoubleClick}
      onContextMenu={handleContextMenu}
    >
      {/* Frozen display frame */}
      <canvas
        ref={frameCanvasRef}
        className="pointer-events-none absolute inset-0 block h-full w-full"
      />

      {/* Annotation layer (committed offscreen cache + live draft) */}
      <canvas
        ref={annCanvasRef}
        className="pointer-events-none absolute inset-0 block h-full w-full"
      />

      {/* Fallback loading / error indicator if forced visible before snapshot finishes decoding */}
      {(forceVisible || frameError) && !frameReady && (
        <div
          className="pointer-events-none absolute inset-0 flex items-start justify-center pt-6"
          style={{ background: SCREENSHOT_OVERLAY.shade }}
        >
          <div className={`rounded-full border px-4 py-1.5 text-[12px] ${pillSurfaceClass}`}>
            {frameError
              ? "截图画面加载失败，请按 Esc 或右键退出后重试"
              : "正在加载截图画面… 按 Esc 或右键退出"}
          </div>
        </div>
      )}

      {/* Lightweight evenodd SVG cutout shade + crisp white outline & 1px dark outer ring */}
      {frameReady &&
        snapshot &&
        activeMode !== "color" &&
        (highlight ? (
          <>
            <svg
              className="pointer-events-none absolute inset-0 h-full w-full"
              viewBox={`0 0 ${Math.max(1, viewport.w)} ${Math.max(1, viewport.h)}`}
              preserveAspectRatio="none"
            >
              <path
                fill={SCREENSHOT_OVERLAY.shade}
                fillRule="evenodd"
                d={`M0 0H${viewport.w}V${viewport.h}H0ZM${highlight.x} ${highlight.y}H${highlight.x + highlight.w}V${highlight.y + highlight.h}H${highlight.x}Z`}
              />
            </svg>
            <div
              className="pointer-events-none absolute"
              style={{
                left: highlight.x,
                top: highlight.y,
                width: highlight.w,
                height: highlight.h,
                outline: `${selection ? 1 : 2}px solid ${SCREENSHOT_OVERLAY.edge}`,
                boxShadow: `0 0 0 1px ${SCREENSHOT_OVERLAY.edgeOuter}`,
              }}
            />
          </>
        ) : (
          <div
            className="pointer-events-none absolute inset-0"
            style={{ background: SCREENSHOT_OVERLAY.shade }}
          />
        ))}

      {/* 8 sleek 8px resize handles (edge/corner hit-testing handled by regionHandleAt) */}
      {snapshot &&
        activeMode === "screenshot" &&
        isSelected &&
        selection &&
        HANDLES.map((h) => {
          const p = handlePos(selection, h);
          return (
            <span
              key={h}
              className="pointer-events-none absolute h-2 w-2 rounded-full"
              style={{
                left: p.x - 4,
                top: p.y - 4,
                background: SCREENSHOT_OVERLAY.edge,
                boxShadow: `0 0 0 1px ${SCREENSHOT_OVERLAY.edgeOuter}`,
              }}
            />
          );
        })}

      {/* Dashed selection box for selected existing annotation */}
      {activeSelectedAnn &&
        (() => {
          const b = annotationBounds(activeSelectedAnn);
          return (
            <div
              className="pointer-events-none absolute"
              style={{
                left: b.x - 4,
                top: b.y - 4,
                width: b.w + 8,
                height: b.h + 8,
                outline: `1px dashed ${SCREENSHOT_OVERLAY.edge}`,
                boxShadow: `0 0 0 1px ${SCREENSHOT_OVERLAY.edgeOuter}`,
              }}
            />
          );
        })()}

      {/* Compact Deep Graphite physical dimension badge (GPU-translated, no backdrop-blur) */}
      {snapshot && sizeLabel && highlight && (
        <div
          className={`pointer-events-none absolute top-0 left-0 rounded-lg border px-2 py-0.5 font-mono text-[11px] font-medium tabular-nums ${pillSurfaceClass}`}
          style={{
            transform: `translate3d(${Math.max(8, Math.min(highlight.x, viewport.w - 120))}px, ${sizeLabelTop}px, 0)`,
            willChange: "transform",
          }}
        >
          {sizeLabel}
        </div>
      )}

      {/* Minimal top instruction bar */}
      {frameReady && snapshot && activeDisplay && (!selection || activeMode === "color") && !drag && (
        <div
          style={{ left: viewport.w / 2, top: 24 }}
          className="pointer-events-none absolute -translate-x-1/2 rounded-full border border-white/10 bg-[#181818]/94 px-4 py-1.5 text-[12px] whitespace-nowrap text-white/65 shadow-[0_10px_26px_-6px_rgba(0,0,0,0.55)]"
        >
          {activeMode === "color"
            ? "移动放大镜取色 · 点击复制 HEX · Shift+点击复制 RGB · Esc 退出"
            : activeMode === "ocr"
              ? "拖拽框选或单击窗口识字 · 滚轮切换层级 · 空格全屏 · Esc 退出"
              : activeMode === "qr"
                ? "拖拽框选或单击窗口扫码 · 滚轮切换层级 · 空格全屏 · Esc 退出"
                : lastRegion
                  ? "拖拽框选或单击窗口 · 滚轮切换层级 · R 重复上次区域 · 空格全屏 · Esc 退出"
                  : "拖拽框选或单击窗口 · 滚轮切换层级 · 空格全屏 · Esc 退出"}
        </div>
      )}

      {/* Transient micro-toast (e.g. C key color copy without dismissing) */}
      {statusText && (
        <div
          role="status"
          aria-live="polite"
          className={`pointer-events-none absolute bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] leading-[1.35] ${pillSurfaceClass}`}
        >
          <span className="h-1.5 w-1.5 shrink-0 rounded-full bg-[#417CDD]" />
          <span className="whitespace-nowrap">{statusText}</span>
        </div>
      )}

      {/* Borderless WYSIWYG inline text editor */}
      {editing && editingBounds && (
        <textarea
          ref={textAreaRef}
          value={editing.text}
          spellCheck={false}
          onChange={(e) => setEditing({ ...editing, text: e.target.value })}
          onPointerDown={(e) => e.stopPropagation()}
          onContextMenu={(e) => {
            e.preventDefault();
            e.stopPropagation();
            setEditing(null);
          }}
          className="absolute z-20 resize-none overflow-hidden border-0 bg-transparent p-0 outline-none focus:shadow-none"
          style={{
            left: editing.at.x,
            top: editing.at.y,
            width: Math.max(24, editingBounds.w + TEXT_SIZES[editing.size]),
            height: editingBounds.h,
            font: textFont(editing.size),
            lineHeight: TEXT_LINE_HEIGHT,
            color: editing.color,
            caretColor: editing.color,
            outline: `1px dashed ${SCREENSHOT_OVERLAY.edge}`,
            outlineOffset: 3,
            boxShadow: "none",
          }}
        />
      )}

      {/* Floating Cindy Charcoal ScreenshotToolbar + right-aligned StyleBar */}
      {toolbarPlacement && (
        <div
          className={`absolute z-20 flex flex-col items-end gap-2 ${
            toolbarPlacement.flipAbove ? "flex-col-reverse" : ""
          }`}
          style={toolbarPlacement.style}
          onPointerEnter={() => setOverToolbar(true)}
          onPointerLeave={() => setOverToolbar(false)}
        >
          <div
            ref={toolbarRef}
            className={`pointer-events-auto relative flex items-center gap-0.5 rounded-full border p-1 ${surfaceClass}`}
            onPointerDown={(e) => e.stopPropagation()}
            onContextMenu={(e) => e.stopPropagation()}
            onDoubleClick={(e) => e.stopPropagation()}
            onWheel={(e) => e.stopPropagation()}
          >
            {OVERLAY_TOOLS.map((t) => {
              const Icon = t.icon;
              const active = tool === t.id;
              return (
                <ToolbarIconButton
                  key={t.id}
                  placeBelow={toolbarPlacement.tooltipBelow}
                  label={`${t.label} (${t.key})`}
                  active={active}
                  onClick={() => {
                    commitEditing();
                    setSelectedAnnId(null);
                    setTool((cur) => (cur === t.id ? null : t.id));
                  }}
                >
                  <Icon
                    className="h-[15px] w-[15px]"
                    strokeWidth={t.id === "step" ? 2 : 1.75}
                  />
                </ToolbarIconButton>
              );
            })}

            <ToolbarDivider />

            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label={`撤销 (${modLabel}Z)`}
              disabled={undoStack.length === 0}
              onClick={undo}
            >
              <Undo2 className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>
            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label={`重做 (${modLabel}⇧Z)`}
              disabled={redoStack.length === 0}
              onClick={redo}
            >
              <Redo2 className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>

            <ToolbarDivider />

            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label="OCR 识字 (O)"
              onClick={() => void runAction("ocr")}
            >
              <ScanText className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>
            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label="识别二维码 (Q)"
              onClick={() => void runAction("qr")}
            >
              <QrCode className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>

            <ToolbarDivider />

            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label={`钉在屏幕上 (${modLabel}T)`}
              onClick={() => void runAction("pin")}
            >
              <Pin className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>
            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label={`保存图片 (${modLabel}S)`}
              onClick={() => void runAction("save")}
            >
              <Download className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>

            <ToolbarDivider />

            <ToolbarIconButton
              placeBelow={toolbarPlacement.tooltipBelow}
              label="取消 (Esc)"
              onClick={() => void closeOverlay(true)}
            >
              <X className="h-[15px] w-[15px]" strokeWidth={1.75} />
            </ToolbarIconButton>

            <CssTooltip
              label="复制到剪贴板 (Enter)"
              placeBelow={toolbarPlacement.tooltipBelow}
            >
              <button
                type="button"
                aria-label="复制到剪贴板"
                onMouseDown={(e) => e.preventDefault()}
                onClick={() => void runAction("copy")}
                className="ml-1 inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full border-none bg-[#417CDD] text-white outline-none transition-colors hover:bg-[#5289E3] active:bg-[#356CC7] focus-visible:ring-2 focus-visible:ring-[#417CDD]"
              >
                <Check className="h-4 w-4" strokeWidth={2.2} />
              </button>
            </CssTooltip>
          </div>

          {styleTool && activeStyle && (
            <div
              className={`pointer-events-auto flex items-center gap-1 rounded-full border p-1 ${surfaceClass}`}
              onPointerDown={(e) => e.stopPropagation()}
              onContextMenu={(e) => e.stopPropagation()}
              onWheel={(e) => e.stopPropagation()}
            >
              {([0, 1, 2] as const).map((value) => (
                <ToolbarIconButton
                  key={value}
                  placeBelow={toolbarPlacement.tooltipBelow && toolbarPlacement.flipAbove}
                  label={SIZE_LABELS[sizeKey][value]}
                  active={activeStyle.size === value}
                  onClick={() => applyStyle({ size: value })}
                >
                  <span
                    className="rounded-full bg-current"
                    style={{ width: 4 + value * 3, height: 4 + value * 3 }}
                  />
                </ToolbarIconButton>
              ))}
              {showStyleColors && <ToolbarDivider />}
              {showStyleColors &&
                DEVOO_ANNOTATION_COLORS.map((c) => (
                  <CssTooltip
                    key={c.hex}
                    label={c.label}
                    placeBelow={toolbarPlacement.tooltipBelow && toolbarPlacement.flipAbove}
                  >
                    <button
                      type="button"
                      aria-label={c.label}
                      aria-pressed={activeStyle.color === c.hex || undefined}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => applyStyle({ color: c.hex })}
                      className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#417CDD] ${
                        activeStyle.color === c.hex
                          ? "bg-[#417CDD]/24 ring-1 ring-[#417CDD]/60"
                          : "bg-transparent hover:bg-white/[0.08]"
                      }`}
                    >
                      <span
                        className="h-4 w-4 rounded-full border border-white/25"
                        style={{ background: c.hex }}
                      />
                    </button>
                  </CssTooltip>
                ))}
            </div>
          )}
        </div>
      )}

      {/* Edge-to-edge 15×15×8 pixel magnifier */}
      <MagnifierTracker
        ref={magnifierRef}
        active={showMagnifier}
        colorMode={activeMode === "color"}
        frame={frameCanvasRef.current}
        frameVersion={frameVersion}
        viewport={viewport}
        scaleFactor={scale}
      />
    </div>
  );
}
