import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowUpRight,
  Check,
  Circle,
  Download,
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
import type { CaptureSnapshot, ToolId } from "@/types/tools";
import {
  ANNOTATION_COLORS,
  drawAnnotation,
  drawAnnotations,
  isMeaningfulAnnotation,
  nextAnnotationId,
  nextStepNumber,
  normalizeRect,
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

function makeBrowserDemoSnapshot(): CaptureSnapshot {
  const w = Math.max(800, window.innerWidth);
  const h = Math.max(500, window.innerHeight);
  const c = document.createElement("canvas");
  c.width = w;
  c.height = h;
  const ctx = c.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, "#1d4ed8");
  grad.addColorStop(0.45, "#0f766e");
  grad.addColorStop(1, "#7c3aed");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
  ctx.fillStyle = "rgba(255,255,255,0.14)";
  ctx.fillRect(w * 0.15, h * 0.2, w * 0.7, h * 0.55);
  ctx.fillStyle = "#ffffff";
  ctx.font = "600 26px -apple-system, sans-serif";
  ctx.fillText("Doraemon 浏览器预览画布（桌面端将显示实时屏幕快照）", w * 0.18, h * 0.34);
  const colors = ["#FF3B30", "#FF9500", "#FFCC00", "#34C759", "#007AFF", "#AF52DE"];
  colors.forEach((hex, i) => {
    ctx.fillStyle = hex;
    ctx.fillRect(w * 0.18 + i * 84, h * 0.44, 68, 68);
  });
  return { id: "demo", dataUrl: c.toDataURL("image/png"), width: w, height: h, path: "", mode: "demo" };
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
    w: Math.max(8, Math.abs(right - left)),
    h: Math.max(8, Math.abs(bottom - top)),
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
  { id: "step", label: "序号", key: "N", icon: ListOrdered },
];

type DragMode =
  | { kind: "select"; anchor: Point }
  | { kind: "move"; start: Rect; origin: Point }
  | { kind: "resize"; start: Rect; handle: Handle }
  | { kind: "draw" };

export default function CaptureOverlayWindow({
  mode,
}: {
  mode: "screenshot" | "color" | "ocr" | "qr";
}) {
  const frameCanvasRef = useRef<HTMLCanvasElement>(null);
  const annCanvasRef = useRef<HTMLCanvasElement>(null);
  const loupeCanvasRef = useRef<HTMLCanvasElement>(null);
  const frameDataRef = useRef<ImageData | null>(null);
  const textAreaRef = useRef<HTMLTextAreaElement>(null);

  const [snapshot, setSnapshot] = useState<CaptureSnapshot | null>(null);
  const [activeMode, setActiveMode] = useState(mode);
  const [viewport, setViewport] = useState({ w: window.innerWidth, h: window.innerHeight });
  const [cursor, setCursor] = useState<Point>({ x: window.innerWidth / 2, y: window.innerHeight / 2 });
  const [pixelColor, setPixelColor] = useState<{ r: number; g: number; b: number }>({ r: 0, g: 0, b: 0 });
  const [selection, setSelection] = useState<Rect | null>(null);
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

  const resetOverlay = useCallback(() => {
    setSelection(null);
    setDrag(null);
    setTool(null);
    setAnnotations([]);
    setUndoStack([]);
    setRedoStack([]);
    setDraft(null);
    setEditingText(null);
    setBusy(false);
    setStatusText(null);
  }, []);

  const closeOverlay = useCallback(async () => {
    if (!isTauri()) {
      setStatusText("已取消（浏览器预览模式）");
      return;
    }
    try {
      await api.closeWindowByLabel("capture");
    } catch {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().close().catch(() => {});
    }
  }, []);

  // Track viewport resize
  useEffect(() => {
    const onResize = () => setViewport({ w: window.innerWidth, h: window.innerHeight });
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);

  // Load initial snapshot + listen to capture-ready (StrictMode / unmount-safe)
  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;
    if (isTauri()) {
      void api
        .getLastCapture()
        .then((snap) => {
          if (disposed || !snap) return;
          setSnapshot(snap);
          if (snap.mode === "screenshot" || snap.mode === "color" || snap.mode === "ocr" || snap.mode === "qr") {
            setActiveMode(snap.mode);
          }
        })
        .catch(() => {});

      void import("@tauri-apps/api/event")
        .then(({ listen }) =>
          listen<CaptureSnapshot>("doraemon://capture-ready", (e) => {
            if (disposed || !e.payload) return;
            resetOverlay();
            setSnapshot(e.payload);
            const m = e.payload.mode;
            if (m === "screenshot" || m === "color" || m === "ocr" || m === "qr") {
              setActiveMode(m);
            }
          }),
        )
        .then((fn) => {
          if (disposed) fn();
          else unlisten = fn;
        })
        .catch(() => {});
    } else {
      setSnapshot(makeBrowserDemoSnapshot());
    }
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [resetOverlay]);

  // Draw snapshot image into backing frame canvas
  useEffect(() => {
    if (!snapshot?.dataUrl) return;
    const img = new Image();
    img.onload = () => {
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
    };
    img.src = snapshot.dataUrl;
  }, [snapshot]);

  // Update pixel magnifier loupe when in color mode
  const updateLoupe = useCallback(
    (pt: Point) => {
      const frame = frameCanvasRef.current;
      const loupe = loupeCanvasRef.current;
      const data = frameDataRef.current;
      if (!frame || !frame.width || !frame.height || viewport.w <= 0 || viewport.h <= 0) return;

      const fx = Math.min(frame.width - 1, Math.max(0, Math.floor((pt.x / viewport.w) * frame.width)));
      const fy = Math.min(frame.height - 1, Math.max(0, Math.floor((pt.y / viewport.h) * frame.height)));
      if (data) {
        const idx = (fy * data.width + fx) * 4;
        setPixelColor({ r: data.data[idx], g: data.data[idx + 1], b: data.data[idx + 2] });
      }
      if (!loupe) return;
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
      // Draw subtle grid lines
      lctx.strokeStyle = "rgba(255,255,255,0.18)";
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
      // Highlight center pixel
      const centerPos = half * LOUPE_CELL;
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
    if (activeMode === "color") {
      updateLoupe(cursor);
    }
  }, [activeMode, cursor, snapshot, updateLoupe]);

  // Repaint annotation overlay layer in viewport coords
  useEffect(() => {
    const annCanvas = annCanvasRef.current;
    const frame = frameCanvasRef.current;
    if (!annCanvas || !frame || !frame.width) return;
    const dpr = window.devicePixelRatio || 1;
    const tw = Math.round(viewport.w * dpr);
    const th = Math.round(viewport.h * dpr);
    if (annCanvas.width !== tw || annCanvas.height !== th) {
      annCanvas.width = tw;
      annCanvas.height = th;
    }
    const ctx = annCanvas.getContext("2d");
    if (!ctx) return;
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, viewport.w, viewport.h);
    if (!selection) return;
    ctx.save();
    ctx.beginPath();
    ctx.rect(selection.x, selection.y, selection.w, selection.h);
    ctx.clip();
    const rx = frame.width / viewport.w;
    const ry = frame.height / viewport.h;
    drawAnnotations(ctx, annotations, frame, 1, rx, ry);
    if (draft) drawAnnotation(ctx, draft, frame, 1, rx, ry);
    ctx.restore();
  }, [annotations, draft, selection, viewport.h, viewport.w]);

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

  // Crop selected region (+ inline annotations) at full snapshot resolution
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
        // Short delay ensures main window mounts listeners when reopened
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
          await closeOverlay();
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
            await closeOverlay();
          } else {
            const a = document.createElement("a");
            a.href = cropped.dataUrl;
            a.download = `doraemon-${Date.now()}.png`;
            a.click();
            setBusy(false);
          }
        } else if (action === "pin") {
          if (isTauri()) {
            await api.createPinWindow({
              imageDataUrl: cropped.dataUrl,
              title: "屏幕贴图",
              width: Math.round(rect.w),
              height: Math.round(rect.h),
            });
            await closeOverlay();
          } else {
            setStatusText("已生成贴图（桌面端会弹出悬浮窗）");
            setBusy(false);
          }
        } else if (action === "ocr") {
          await emitHandoffAndOpen("ocr", { imageDataUrl: cropped.dataUrl });
          await closeOverlay();
        } else if (action === "qr") {
          await emitHandoffAndOpen("qrcode", { imageDataUrl: cropped.dataUrl });
          await closeOverlay();
        }
      } catch (e) {
        setStatusText(`操作失败: ${String(e)}`);
        setBusy(false);
      }
    },
    [busy, closeOverlay, commitText, cropSelectionDataUrl, emitHandoffAndOpen, selection],
  );

  const pickCurrentColor = useCallback(
    async (asRgb = false) => {
      if (busy) return;
      setBusy(true);
      const hex = rgbToHex(pixelColor.r, pixelColor.g, pixelColor.b);
      const rgb = `rgb(${pixelColor.r}, ${pixelColor.g}, ${pixelColor.b})`;
      try {
        await copyText(asRgb ? rgb : hex);
        if (isTauri()) {
          await api.addColorHistory(hex).catch(() => {});
          const { emit } = await import("@tauri-apps/api/event");
          await emit("doraemon://handoff", { target: "color-picker", colorHex: hex }).catch(() => {});
        }
        await closeOverlay();
      } catch (e) {
        setStatusText(`复制颜色失败: ${String(e)}`);
        setBusy(false);
      }
    },
    [busy, closeOverlay, pixelColor],
  );

  // Global keyboard shortcuts inside overlay
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "TEXTAREA") {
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
          resetOverlay();
        } else {
          void closeOverlay();
        }
        return;
      }

      if (activeMode === "color") {
        if (e.key === "Enter" || e.key.toLowerCase() === "c") {
          e.preventDefault();
          void pickCurrentColor(e.shiftKey);
        }
        return;
      }

      if (!selection) return;
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (mod && k === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      } else if (e.key === "Enter" || (mod && k === "c")) {
        e.preventDefault();
        void runAction("copy");
      } else if (mod && k === "s") {
        e.preventDefault();
        void runAction("save");
      } else if (mod && k === "t") {
        e.preventDefault();
        void runAction("pin");
      } else if (!mod && k === "o") {
        e.preventDefault();
        void runAction("ocr");
      } else if (!mod && k === "q") {
        e.preventDefault();
        void runAction("qr");
      } else if (!mod && !e.altKey) {
        const hit = OVERLAY_TOOLS.find((t) => t.key.toLowerCase() === k);
        if (hit) {
          setTool((cur) => (cur === hit.id ? null : hit.id));
          if (hit.id === "highlighter" && color === "#FF3B30") setColor("#FFCC00");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [activeMode, busy, closeOverlay, color, commitText, pickCurrentColor, redo, resetOverlay, runAction, selection, undo]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button === 2) {
      e.preventDefault();
      if (selection) resetOverlay();
      else void closeOverlay();
      return;
    }
    if (e.button !== 0 || busy) return;
    const pt = { x: e.clientX, y: e.clientY };

    if (activeMode === "color") {
      updateLoupe(pt);
      void pickCurrentColor(e.shiftKey);
      return;
    }

    if (editingText) {
      commitText();
      return;
    }

    if (!selection) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDrag({ kind: "select", anchor: pt });
      setSelection({ x: pt.x, y: pt.y, w: 0, h: 0 });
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
    setCursor(pt);
    if (activeMode === "color") {
      updateLoupe(pt);
      return;
    }
    if (!drag) return;
    if (drag.kind === "select") {
      setSelection(normalizeRect(drag.anchor, pt));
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

    if (currentDrag.kind === "select") {
      if (!selection || selection.w < 6 || selection.h < 6) {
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

  const isSelected = Boolean(selection && selection.w >= 6 && selection.h >= 6 && drag?.kind !== "select");
  const hex = rgbToHex(pixelColor.r, pixelColor.g, pixelColor.b);
  const rgb = `rgb(${pixelColor.r}, ${pixelColor.g}, ${pixelColor.b})`;
  const hsl = rgbToHsl(pixelColor.r, pixelColor.g, pixelColor.b);

  // Smart loupe position avoiding screen edges
  const loupePos = useMemo(() => {
    const boxW = LOUPE_SIZE + 16;
    const boxH = LOUPE_SIZE + 84;
    const offset = 20;
    const left = cursor.x + offset + boxW > viewport.w ? cursor.x - offset - boxW : cursor.x + offset;
    const top = cursor.y + offset + boxH > viewport.h ? cursor.y - offset - boxH : cursor.y + offset;
    return { left: Math.max(8, left), top: Math.max(8, top) };
  }, [cursor.x, cursor.y, viewport.h, viewport.w]);

  // Smart floating toolbar position anchored to selection
  const toolbarPos = useMemo(() => {
    if (!selection) return { left: 16, top: 16, flipStyleAbove: false };
    const estW = 600;
    const estH = tool ? 86 : 44;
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

  const pixelDims = useMemo(() => {
    if (!selection) return { w: 0, h: 0 };
    const f = frameCanvasRef.current;
    if (!f || !f.width || !viewport.w) {
      return { w: Math.round(selection.w), h: Math.round(selection.h) };
    }
    return {
      w: Math.round((selection.w / viewport.w) * f.width),
      h: Math.round((selection.h / viewport.h) * f.height),
    };
  }, [selection, viewport.h, viewport.w]);

  return (
    <div
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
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

      {/* Annotation layer (inside selection) */}
      <canvas
        ref={annCanvasRef}
        className="pointer-events-none absolute inset-0 block h-full w-full"
      />

      {/* Dimmed mask around selection in region modes */}
      {activeMode !== "color" && (
        <svg className="pointer-events-none absolute inset-0 h-full w-full">
          <defs>
            <mask id="doraemon-capture-mask">
              <rect width="100%" height="100%" fill="white" />
              {selection && selection.w > 0 && selection.h > 0 && (
                <rect
                  x={selection.x}
                  y={selection.y}
                  width={selection.w}
                  height={selection.h}
                  fill="black"
                />
              )}
            </mask>
          </defs>
          <rect
            width="100%"
            height="100%"
            fill="rgba(0, 0, 0, 0.45)"
            mask="url(#doraemon-capture-mask)"
          />
        </svg>
      )}

      {/* Top instruction pill before selection */}
      {(!selection || activeMode === "color") && (
        <div className="pointer-events-none absolute top-4 left-1/2 -translate-x-1/2 rounded-full border border-white/15 bg-zinc-900/85 px-4 py-1.5 text-[12px] text-white/90 shadow-lg backdrop-blur">
          {activeMode === "color"
            ? "移动放大镜取色 · 点击复制 HEX · Shift+点击复制 RGB · Esc 取消"
            : activeMode === "ocr"
              ? "拖拽框选要识别文字的区域 · Esc 取消"
              : activeMode === "qr"
                ? "拖拽框选二维码区域 · Esc 取消"
                : "拖拽框选截图区域 · 右键 / Esc 取消"}
        </div>
      )}

      {/* Status/error notice pill */}
      {statusText && (
        <div className="pointer-events-none absolute bottom-5 left-1/2 -translate-x-1/2 rounded-full border border-white/15 bg-zinc-900/90 px-4 py-1.5 text-[12px] text-white shadow-lg">
          {statusText}
        </div>
      )}

      {/* Color Picker Magnifier Loupe */}
      {activeMode === "color" && (
        <div
          style={{ left: loupePos.left, top: loupePos.top }}
          className="pointer-events-none absolute z-30 flex flex-col overflow-hidden rounded-2xl border border-white/20 bg-zinc-950/92 p-2 shadow-2xl backdrop-blur"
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
            <div className="min-w-0 font-mono text-[10.5px] leading-tight text-white/90 tabular-nums">
              <div className="text-[12px] font-bold">{hex}</div>
              <div className="truncate text-white/65">{rgb}</div>
              <div className="truncate text-white/50">{hsl}</div>
            </div>
          </div>
        </div>
      )}

      {/* Selection border, dimension pill & 8 resize handles */}
      {activeMode !== "color" && selection && selection.w > 2 && selection.h > 2 && (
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
            className="pointer-events-none absolute z-20 rounded-md border border-white/15 bg-zinc-900/88 px-2 py-0.5 font-mono text-[11px] font-medium text-white shadow tabular-nums"
            style={{
              left: selection.x,
              top: selection.y >= 30 ? selection.y - 26 : selection.y + 6,
            }}
          >
            {pixelDims.w} × {pixelDims.h}
          </div>

          {/* Resize handles */}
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
                    (e.currentTarget.parentElement as HTMLElement)?.setPointerCapture?.(e.pointerId);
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
          className="absolute z-30 min-w-[120px] rounded-md border border-white/40 bg-black/55 px-2 py-1 text-[16px] font-semibold shadow-lg backdrop-blur placeholder:text-white/50 focus:outline-none"
        />
      )}

      {/* Floating Screenshot Toolbar */}
      {activeMode === "screenshot" && isSelected && (
        <div
          style={{ left: toolbarPos.left, top: toolbarPos.top }}
          onPointerDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className={`absolute z-30 flex flex-col gap-1.5 ${
            toolbarPos.flipStyleAbove ? "flex-col-reverse" : ""
          }`}
        >
          <div className="flex items-center gap-0.5 rounded-xl border border-white/12 bg-zinc-900/94 p-1 text-white/80 shadow-2xl backdrop-blur-md">
            {OVERLAY_TOOLS.map((t) => {
              const Icon = t.icon;
              const active = tool === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  title={`${t.label} (${t.key})`}
                  onClick={() => {
                    commitText();
                    setTool(active ? null : t.id);
                    if (t.id === "highlighter" && color === "#FF3B30") setColor("#FFCC00");
                  }}
                  className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                    active ? "bg-white/18 text-white" : "hover:bg-white/10 hover:text-white"
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                </button>
              );
            })}

            <span className="mx-1 h-4 w-px bg-white/12" />

            <button
              type="button"
              disabled={undoStack.length === 0}
              onClick={undo}
              title="撤销 (⌘Z)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-white disabled:opacity-30"
            >
              <Undo2 className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={redoStack.length === 0}
              onClick={redo}
              title="重做 (⌘⇧Z)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-white disabled:opacity-30"
            >
              <Redo2 className="h-3.5 w-3.5" />
            </button>

            <span className="mx-1 h-4 w-px bg-white/12" />

            <button
              type="button"
              onClick={() => void runAction("ocr")}
              title="OCR 识字 (O)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-white"
            >
              <ScanText className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void runAction("qr")}
              title="识别二维码 (Q)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-white"
            >
              <QrCode className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void runAction("pin")}
              title="屏幕贴图 (⌘T)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-white"
            >
              <Pin className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void runAction("save")}
              title="保存 PNG (⌘S)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-white"
            >
              <Download className="h-3.5 w-3.5" />
            </button>

            <span className="mx-1 h-4 w-px bg-white/12" />

            <button
              type="button"
              onClick={() => void closeOverlay()}
              title="取消 (Esc)"
              className="inline-flex h-7 w-7 items-center justify-center rounded-lg hover:bg-white/10 hover:text-rose-400"
            >
              <X className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void runAction("copy")}
              title="复制到剪贴板 (Enter)"
              className="ml-0.5 inline-flex h-7 w-7 items-center justify-center rounded-lg bg-white text-zinc-900 transition hover:bg-zinc-100"
            >
              <Check className="h-4 w-4" strokeWidth={2.5} />
            </button>
          </div>

          {/* Secondary style bar when an annotation tool is active */}
          {tool && (
            <div className="flex w-fit items-center gap-1 rounded-xl border border-white/12 bg-zinc-900/94 px-2 py-1 text-white/80 shadow-xl backdrop-blur-md">
              {[0, 1, 2].map((s) => (
                <button
                  key={s}
                  type="button"
                  onClick={() => setSize(s)}
                  className={`inline-flex h-6 w-6 items-center justify-center rounded-full ${
                    size === s ? "bg-white/20 text-white" : "hover:bg-white/10"
                  }`}
                >
                  <span
                    className="rounded-full bg-current"
                    style={{ width: 4 + s * 3, height: 4 + s * 3 }}
                  />
                </button>
              ))}
              {tool !== "mosaic" && (
                <>
                  <span className="mx-1 h-3.5 w-px bg-white/12" />
                  {ANNOTATION_COLORS.map((c) => (
                    <button
                      key={c.hex}
                      type="button"
                      onClick={() => setColor(c.hex)}
                      className={`inline-flex h-5 w-5 items-center justify-center rounded-full ${
                        color === c.hex ? "ring-2 ring-white/80" : "opacity-85 hover:opacity-100"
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
