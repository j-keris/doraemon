import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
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
import { api, copyImageDataUrl, copyText, isTauri, pickSavePath } from "@/lib/tauri";
import type { CaptureRect, CaptureSnapshot, DetectedWindow, ToolId } from "@/types/tools";
import {
  ANNOTATION_COLORS,
  clearCanvasSurface,
  drawAnnotation,
  drawAnnotations,
  isMeaningfulAnnotation,
  nextAnnotationId,
  nextStepNumber,
  normalizeRect,
  nudgeSelectionRect,
  renderCommittedLayer,
  type Annotation,
  type DrawableTool,
  type Point,
  type Rect,
} from "@/tools/system/AnnotationCanvas";

type Handle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

const HANDLES: Handle[] = ["nw", "n", "ne", "e", "se", "s", "sw", "w"];
const HANDLE_CURSORS: Record<Handle, string> = {
  nw: "nwse-resize",
  n: "ns-resize",
  ne: "nesw-resize",
  e: "ew-resize",
  se: "nwse-resize",
  s: "ns-resize",
  sw: "nesw-resize",
  w: "ew-resize",
};

const LOUPE_GRID = 11; // 11x11 pixels
const LOUPE_CELL = 12; // px per magnified cell
const LOUPE_SIZE = LOUPE_GRID * LOUPE_CELL;
const CLICK_DRAG_THRESHOLD = 4;
const ELEMENT_CACHE_LIMIT = 120;
const AX_DEBOUNCE_MS = 45;
const TRACKPAD_GESTURE_GAP_MS = 140;
const WHEEL_STEP_THRESHOLD = 36;
const ARROW_KEYS = new Set(["ArrowUp", "ArrowDown", "ArrowLeft", "ArrowRight"]);

function rgbToHex(r: number, g: number, b: number): string {
  return (
    "#" +
    [r, g, b]
      .map((v) => Math.max(0, Math.min(255, v)).toString(16).padStart(2, "0"))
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
  if (w < 4 || h < 4) return null;
  return { x: x0, y: y0, w, h };
}

function mergeSnapCandidates(
  axRects: readonly CaptureRect[],
  win: DetectedWindow,
  vw: number,
  vh: number,
): Rect[] {
  const raw: Rect[] = [];
  for (const r of axRects) {
    const clamped = clampRectToViewport({ x: r.x, y: r.y, w: r.width, h: r.height }, vw, vh);
    if (clamped) raw.push(clamped);
  }
  const winRect = clampRectToViewport(
    { x: win.x, y: win.y, w: win.width, h: win.height },
    vw,
    vh,
  );
  if (winRect) raw.push(winRect);
  raw.sort((a, b) => a.w * a.h - b.w * b.h);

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
    title: "Cindy Swatches",
    x: Math.round(w * 0.14),
    y: Math.round(h * 0.54),
    width: Math.round(w * 0.38),
    height: Math.round(h * 0.2),
  };

  // Draw Safari window (back)
  ctx.fillStyle = "#f2f2ed";
  ctx.fillRect(win1.x, win1.y, win1.width, win1.height);
  ctx.fillStyle = "#eaeae4";
  ctx.fillRect(win1.x, win1.y, win1.width, 40);
  ctx.fillStyle = "#18181b";
  ctx.font = "600 18px -apple-system, sans-serif";
  ctx.fillText("Doraemon 浏览器预览画布（支持悬停吸附 / 滚轮切层级 / 放大镜）", win1.x + 24, win1.y + 92);
  ctx.fillStyle = "#52525b";
  ctx.font = "14px -apple-system, sans-serif";
  ctx.fillText("按 Alt 临时取消吸附 · 按 C 复制像素色值 · 方向键微调选区", win1.x + 24, win1.y + 124);

  // Draw Swatches card (inside Safari)
  ctx.fillStyle = "#fdfdf8";
  ctx.fillRect(win3.x, win3.y, win3.width, win3.height);
  const colors = ["#FF3B30", "#FF9500", "#FFCC00", "#34C759", "#417CDD", "#AF52DE"];
  const sw = Math.floor((win3.width - 40) / colors.length) - 8;
  colors.forEach((hex, i) => {
    ctx.fillStyle = hex;
    ctx.fillRect(win3.x + 20 + i * (sw + 8), win3.y + 24, sw, Math.max(36, win3.height - 48));
  });

  // Draw Terminal window (front)
  ctx.fillStyle = "#181818";
  ctx.fillRect(win2.x, win2.y, win2.width, win2.height);
  ctx.fillStyle = "#262626";
  ctx.fillRect(win2.x, win2.y, win2.width, 32);
  ctx.fillStyle = "#56b3a8";
  ctx.font = "13px monospace";
  ctx.fillText("$ pnpm tauri dev", win2.x + 18, win2.y + 66);
  ctx.fillStyle = "#e4e4e7";
  ctx.fillText("SECRET_KEY=sk-blur-demo-94f281a", win2.x + 18, win2.y + 96);
  ctx.fillText("✓ capture overlay pool ready", win2.x + 18, win2.y + 126);

  return {
    id: `demo-${Date.now()}`,
    dataUrl: c.toDataURL("image/png"),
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
    // Front-to-back z-order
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
  if (pt.y <= header.y + header.height) {
    out.push(header);
  } else if (
    pt.x >= body.x &&
    pt.x <= body.x + body.width &&
    pt.y >= body.y &&
    pt.y <= body.y + body.height
  ) {
    out.push(body);
  }
  return out;
}

function handlePos(rect: Rect, h: Handle): Point {
  return {
    x: h.includes("w") ? rect.x : h.includes("e") ? rect.x + rect.w : rect.x + rect.w / 2,
    y: h.includes("n") ? rect.y : h.includes("s") ? rect.y + rect.h : rect.y + rect.h / 2,
  };
}

function resizeRectByHandle(start: Rect, handle: Handle, pt: Point, vw: number, vh: number): Rect {
  let left = start.x;
  let right = start.x + start.w;
  let top = start.y;
  let bottom = start.y + start.h;
  const cx = Math.max(0, Math.min(vw, pt.x));
  const cy = Math.max(0, Math.min(vh, pt.y));
  if (handle.includes("w")) left = cx;
  if (handle.includes("e")) right = cx;
  if (handle.includes("n")) top = cy;
  if (handle.includes("s")) bottom = cy;
  return {
    x: Math.min(left, right),
    y: Math.min(top, bottom),
    w: Math.max(4, Math.abs(right - left)),
    h: Math.max(4, Math.abs(bottom - top)),
  };
}

const OVERLAY_TOOLS: Array<{
  id: DrawableTool;
  label: string;
  key: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "rect", label: "矩形", key: "R", icon: Square },
  { id: "ellipse", label: "椭圆", key: "E", icon: Circle },
  { id: "arrow", label: "箭头", key: "A", icon: ArrowUpRight },
  { id: "line", label: "直线", key: "L", icon: Minus },
  { id: "pen", label: "画笔", key: "P", icon: Pencil },
  { id: "highlighter", label: "高亮笔", key: "H", icon: Highlighter },
  { id: "text", label: "文字", key: "T", icon: Type },
  { id: "mosaic", label: "马赛克", key: "M", icon: Grid2x2 },
  { id: "blur", label: "高斯模糊", key: "B", icon: Droplet },
  { id: "step", label: "序号", key: "N", icon: ListOrdered },
];

type DragMode =
  | { kind: "create"; anchor: Point; moved: boolean; snapTarget: Rect | null }
  | { kind: "move"; start: Rect; origin: Point }
  | { kind: "resize"; start: Rect; handle: Handle }
  | { kind: "draw" };

interface HoverSnapState {
  windowId: number;
  owner: string;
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
  const resolvedLabel = displayLabel || "capture-0";

  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const annCanvasRef = useRef<HTMLCanvasElement>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement>(null);
  const frameDataRef = useRef<ImageData | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const elementCacheRef = useRef<Map<string, CaptureRect[]>>(new Map());
  const axTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const axSeqRef = useRef(0);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const wheelAccumRef = useRef(0);
  const wheelGestureRef = useRef({ lastTs: 0, stepped: false });
  const snapshotIdRef = useRef<string>("");

  const [snapshot, setSnapshot] = useState<CaptureSnapshot | null>(null);
  const [frameVersion, setFrameVersion] = useState(0);
  const [activeMode, setActiveMode] = useState(mode);
  const [viewport, setViewport] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [cursor, setCursor] = useState<Point>({
    x: Math.round(window.innerWidth / 2),
    y: Math.round(window.innerHeight / 2),
  });
  const cursorRef = useRef<Point>(cursor);
  cursorRef.current = cursor;
  const [pointerSeen, setPointerSeen] = useState(false);
  const [pixelInfo, setPixelInfo] = useState({ r: 0, g: 0, b: 0, px: 0, py: 0 });
  const [selection, setSelection] = useState<Rect | null>(null);
  const [hoverSnap, setHoverSnap] = useState<HoverSnapState | null>(null);
  const [altPressed, setAltPressed] = useState(false);
  const [drag, setDrag] = useState<DragMode | null>(null);
  const [busy, setBusy] = useState(false);
  const [statusText, setStatusText] = useState<string | null>(null);

  // Inline annotation state (screenshot mode)
  const [tool, setTool] = useState<DrawableTool | null>(null);
  const [color, setColor] = useState<string>("#FF3B30");
  const [size, setSize] = useState<number>(1);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [undoStack, setUndoStack] = useState<Annotation[][]>([]);
  const [redoStack, setRedoStack] = useState<Annotation[][]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [editingText, setEditingText] = useState<{ at: Point; value: string } | null>(null);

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

  const resetOverlay = useCallback(
    (clearCache = false) => {
      clearPendingAx();
      setSelection(null);
      setHoverSnap(null);
      setAltPressed(false);
      setDrag(null);
      setTool(null);
      setAnnotations([]);
      setUndoStack([]);
      setRedoStack([]);
      setDraft(null);
      setEditingText(null);
      setBusy(false);
      setStatusText(null);
      wheelAccumRef.current = 0;
      wheelGestureRef.current = { lastTs: 0, stepped: false };
      if (clearCache) {
        elementCacheRef.current.clear();
      }
    },
    [clearPendingAx],
  );

  const releaseCanvases = useCallback(() => {
    frameDataRef.current = null;
    clearCanvasSurface(frameCanvasRef.current);
    clearCanvasSurface(committedCanvasRef.current);
    clearCanvasSurface(annCanvasRef.current);
    clearCanvasSurface(loupeCanvasRef.current);
  }, []);

  const closeOverlay = useCallback(
    async (restoreMain = true) => {
      if (!isTauri()) {
        flashStatus("已取消（浏览器预览模式）");
        return;
      }
      try {
        await api.closeAllCaptureWindows(restoreMain);
      } catch {
        await api.closeWindowByLabel(resolvedLabel).catch(() => {});
      }
    },
    [flashStatus, resolvedLabel],
  );

  // Cleanup timers & offscreen buffers on unmount
  useEffect(() => {
    return () => {
      clearPendingAx();
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
      releaseCanvases();
      committedCanvasRef.current = null;
    };
  }, [clearPendingAx, releaseCanvases]);

  // Track viewport resize
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Track Alt key to temporarily disable window/element snapping
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltPressed(true);
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.key === "Alt") setAltPressed(false);
    };
    const onBlur = () => setAltPressed(false);
    window.addEventListener("keydown", onKeyDown);
    window.addEventListener("keyup", onKeyUp);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown);
      window.removeEventListener("keyup", onKeyUp);
      window.removeEventListener("blur", onBlur);
    };
  }, []);

  // Multi-display & pooled overlay lifecycle
  useEffect(() => {
    let disposed = false;
    let unlistenReady: (() => void) | undefined;
    let unlistenCleared: (() => void) | undefined;

    const applyIncomingSnapshot = (snap: CaptureSnapshot) => {
      if (disposed) return;
      if (snap.displayLabel && resolvedLabel && snap.displayLabel !== resolvedLabel) {
        return;
      }
      snapshotIdRef.current = snap.id;
      resetOverlay(true);
      setPointerSeen(false);
      setSnapshot(snap);
      if (
        snap.mode === "screenshot" ||
        snap.mode === "color" ||
        snap.mode === "ocr" ||
        snap.mode === "qr"
      ) {
        setActiveMode(snap.mode);
      }
    };

    if (isTauri()) {
      void api
        .getCaptureSnapshot(resolvedLabel)
        .then((snap) => {
          if (snap) applyIncomingSnapshot(snap);
        })
        .catch(() => {});

      void import("@tauri-apps/api/event")
        .then(({ listen }) => {
          void listen<CaptureSnapshot>("doraemon://capture-ready", (e) => {
            if (e.payload) applyIncomingSnapshot(e.payload);
          })
            .then((fn) => {
              if (disposed) fn();
              else unlistenReady = fn;
            })
            .catch(() => {});

          void listen("doraemon://capture-cleared", () => {
            if (disposed) return;
            snapshotIdRef.current = "";
            resetOverlay(true);
            setPointerSeen(false);
            setSnapshot(null);
            releaseCanvases();
          })
            .then((fn) => {
              if (disposed) fn();
              else unlistenCleared = fn;
            })
            .catch(() => {});
        })
        .catch(() => {});
    } else {
      const demo = makeBrowserDemoSnapshot(resolvedLabel);
      snapshotIdRef.current = demo.id;
      setSnapshot({ ...demo, mode });
      setActiveMode(mode);
    }

    return () => {
      disposed = true;
      unlistenReady?.();
      unlistenCleared?.();
    };
  }, [mode, releaseCanvases, resetOverlay, resolvedLabel]);

  // Draw snapshot image into backing frame canvas
  useEffect(() => {
    if (!snapshot?.dataUrl) {
      frameDataRef.current = null;
      clearCanvasSurface(frameCanvasRef.current);
      return;
    }
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
      const canvas = frameCanvasRef.current;
      if (!canvas) return;
      canvas.width = img.naturalWidth;
      canvas.height = img.naturalHeight;
      const ctx = canvas.getContext("2d", { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(img, 0, 0);
      try {
        frameDataRef.current = ctx.getImageData(0, 0, canvas.width, canvas.height);
      } catch {
        frameDataRef.current = null;
      }
      setFrameVersion((v) => v + 1);
    };
    img.src = snapshot.dataUrl;
    return () => {
      cancelled = true;
    };
  }, [snapshot?.dataUrl]);

  const showLoupe = Boolean(
    snapshot &&
      !editingText &&
      (pointerSeen || activeMode === "color") &&
      (activeMode === "color" ||
        (!selection && !drag) ||
        drag?.kind === "create" ||
        drag?.kind === "resize"),
  );

  // Update pixel magnifier loupe & live RGB/coords readout
  const updateLoupe = useCallback(
    (pt: Point) => {
      const frame = frameCanvasRef.current;
      const data = frameDataRef.current;
      if (!frame || !frame.width || !frame.height || viewport.w <= 0 || viewport.h <= 0) return;

      const fx = Math.min(
        frame.width - 1,
        Math.max(0, Math.floor((pt.x / viewport.w) * frame.width)),
      );
      const fy = Math.min(
        frame.height - 1,
        Math.max(0, Math.floor((pt.y / viewport.h) * frame.height)),
      );
      if (data) {
        const idx = (fy * data.width + fx) * 4;
        setPixelInfo({
          r: data.data[idx],
          g: data.data[idx + 1],
          b: data.data[idx + 2],
          px: fx,
          py: fy,
        });
      }

      const loupe = loupeCanvasRef.current;
      if (!loupe) return;
      if (loupe.width !== LOUPE_SIZE || loupe.height !== LOUPE_SIZE) {
        loupe.width = LOUPE_SIZE;
        loupe.height = LOUPE_SIZE;
      }
      const lctx = loupe.getContext("2d");
      if (!lctx) return;
      const half = Math.floor(LOUPE_GRID / 2);
      lctx.fillStyle = "#111111";
      lctx.fillRect(0, 0, LOUPE_SIZE, LOUPE_SIZE);
      lctx.imageSmoothingEnabled = false;
      lctx.drawImage(
        frame,
        fx - half,
        fy - half,
        LOUPE_GRID,
        LOUPE_GRID,
        0,
        0,
        LOUPE_SIZE,
        LOUPE_SIZE,
      );

      // Subtle pixel grid
      lctx.strokeStyle = "rgba(255,255,255,0.16)";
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

      // Crosshair guides through center row/col
      const centerPos = half * LOUPE_CELL;
      lctx.fillStyle = "rgba(65,124,221,0.16)";
      lctx.fillRect(centerPos, 0, LOUPE_CELL, centerPos);
      lctx.fillRect(centerPos, centerPos + LOUPE_CELL, LOUPE_CELL, LOUPE_SIZE - centerPos - LOUPE_CELL);
      lctx.fillRect(0, centerPos, centerPos, LOUPE_CELL);
      lctx.fillRect(centerPos + LOUPE_CELL, centerPos, LOUPE_SIZE - centerPos - LOUPE_CELL, LOUPE_CELL);

      // Highlight center pixel
      lctx.strokeStyle = "#000000";
      lctx.lineWidth = 2.5;
      lctx.strokeRect(centerPos, centerPos, LOUPE_CELL, LOUPE_CELL);
      lctx.strokeStyle = "#FFFFFF";
      lctx.lineWidth = 1.25;
      lctx.strokeRect(centerPos, centerPos, LOUPE_CELL, LOUPE_CELL);
    },
    [viewport.h, viewport.w],
  );

  useEffect(() => {
    if (showLoupe) {
      updateLoupe(cursor);
    }
  }, [cursor, frameVersion, showLoupe, updateLoupe]);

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
      if (!win) {
        clearPendingAx();
        setHoverSnap(null);
        return;
      }

      const cacheKey = `${win.pid}:${Math.round(pt.x / 4)}:${Math.round(pt.y / 4)}`;
      const cached = elementCacheRef.current.get(cacheKey);
      const applyCandidates = (axRects: readonly CaptureRect[]) => {
        const candidates = mergeSnapCandidates(axRects, win, viewport.w, viewport.h);
        if (candidates.length === 0) {
          setHoverSnap(null);
          return;
        }
        setHoverSnap((prev) => {
          if (prev && prev.windowId === win.id) {
            const prevRect = prev.candidates[prev.level];
            const preservedIdx = prevRect
              ? candidates.findIndex((c) => sameRectApprox(c, prevRect, 2))
              : -1;
            const sameList =
              prev.candidates.length === candidates.length &&
              prev.candidates.every((c, idx) => sameRectApprox(c, candidates[idx], 1));
            if (sameList) return prev;
            return {
              windowId: win.id,
              owner: win.owner || win.title || "窗口",
              candidates,
              level: preservedIdx >= 0 ? preservedIdx : 0,
            };
          }
          return {
            windowId: win.id,
            owner: win.owner || win.title || "窗口",
            candidates,
            level: 0,
          };
        });
      };

      if (cached) {
        clearPendingAx();
        applyCandidates(cached);
        return;
      }

      // Immediately highlight enclosing window while AX inspection runs
      applyCandidates([]);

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

  // Hide snap overlay cleanly when Alt toggles or a selection begins; re-snap when released
  useEffect(() => {
    if (altPressed || selection || drag || activeMode === "color") {
      clearPendingAx();
      if (altPressed || selection || activeMode === "color") setHoverSnap(null);
    } else if (pointerSeen && snapshot) {
      updateHoverSnap(cursorRef.current);
    }
  }, [activeMode, altPressed, clearPendingAx, drag, pointerSeen, selection, snapshot, updateHoverSnap]);

  // Rebuild offscreen committed annotation cache ONLY when committed annotations, frame, or viewport change
  useEffect(() => {
    const frame = frameCanvasRef.current;
    if (!frame || !frame.width || !frame.height || !snapshot || viewport.w <= 0 || viewport.h <= 0) {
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
      annotations,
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
  }, [annotations, frameVersion, snapshot, viewport.h, viewport.w]);

  // Fast composite of annotation display layer: blit committed cache + single live draft
  useEffect(() => {
    const annCanvas = annCanvasRef.current;
    const frame = frameCanvasRef.current;
    if (!annCanvas || !frame || !frame.width || !snapshot || viewport.w <= 0 || viewport.h <= 0) {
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
    if (!selection || (annotations.length === 0 && !draft)) return;

    ctx.save();
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.beginPath();
    ctx.rect(selection.x, selection.y, selection.w, selection.h);
    ctx.clip();

    const cache = committedCanvasRef.current;
    if (cache && cache.width === tw && cache.height === th && annotations.length > 0) {
      ctx.save();
      ctx.setTransform(1, 0, 0, 1, 0, 0);
      ctx.drawImage(cache, 0, 0);
      ctx.restore();
    } else if (annotations.length > 0) {
      drawAnnotations(ctx, annotations, frame, 1, frame.width / viewport.w, frame.height / viewport.h);
    }

    if (draft) {
      drawAnnotation(ctx, draft, frame, 1, frame.width / viewport.w, frame.height / viewport.h);
    }
    ctx.restore();
  }, [annotations, draft, frameVersion, selection, snapshot, viewport.h, viewport.w]);

  useEffect(() => {
    if (editingText) requestAnimationFrame(() => textAreaRef.current?.focus());
  }, [editingText]);

  const commitAnnotations = useCallback((next: Annotation[]) => {
    setAnnotations((prev) => {
      setUndoStack((u) => [...u.slice(-49), prev]);
      setRedoStack([]);
      return next;
    });
  }, []);

  const commitText = useCallback((): Annotation[] => {
    if (!editingText) return annotations;
    const value = editingText.value.replace(/\s+$/, "");
    const at = editingText.at;
    setEditingText(null);
    if (!value) return annotations;
    const next: Annotation[] = [
      ...annotations,
      { id: nextAnnotationId(), kind: "text", at, text: value, color, size },
    ];
    commitAnnotations(next);
    return next;
  }, [annotations, color, commitAnnotations, editingText, size]);

  const undo = useCallback(() => {
    if (undoStack.length === 0) return;
    setRedoStack((r) => [...r, annotations]);
    setAnnotations(undoStack[undoStack.length - 1]);
    setUndoStack((u) => u.slice(0, -1));
  }, [annotations, undoStack]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    setUndoStack((u) => [...u, annotations]);
    setAnnotations(redoStack[redoStack.length - 1]);
    setRedoStack((r) => r.slice(0, -1));
  }, [annotations, redoStack]);

  // Crop selected region (+ inline annotations) at full native display resolution
  const cropSelectionDataUrl = useCallback(
    (rect: Rect, list: Annotation[]): { dataUrl: string; width: number; height: number } | null => {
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
      const ctx = out.getContext("2d");
      if (!ctx) return null;
      ctx.drawImage(frame, sx, sy, sw, sh, 0, 0, sw, sh);
      if (list.length > 0) {
        ctx.save();
        ctx.setTransform(rx, 0, 0, ry, -rect.x * rx, -rect.y * ry);
        drawAnnotations(ctx, list, frame, 1, rx, ry);
        ctx.restore();
      }
      return { dataUrl: out.toDataURL("image/png"), width: sw, height: sh };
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
      if (!rect || rect.w < 4 || rect.h < 4 || busy) return;
      const list = commitText();
      const cropped = cropSelectionDataUrl(rect, list);
      if (!cropped) return;
      setBusy(true);
      try {
        if (action === "copy") {
          await copyImageDataUrl(cropped.dataUrl);
          await closeOverlay(true);
        } else if (action === "save") {
          if (isTauri()) {
            const path = await pickSavePath({
              title: "保存截图",
              defaultPath: `doraemon-${Date.now()}.png`,
              filters: [{ name: "PNG 图片", extensions: ["png"] }],
            });
            if (!path) {
              setBusy(false);
              return;
            }
            await api.saveDataUrlImage(cropped.dataUrl, path);
            await closeOverlay(true);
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
    [busy, closeOverlay, commitText, cropSelectionDataUrl, emitHandoffAndOpen, flashStatus, selection],
  );

  const copyCurrentPixelColor = useCallback(
    async (opts: { asRgb?: boolean; dismiss: boolean }) => {
      if (busy) return;
      const hex = rgbToHex(pixelInfo.r, pixelInfo.g, pixelInfo.b);
      const rgb = `rgb(${pixelInfo.r}, ${pixelInfo.g}, ${pixelInfo.b})`;
      const value = opts.asRgb ? rgb : hex;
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
    [busy, closeOverlay, flashStatus, pixelInfo],
  );

  const commitSelectionRect = useCallback(
    (rect: Rect) => {
      setHoverSnap(null);
      setSelection(rect);
      if (activeMode === "ocr") {
        void runAction("ocr", rect);
      } else if (activeMode === "qr") {
        void runAction("qr", rect);
      }
    },
    [activeMode, runAction],
  );

  const activeSnapRect =
    !selection && !drag && !altPressed && hoverSnap
      ? (hoverSnap.candidates[hoverSnap.level] ?? null)
      : null;

  // Global keyboard shortcuts inside overlay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "TEXTAREA" || target?.tagName === "INPUT") {
        if (e.key === "Escape") {
          e.preventDefault();
          setEditingText(null);
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          commitText();
        }
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        if (selection && activeMode === "screenshot" && !busy) {
          resetOverlay(false);
        } else {
          void closeOverlay(true);
        }
        return;
      }

      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();

      if (activeMode === "color") {
        if (e.key === "Enter" || (!mod && k === "c")) {
          e.preventDefault();
          void copyCurrentPixelColor({ asRgb: e.shiftKey, dismiss: true });
        }
        return;
      }

      // Quick pixel color copy with bare 'C' (without dismissing screenshot!)
      if (!mod && !e.altKey && k === "c") {
        e.preventDefault();
        void copyCurrentPixelColor({ asRgb: e.shiftKey, dismiss: false });
        return;
      }

      if (!selection) {
        if (e.key === "Enter" && activeSnapRect) {
          e.preventDefault();
          commitSelectionRect(activeSnapRect);
        } else if (e.key === " ") {
          e.preventDefault();
          commitSelectionRect({ x: 0, y: 0, w: viewport.w, h: viewport.h });
        }
        return;
      }

      // Arrow-key pixel nudge (plain / Shift=10px / Alt=resize right or bottom edge)
      if (ARROW_KEYS.has(e.key) && !mod) {
        e.preventDefault();
        const step = e.shiftKey ? 10 : 1 / (snapshot?.scaleFactor || 1);
        setSelection((cur) =>
          cur ? nudgeSelectionRect(cur, e.key, step, viewport, e.altKey) : cur,
        );
        return;
      }

      if (mod && k === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (mod && k === "y") {
        e.preventDefault();
        redo();
      } else if (e.key === "Enter" || (mod && k === "c")) {
        e.preventDefault();
        void runAction("copy");
      } else if (mod && k === "s") {
        e.preventDefault();
        void runAction("save");
      } else if (mod && k === "t") {
        e.preventDefault();
        void runAction("pin");
      } else if (!mod && !e.altKey && k === "o") {
        e.preventDefault();
        void runAction("ocr");
      } else if (!mod && !e.altKey && k === "q") {
        e.preventDefault();
        void runAction("qr");
      } else if (!mod && !e.altKey) {
        const hit = OVERLAY_TOOLS.find((t) => t.key.toLowerCase() === k);
        if (hit) {
          e.preventDefault();
          setTool((cur) => (cur === hit.id ? null : hit.id));
          if (hit.id === "highlighter" && color === "#FF3B30") setColor("#FFCC00");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [
    activeMode,
    activeSnapRect,
    busy,
    closeOverlay,
    color,
    commitSelectionRect,
    commitText,
    copyCurrentPixelColor,
    redo,
    resetOverlay,
    runAction,
    selection,
    snapshot?.scaleFactor,
    undo,
    viewport,
  ]);

  const handleWheel = (e: React.WheelEvent<HTMLDivElement>) => {
    if (activeMode === "color" || selection || drag || altPressed) return;
    if (!hoverSnap || hoverSnap.candidates.length <= 1) return;
    const isPrecise = e.deltaMode === 0 && Math.abs(e.deltaY) < 40;
    const gesture = wheelGestureRef.current;
    if (isPrecise) {
      if (e.timeStamp - gesture.lastTs > TRACKPAD_GESTURE_GAP_MS) {
        gesture.stepped = false;
        wheelAccumRef.current = 0;
      }
      gesture.lastTs = e.timeStamp;
      if (gesture.stepped) return;
    }
    wheelAccumRef.current += e.deltaY;
    if (Math.abs(wheelAccumRef.current) < WHEEL_STEP_THRESHOLD) return;
    // Scroll up expands to enclosing container/window, scroll down drills into tighter control
    const delta = wheelAccumRef.current < 0 ? 1 : -1;
    wheelAccumRef.current = 0;
    if (isPrecise) gesture.stepped = true;
    setHoverSnap((prev) =>
      prev
        ? {
            ...prev,
            level: Math.max(0, Math.min(prev.candidates.length - 1, prev.level + delta)),
          }
        : prev,
    );
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      e.preventDefault();
      if (selection) resetOverlay(false);
      else void closeOverlay(true);
      return;
    }
    if (e.button !== 0 || busy || !snapshot) return;
    const pt = { x: e.clientX, y: e.clientY };
    setPointerSeen(true);
    setCursor(pt);

    if (activeMode === "color") {
      updateLoupe(pt);
      void copyCurrentPixelColor({ asRgb: e.shiftKey, dismiss: true });
      return;
    }

    if (editingText) {
      commitText();
      return;
    }

    if (!selection) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag({
        kind: "create",
        anchor: pt,
        moved: false,
        snapTarget: !e.altKey ? activeSnapRect : null,
      });
      return;
    }

    const inside =
      pt.x >= selection.x &&
      pt.x <= selection.x + selection.w &&
      pt.y >= selection.y &&
      pt.y <= selection.y + selection.h;

    if (!inside) return;

    if (tool === "text") {
      setEditingText({ at: pt, value: "" });
      return;
    }
    if (tool === "step") {
      commitAnnotations([
        ...annotations,
        {
          id: nextAnnotationId(),
          kind: "step",
          at: pt,
          num: nextStepNumber(annotations),
          color,
          size,
        },
      ]);
      return;
    }
    e.currentTarget.setPointerCapture(e.pointerId);
    if (tool) {
      setDrag({ kind: "draw" });
      if (tool === "pen" || tool === "highlighter") {
        setDraft({ id: nextAnnotationId(), kind: tool, points: [pt], color, size });
      } else {
        setDraft({ id: nextAnnotationId(), kind: tool, from: pt, to: pt, color, size });
      }
      return;
    }
    setDrag({ kind: "move", start: selection, origin: pt });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const pt = {
      x: Math.max(0, Math.min(viewport.w, e.clientX)),
      y: Math.max(0, Math.min(viewport.h, e.clientY)),
    };
    setPointerSeen(true);
    setCursor(pt);

    if (activeMode === "color") {
      updateLoupe(pt);
      return;
    }

    if (!drag) {
      if (!selection) {
        updateHoverSnap(pt);
        updateLoupe(pt);
      }
      return;
    }

    if (drag.kind === "create") {
      const dist = Math.hypot(pt.x - drag.anchor.x, pt.y - drag.anchor.y);
      if (drag.moved || dist > CLICK_DRAG_THRESHOLD) {
        if (!drag.moved) {
          setDrag({ ...drag, moved: true });
          setHoverSnap(null);
        }
        setSelection(normalizeRect(drag.anchor, pt));
      }
      updateLoupe(pt);
    } else if (drag.kind === "move") {
      const dx = pt.x - drag.origin.x;
      const dy = pt.y - drag.origin.y;
      setSelection({
        x: Math.max(0, Math.min(viewport.w - drag.start.w, drag.start.x + dx)),
        y: Math.max(0, Math.min(viewport.h - drag.start.h, drag.start.y + dy)),
        w: drag.start.w,
        h: drag.start.h,
      });
    } else if (drag.kind === "resize") {
      setSelection(resizeRectByHandle(drag.start, drag.handle, pt, viewport.w, viewport.h));
      updateLoupe(pt);
    } else if (drag.kind === "draw" && draft) {
      if ("points" in draft) {
        setDraft({ ...draft, points: [...draft.points, pt] });
      } else if ("from" in draft) {
        setDraft({ ...draft, to: pt });
      }
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (!drag) return;
    const currentDrag = drag;
    setDrag(null);

    if (currentDrag.kind === "create") {
      if (!currentDrag.moved) {
        if (currentDrag.snapTarget) {
          commitSelectionRect(currentDrag.snapTarget);
        }
        return;
      }
      if (!selection || selection.w < 4 || selection.h < 4) {
        setSelection(null);
        return;
      }
      if (activeMode === "ocr") {
        void runAction("ocr", selection);
      } else if (activeMode === "qr") {
        void runAction("qr", selection);
      }
    } else if (currentDrag.kind === "draw" && draft) {
      if (isMeaningfulAnnotation(draft)) {
        commitAnnotations([...annotations, draft]);
      }
      setDraft(null);
    }
  };

  const isSelected = Boolean(
    selection && selection.w >= 4 && selection.h >= 4 && drag?.kind !== "create",
  );
  const hex = rgbToHex(pixelInfo.r, pixelInfo.g, pixelInfo.b);
  const rgb = `rgb(${pixelInfo.r}, ${pixelInfo.g}, ${pixelInfo.b})`;
  const hsl = rgbToHsl(pixelInfo.r, pixelInfo.g, pixelInfo.b);

  // Auto-flipping magnifier loupe position so it never clips off-screen edges
  const loupePos = useMemo(() => {
    const boxW = LOUPE_SIZE + 18;
    const boxH = activeMode === "color" ? LOUPE_SIZE + 94 : LOUPE_SIZE + 86;
    const offset = 22;
    const left =
      cursor.x + offset + boxW > viewport.w ? cursor.x - offset - boxW : cursor.x + offset;
    const top =
      cursor.y + offset + boxH > viewport.h ? cursor.y - offset - boxH : cursor.y + offset;
    return { left: Math.max(8, left), top: Math.max(8, top) };
  }, [activeMode, cursor.x, cursor.y, viewport.h, viewport.w]);

  // Smart floating toolbar position anchored to selection
  const toolbarPos = useMemo(() => {
    if (!selection) return { left: 16, top: 16, flipStyleAbove: false };
    const estW = 640;
    const estH = tool ? 90 : 44;
    const left = Math.max(12, Math.min(viewport.w - estW - 12, selection.x + selection.w - estW));
    const below = selection.y + selection.h + 10;
    if (below + estH <= viewport.h - 8) {
      return { left, top: below, flipStyleAbove: false };
    }
    const above = selection.y - estH - 10;
    if (above >= 8) {
      return { left, top: above, flipStyleAbove: true };
    }
    return { left, top: Math.max(12, selection.y + selection.h - estH - 12), flipStyleAbove: true };
  }, [selection, tool, viewport.h, viewport.w]);

  const rectToPhysicalDims = useCallback(
    (rect: Rect | null) => {
      if (!rect) return { w: 0, h: 0 };
      const f = frameCanvasRef.current;
      if (!f || !f.width || !viewport.w) {
        const sf = snapshot?.scaleFactor || 1;
        return { w: Math.round(rect.w * sf), h: Math.round(rect.h * sf) };
      }
      return {
        w: Math.round((rect.w / viewport.w) * f.width),
        h: Math.round((rect.h / viewport.h) * f.height),
      };
    },
    [snapshot?.scaleFactor, viewport.h, viewport.w],
  );

  const pixelDims = useMemo(() => rectToPhysicalDims(selection), [rectToPhysicalDims, selection]);
  const snapDims = useMemo(
    () => rectToPhysicalDims(activeSnapRect),
    [activeSnapRect, rectToPhysicalDims],
  );

  const maskHole = selection && selection.w > 0 && selection.h > 0 ? selection : activeSnapRect;
  const maskId = `doraemon-capture-mask-${resolvedLabel}`;
  const showToolbarColors = tool !== null && tool !== "mosaic" && tool !== "blur";

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onWheel={handleWheel}
      onDoubleClick={() => {
        if (activeMode === "screenshot" && isSelected && !tool) {
          void runAction("copy");
        }
      }}
      onContextMenu={(e) => e.preventDefault()}
      className="fixed inset-0 overflow-hidden bg-black select-none"
      style={{
        cursor:
          activeMode === "color"
            ? "crosshair"
            : !selection
              ? "crosshair"
              : tool === "text"
                ? "text"
                : tool
                  ? "crosshair"
                  : "default",
      }}
    >
      {/* Frozen screen snapshot */}
      <canvas
        ref={frameCanvasRef}
        className="pointer-events-none absolute inset-0 block h-full w-full"
      />

      {/* Composite annotation layer (committed offscreen cache + active draft) */}
      <canvas
        ref={annCanvasRef}
        className="pointer-events-none absolute inset-0 block h-full w-full"
      />

      {/* Dimmed mask around active selection or hovered snap candidate */}
      {activeMode !== "color" && snapshot && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full">
          <defs>
            <mask id={maskId}>
              <rect width="100%" height="100%" fill="white" />
              {maskHole && maskHole.w > 0 && maskHole.h > 0 && (
                <rect
                  x={maskHole.x}
                  y={maskHole.y}
                  width={maskHole.w}
                  height={maskHole.h}
                  fill="black"
                />
              )}
            </mask>
          </defs>
          <rect
            width="100%"
            height="100%"
            fill="rgba(0, 0, 0, 0.45)"
            mask={`url(#${maskId})`}
          />
        </svg>
      )}

      {/* Auto-snap window / UI element highlight */}
      {activeMode !== "color" && activeSnapRect && hoverSnap && (
        <>
          <div
            className="pointer-events-none absolute"
            style={{
              left: activeSnapRect.x,
              top: activeSnapRect.y,
              width: activeSnapRect.w,
              height: activeSnapRect.h,
              backgroundColor: "rgba(65, 124, 221, 0.10)",
              boxShadow: "inset 0 0 0 2px #417CDD, 0 0 0 1px rgba(0, 0, 0, 0.45)",
            }}
          />
          <div
            className="pointer-events-none absolute z-20 flex max-w-[calc(100vw-24px)] items-center gap-2 rounded-full border border-white/[0.12] bg-[#1F1F1F]/95 px-2.5 py-1 text-[11px] text-white/90 shadow-xl backdrop-blur-md"
            style={{
              left: Math.max(8, Math.min(viewport.w - 300, activeSnapRect.x)),
              top: activeSnapRect.y >= 34 ? activeSnapRect.y - 30 : activeSnapRect.y + 8,
            }}
          >
            <span className="max-w-[140px] truncate font-medium">{hoverSnap.owner}</span>
            <span className="font-mono text-white/70 tabular-nums">
              {snapDims.w} × {snapDims.h}
            </span>
            {hoverSnap.candidates.length > 1 && (
              <span className="rounded-full bg-[#417CDD]/25 px-1.5 py-0.2 font-mono text-[10px] text-[#9CC0FF] tabular-nums">
                滚轮 {hoverSnap.level + 1}/{hoverSnap.candidates.length}
              </span>
            )}
            <span className="text-[10px] text-white/48">Alt 取消吸附</span>
          </div>
        </>
      )}

      {/* Top instruction pill before selection */}
      {snapshot && (!selection || activeMode === "color") && (
        <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 rounded-full border border-white/[0.12] bg-[#1F1F1F]/92 px-4 py-1.5 text-[12px] whitespace-nowrap text-white/88 shadow-xl backdrop-blur-md">
          {activeMode === "color"
            ? "移动放大镜取色 · 点击复制 HEX · Shift+点击复制 RGB · Esc 取消"
            : activeMode === "ocr"
              ? "单击吸附窗口或拖拽框选识字区域 · 滚轮切层级 · Esc 取消"
              : activeMode === "qr"
                ? "单击吸附窗口或拖拽框选二维码 · 滚轮切层级 · Esc 取消"
                : "单击吸附窗口或拖拽框选 · 滚轮切层级 · C 复制色值 · Alt 自由选区 · Esc 取消"}
        </div>
      )}

      {/* Micro-toast status pill (e.g. C key color copy without dismissing) */}
      {statusText && (
        <div className="pointer-events-none absolute bottom-6 left-1/2 z-40 flex -translate-x-1/2 items-center gap-1.5 rounded-full border border-white/[0.14] bg-[#1F1F1F]/95 px-3.5 py-1.5 text-[12px] font-medium text-white shadow-2xl backdrop-blur-md">
          <span className="h-1.5 w-1.5 rounded-full bg-emerald-400" />
          <span>{statusText}</span>
        </div>
      )}

      {/* 11×11 Pixel Magnifier Loupe (all modes while hovering / creating / resizing) */}
      {showLoupe && (
        <div
          style={{ left: loupePos.left, top: loupePos.top }}
          className="pointer-events-none absolute z-30 flex flex-col overflow-hidden rounded-2xl border border-white/[0.14] bg-[#181818]/94 p-2 shadow-2xl backdrop-blur-md"
        >
          <canvas
            ref={loupeCanvasRef}
            width={LOUPE_SIZE}
            height={LOUPE_SIZE}
            className="block rounded-lg border border-white/15"
          />
          <div className="mt-2 flex items-center gap-2 px-0.5">
            <span
              className="h-7 w-7 shrink-0 rounded-md border border-white/25 shadow-inner"
              style={{ backgroundColor: hex }}
            />
            <div className="min-w-0 flex-1 font-mono text-[10px] leading-[1.3] text-white/90 tabular-nums">
              <div className="flex items-center justify-between gap-1.5">
                <span className="text-[11.5px] font-bold">{hex}</span>
                <span className="text-[9.5px] text-white/50">
                  {pixelInfo.px},{pixelInfo.py}
                </span>
              </div>
              <div className="truncate text-white/65">{rgb}</div>
              {activeMode === "color" ? (
                <div className="truncate text-white/48">{hsl}</div>
              ) : (
                <div className="truncate text-[9.5px] text-white/45">按 C 复制色值</div>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Selection border, dimension pill & 8 resize handles */}
      {activeMode !== "color" && selection && selection.w > 1 && selection.h > 1 && (
        <>
          <div
            className="pointer-events-none absolute"
            style={{
              left: selection.x,
              top: selection.y,
              width: selection.w,
              height: selection.h,
              boxShadow: "0 0 0 1px rgba(0,0,0,0.6), inset 0 0 0 1px #FFFFFF",
            }}
          />

          {/* Dimension pill */}
          <div
            className="pointer-events-none absolute z-20 flex items-center gap-1.5 rounded-full border border-white/[0.12] bg-[#1F1F1F]/92 px-2.5 py-0.5 font-mono text-[11px] font-medium text-white shadow-lg tabular-nums backdrop-blur-sm"
            style={{
              left: selection.x,
              top: selection.y >= 30 ? selection.y - 26 : selection.y + 6,
            }}
          >
            <span>
              {pixelDims.w} × {pixelDims.h}
            </span>
          </div>

          {/* 8 resize handles */}
          {activeMode === "screenshot" &&
            isSelected &&
            HANDLES.map((h) => {
              const p = handlePos(selection, h);
              return (
                <div
                  key={h}
                  onPointerDown={(e) => {
                    e.stopPropagation();
                    if (e.button !== 0) return;
                    (e.currentTarget.parentElement as HTMLElement)?.setPointerCapture?.(
                      e.pointerId,
                    );
                    setDrag({ kind: "resize", start: selection, handle: h });
                  }}
                  style={{
                    left: p.x - 5,
                    top: p.y - 5,
                    cursor: HANDLE_CURSORS[h],
                  }}
                  className="absolute z-20 h-2.5 w-2.5 rounded-full border border-zinc-900 bg-white shadow"
                />
              );
            })}
        </>
      )}

      {/* Inline text editor inside screenshot overlay */}
      {editingText && (
        <textarea
          ref={textAreaRef}
          value={editingText.value}
          onChange={(e) => setEditingText({ ...editingText, value: e.target.value })}
          onBlur={() => commitText()}
          onPointerDown={(e) => e.stopPropagation()}
          rows={1}
          placeholder="输入标注文字…"
          style={{ left: editingText.at.x, top: editingText.at.y, color }}
          className="absolute z-30 min-w-[120px] rounded-lg border border-white/40 bg-black/55 px-2 py-1 text-[16px] font-semibold shadow-lg backdrop-blur placeholder:text-white/50 focus:outline-none"
        />
      )}

      {/* Devoo Cindy Dark Floating Capsule Toolbar */}
      {activeMode === "screenshot" && isSelected && drag?.kind !== "move" && drag?.kind !== "resize" && (
        <div
          style={{ left: toolbarPos.left, top: toolbarPos.top }}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          onWheel={(e) => e.stopPropagation()}
          className={`absolute z-30 flex flex-col gap-1.5 ${
            toolbarPos.flipStyleAbove ? "flex-col-reverse" : ""
          }`}
        >
          <div className="flex items-center gap-0.5 rounded-full border border-white/[0.12] bg-[#1F1F1F]/95 px-1.5 py-1 text-white/75 shadow-2xl backdrop-blur-md">
            {OVERLAY_TOOLS.map((t) => {
              const Icon = t.icon;
              const active = tool === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  title={`${t.label} (${t.key})`}
                  aria-label={t.label}
                  aria-pressed={active}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => {
                    commitText();
                    setTool(active ? null : t.id);
                    if (t.id === "highlighter" && color === "#FF3B30") setColor("#FFCC00");
                  }}
                  className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors ${
                    active
                      ? "bg-white/[0.16] text-[#EEEEEE]"
                      : "hover:bg-white/[0.08] hover:text-white"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              );
            })}

            <span className="mx-1 h-4 w-px bg-white/[0.12]" />

            <button
              type="button"
              disabled={undoStack.length === 0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={undo}
              title="撤销 (⌘Z)"
              aria-label="撤销"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-white disabled:cursor-default disabled:opacity-30"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={redoStack.length === 0}
              onMouseDown={(e) => e.preventDefault()}
              onClick={redo}
              title="重做 (⌘⇧Z)"
              aria-label="重做"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-white disabled:cursor-default disabled:opacity-30"
            >
              <Redo2 className="h-3.5 w-3.5" />
            </button>

            <span className="mx-1 h-4 w-px bg-white/[0.12]" />

            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runAction("ocr")}
              title="OCR 识字 (O)"
              aria-label="OCR 识字"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              <ScanText className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runAction("qr")}
              title="识别二维码 (Q)"
              aria-label="识别二维码"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              <QrCode className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runAction("pin")}
              title="屏幕贴图 (⌘T)"
              aria-label="屏幕贴图"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              <Pin className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runAction("save")}
              title="保存 PNG (⌘S)"
              aria-label="保存 PNG"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-white"
            >
              <Download className="h-3.5 w-3.5" />
            </button>

            <span className="mx-1 h-4 w-px bg-white/[0.12]" />

            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void closeOverlay(true)}
              title="取消 (Esc)"
              aria-label="取消"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors hover:bg-white/[0.08] hover:text-rose-400"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onMouseDown={(e) => e.preventDefault()}
              onClick={() => void runAction("copy")}
              title="复制到剪贴板 (Enter)"
              aria-label="复制到剪贴板"
              className="ml-0.5 inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-[#EEEEEE] text-[#151515] transition-colors hover:bg-white"
            >
              <Check className="h-4 w-4" strokeWidth={2.4} />
            </button>
          </div>

          {/* Secondary style capsule when an annotation tool is active */}
          {tool && (
            <div className="flex w-fit items-center gap-1 rounded-full border border-white/[0.12] bg-[#1F1F1F]/95 px-2 py-1 text-white/75 shadow-xl backdrop-blur-md">
              {[0, 1, 2].map((s) => (
                <button
                  key={s}
                  type="button"
                  title={
                    tool === "mosaic" || tool === "blur"
                      ? s === 0
                        ? "弱强度"
                        : s === 1
                          ? "中强度"
                          : "强强度"
                      : tool === "text"
                        ? s === 0
                          ? "小字号"
                          : s === 1
                            ? "中字号"
                            : "大字号"
                        : s === 0
                          ? "细线条"
                          : s === 1
                            ? "中线条"
                            : "粗线条"
                  }
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => setSize(s)}
                  className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full transition-colors ${
                    size === s ? "bg-white/[0.18] text-white" : "hover:bg-white/[0.08]"
                  }`}
                >
                  <span
                    className="rounded-full bg-current"
                    style={{ width: 4 + s * 3, height: 4 + s * 3 }}
                  />
                </button>
              ))}
              {showToolbarColors && (
                <>
                  <span className="mx-1 h-3.5 w-px bg-white/[0.12]" />
                  {ANNOTATION_COLORS.map((c) => (
                    <button
                      key={c.hex}
                      type="button"
                      title={c.label}
                      aria-label={`颜色 ${c.label}`}
                      onMouseDown={(e) => e.preventDefault()}
                      onClick={() => setColor(c.hex)}
                      className={`inline-flex h-5.5 w-5.5 cursor-pointer items-center justify-center rounded-full transition ${
                        color === c.hex
                          ? "bg-white/15 ring-1 ring-white/40"
                          : "opacity-85 hover:opacity-100"
                      }`}
                    >
                      <span
                        className="h-3.5 w-3.5 rounded-full border border-white/30"
                        style={{ backgroundColor: c.hex }}
                      />
                    </button>
                  ))}
                </>
              )}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
