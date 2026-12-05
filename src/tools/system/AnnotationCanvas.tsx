import React, {
  forwardRef,
  useCallback,
  useEffect,
  useImperativeHandle,
  useRef,
  useState,
} from "react";
import {
  ArrowUpRight,
  Circle,
  Crop,
  Grid2x2,
  Highlighter,
  ListOrdered,
  Minus,
  MousePointer2,
  Pencil,
  Redo2,
  RotateCcw,
  Square,
  Type,
  Undo2,
  Check,
  X,
} from "lucide-react";

export type AnnotationTool =
  | "select"
  | "crop"
  | "rect"
  | "ellipse"
  | "arrow"
  | "line"
  | "pen"
  | "highlighter"
  | "text"
  | "mosaic"
  | "step";

export type DrawableTool = Exclude<AnnotationTool, "select" | "crop">;

export interface Point {
  x: number;
  y: number;
}

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export type Annotation =
  | {
      id: string;
      kind: "rect" | "ellipse" | "arrow" | "line" | "mosaic";
      from: Point;
      to: Point;
      color: string;
      size: number; // 0 | 1 | 2
    }
  | {
      id: string;
      kind: "pen" | "highlighter";
      points: Point[];
      color: string;
      size: number;
    }
  | {
      id: string;
      kind: "text";
      at: Point;
      text: string;
      color: string;
      size: number;
    }
  | {
      id: string;
      kind: "step";
      at: Point;
      num: number;
      color: string;
      size: number;
    };

export const ANNOTATION_COLORS = [
  { hex: "#FF3B30", label: "红" },
  { hex: "#FF9500", label: "橙" },
  { hex: "#FFCC00", label: "黄" },
  { hex: "#34C759", label: "绿" },
  { hex: "#007AFF", label: "蓝" },
  { hex: "#AF52DE", label: "紫" },
  { hex: "#111827", label: "黑" },
  { hex: "#FFFFFF", label: "白" },
] as const;

export const STROKE_WIDTHS = [2.5, 4.5, 8] as const;
export const HIGHLIGHT_WIDTHS = [14, 22, 32] as const;
export const TEXT_SIZES = [16, 24, 34] as const;
export const MOSAIC_BLOCKS = [8, 14, 22] as const;
export const STEP_RADII = [13, 17, 22] as const;

let annIdSeq = 0;
export function nextAnnotationId(): string {
  return `ann-${Date.now().toString(36)}-${++annIdSeq}`;
}

export function nextStepNumber(list: readonly Annotation[]): number {
  let max = 0;
  for (const item of list) {
    if (item.kind === "step" && item.num > max) max = item.num;
  }
  return max + 1;
}

export function normalizeRect(a: Point, b: Point): Rect {
  const x = Math.min(a.x, b.x);
  const y = Math.min(a.y, b.y);
  return { x, y, w: Math.abs(b.x - a.x), h: Math.abs(b.y - a.y) };
}

export function isMeaningfulAnnotation(ann: Annotation): boolean {
  if (ann.kind === "step") return true;
  if (ann.kind === "text") return ann.text.trim().length > 0;
  if ("points" in ann) return ann.points.length >= 2;
  const dx = ann.to.x - ann.from.x;
  const dy = ann.to.y - ann.from.y;
  return Math.hypot(dx, dy) >= 4;
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  headLen: number,
) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(
    to.x - headLen * Math.cos(angle - Math.PI / 6),
    to.y - headLen * Math.sin(angle - Math.PI / 6),
  );
  ctx.lineTo(
    to.x - headLen * Math.cos(angle + Math.PI / 6),
    to.y - headLen * Math.sin(angle + Math.PI / 6),
  );
  ctx.closePath();
  ctx.fill();
}

function drawMosaicRect(
  ctx: CanvasRenderingContext2D,
  source: HTMLImageElement | HTMLCanvasElement,
  rect: Rect,
  blockSize: number,
  sourceScaleX = 1,
  sourceScaleY = 1,
) {
  const rw = Math.max(1, Math.round(rect.w));
  const rh = Math.max(1, Math.round(rect.h));
  if (rw < 2 || rh < 2) return;
  const cols = Math.max(1, Math.round(rw / blockSize));
  const rows = Math.max(1, Math.round(rh / blockSize));
  const off = document.createElement("canvas");
  off.width = cols;
  off.height = rows;
  const octx = off.getContext("2d");
  if (!octx) return;
  octx.imageSmoothingEnabled = true;
  octx.drawImage(
    source,
    rect.x * sourceScaleX,
    rect.y * sourceScaleY,
    rect.w * sourceScaleX,
    rect.h * sourceScaleY,
    0,
    0,
    cols,
    rows,
  );
  ctx.save();
  ctx.imageSmoothingEnabled = false;
  ctx.drawImage(off, 0, 0, cols, rows, rect.x, rect.y, rect.w, rect.h);
  ctx.restore();
}

export function drawAnnotation(
  ctx: CanvasRenderingContext2D,
  ann: Annotation,
  source: HTMLImageElement | HTMLCanvasElement,
  scale = 1,
  sourceScaleX = 1,
  sourceScaleY = 1,
) {
  const sizeIdx = Math.max(0, Math.min(2, ann.size));
  ctx.save();
  ctx.lineCap = "round";
  ctx.lineJoin = "round";

  switch (ann.kind) {
    case "rect": {
      const r = normalizeRect(ann.from, ann.to);
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = STROKE_WIDTHS[sizeIdx] * scale;
      ctx.strokeRect(r.x, r.y, r.w, r.h);
      break;
    }
    case "ellipse": {
      const r = normalizeRect(ann.from, ann.to);
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = STROKE_WIDTHS[sizeIdx] * scale;
      ctx.beginPath();
      ctx.ellipse(r.x + r.w / 2, r.y + r.h / 2, r.w / 2, r.h / 2, 0, 0, Math.PI * 2);
      ctx.stroke();
      break;
    }
    case "line": {
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = STROKE_WIDTHS[sizeIdx] * scale;
      ctx.beginPath();
      ctx.moveTo(ann.from.x, ann.from.y);
      ctx.lineTo(ann.to.x, ann.to.y);
      ctx.stroke();
      break;
    }
    case "arrow": {
      const sw = STROKE_WIDTHS[sizeIdx] * scale;
      const headLen = Math.max(12 * scale, sw * 3.8);
      const angle = Math.atan2(ann.to.y - ann.from.y, ann.to.x - ann.from.x);
      const dist = Math.hypot(ann.to.x - ann.from.x, ann.to.y - ann.from.y);
      const lineEnd =
        dist > headLen
          ? {
              x: ann.to.x - (headLen * 0.72) * Math.cos(angle),
              y: ann.to.y - (headLen * 0.72) * Math.sin(angle),
            }
          : ann.from;
      ctx.strokeStyle = ann.color;
      ctx.fillStyle = ann.color;
      ctx.lineWidth = sw;
      ctx.beginPath();
      ctx.moveTo(ann.from.x, ann.from.y);
      ctx.lineTo(lineEnd.x, lineEnd.y);
      ctx.stroke();
      drawArrowHead(ctx, ann.from, ann.to, headLen);
      break;
    }
    case "pen": {
      if (ann.points.length < 2) break;
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = STROKE_WIDTHS[sizeIdx] * scale;
      ctx.beginPath();
      ctx.moveTo(ann.points[0].x, ann.points[0].y);
      for (let i = 1; i < ann.points.length; i += 1) {
        ctx.lineTo(ann.points[i].x, ann.points[i].y);
      }
      ctx.stroke();
      break;
    }
    case "highlighter": {
      if (ann.points.length < 2) break;
      ctx.globalAlpha = 0.36;
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = HIGHLIGHT_WIDTHS[sizeIdx] * scale;
      ctx.beginPath();
      ctx.moveTo(ann.points[0].x, ann.points[0].y);
      for (let i = 1; i < ann.points.length; i += 1) {
        ctx.lineTo(ann.points[i].x, ann.points[i].y);
      }
      ctx.stroke();
      break;
    }
    case "mosaic": {
      const r = normalizeRect(ann.from, ann.to);
      drawMosaicRect(ctx, source, r, MOSAIC_BLOCKS[sizeIdx] * scale, sourceScaleX, sourceScaleY);
      break;
    }
    case "text": {
      const fontSize = TEXT_SIZES[sizeIdx] * scale;
      const lineHeight = fontSize * 1.28;
      ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", sans-serif`;
      ctx.textBaseline = "top";
      ctx.fillStyle = ann.color;
      ctx.shadowColor = ann.color === "#FFFFFF" ? "rgba(0,0,0,0.65)" : "rgba(255,255,255,0.45)";
      ctx.shadowBlur = 3 * scale;
      const lines = ann.text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        ctx.fillText(line, ann.at.x, ann.at.y + idx * lineHeight);
      });
      break;
    }
    case "step": {
      const radius = STEP_RADII[sizeIdx] * scale;
      ctx.fillStyle = ann.color;
      ctx.shadowColor = "rgba(0,0,0,0.28)";
      ctx.shadowBlur = 4 * scale;
      ctx.beginPath();
      ctx.arc(ann.at.x, ann.at.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.shadowBlur = 0;
      ctx.strokeStyle = ann.color === "#FFFFFF" ? "rgba(0,0,0,0.35)" : "rgba(255,255,255,0.9)";
      ctx.lineWidth = 2 * scale;
      ctx.stroke();
      ctx.fillStyle =
        ann.color === "#FFFFFF" || ann.color === "#FFCC00" ? "#111827" : "#FFFFFF";
      ctx.font = `700 ${Math.round(radius * 1.15)}px -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(ann.num), ann.at.x, ann.at.y + 0.5 * scale);
      break;
    }
  }
  ctx.restore();
}

export function drawAnnotations(
  ctx: CanvasRenderingContext2D,
  list: readonly Annotation[],
  source: HTMLImageElement | HTMLCanvasElement,
  scale = 1,
  sourceScaleX = 1,
  sourceScaleY = 1,
) {
  for (const ann of list) {
    drawAnnotation(ctx, ann, source, scale, sourceScaleX, sourceScaleY);
  }
}

export interface AnnotationCanvasHandle {
  exportDataUrl: () => string | null;
  getDimensions: () => { width: number; height: number } | null;
  resetAnnotations: () => void;
}

const TOOL_BUTTONS: Array<{
  id: AnnotationTool;
  label: string;
  shortcut: string;
  icon: React.ComponentType<{ className?: string }>;
}> = [
  { id: "select", label: "选择/查看", shortcut: "V", icon: MousePointer2 },
  { id: "crop", label: "裁剪", shortcut: "C", icon: Crop },
  { id: "rect", label: "矩形", shortcut: "R", icon: Square },
  { id: "ellipse", label: "椭圆", shortcut: "E", icon: Circle },
  { id: "arrow", label: "箭头", shortcut: "A", icon: ArrowUpRight },
  { id: "line", label: "直线", shortcut: "L", icon: Minus },
  { id: "pen", label: "画笔", shortcut: "P", icon: Pencil },
  { id: "highlighter", label: "高亮笔", shortcut: "H", icon: Highlighter },
  { id: "text", label: "文字", shortcut: "T", icon: Type },
  { id: "mosaic", label: "马赛克", shortcut: "M", icon: Grid2x2 },
  { id: "step", label: "序号标记", shortcut: "N", icon: ListOrdered },
];

export const AnnotationCanvas = forwardRef<
  AnnotationCanvasHandle,
  {
    imageDataUrl: string;
    onImageCropped?: (croppedDataUrl: string) => void;
    toolbarExtra?: React.ReactNode;
    className?: string;
  }
>(function AnnotationCanvas({ imageDataUrl, onImageCropped, toolbarExtra, className = "" }, ref) {
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgRef = useRef<HTMLImageElement | null>(null);
  const textInputRef = useRef<HTMLTextAreaElement>(null);

  const [imgSize, setImgSize] = useState<{ width: number; height: number } | null>(null);
  const [tool, setTool] = useState<AnnotationTool>("rect");
  const [color, setColor] = useState<string>("#FF3B30");
  const [size, setSize] = useState<number>(1);
  const [annotations, setAnnotations] = useState<Annotation[]>([]);
  const [undoStack, setUndoStack] = useState<Annotation[][]>([]);
  const [redoStack, setRedoStack] = useState<Annotation[][]>([]);
  const [draft, setDraft] = useState<Annotation | null>(null);
  const [cropRect, setCropRect] = useState<Rect | null>(null);
  const [cropAnchor, setCropAnchor] = useState<Point | null>(null);
  const [editingText, setEditingText] = useState<{ at: Point; value: string } | null>(null);

  // Scale stroke proportionally when editing huge Retina captures
  const densityScale = imgSize
    ? Math.max(1, Math.min(2.6, Math.max(imgSize.width, imgSize.height) / 1100))
    : 1;

  // Load image whenever source dataUrl changes
  useEffect(() => {
    const img = new Image();
    img.onload = () => {
      imgRef.current = img;
      setImgSize({ width: img.naturalWidth, height: img.naturalHeight });
      setAnnotations([]);
      setUndoStack([]);
      setRedoStack([]);
      setDraft(null);
      setCropRect(null);
      setEditingText(null);
    };
    img.src = imageDataUrl;
  }, [imageDataUrl]);

  // Paint canvas
  const repaint = useCallback(() => {
    const canvas = canvasRef.current;
    const img = imgRef.current;
    if (!canvas || !img || !imgSize) return;
    if (canvas.width !== imgSize.width || canvas.height !== imgSize.height) {
      canvas.width = imgSize.width;
      canvas.height = imgSize.height;
    }
    const ctx = canvas.getContext("2d");
    if (!ctx) return;
    ctx.clearRect(0, 0, canvas.width, canvas.height);
    ctx.drawImage(img, 0, 0);
    drawAnnotations(ctx, annotations, img, densityScale);
    if (draft) {
      drawAnnotation(ctx, draft, img, densityScale);
    }
    if (cropRect && cropRect.w > 2 && cropRect.h > 2) {
      ctx.save();
      ctx.fillStyle = "rgba(0, 0, 0, 0.48)";
      ctx.beginPath();
      ctx.rect(0, 0, canvas.width, canvas.height);
      ctx.rect(cropRect.x, cropRect.y, cropRect.w, cropRect.h);
      ctx.fill("evenodd");
      ctx.strokeStyle = "#FFFFFF";
      ctx.lineWidth = Math.max(1.5, 1.5 * densityScale);
      ctx.setLineDash([6 * densityScale, 4 * densityScale]);
      ctx.strokeRect(cropRect.x, cropRect.y, cropRect.w, cropRect.h);
      ctx.restore();
    }
  }, [annotations, cropRect, densityScale, draft, imgSize]);

  useEffect(() => {
    repaint();
  }, [repaint]);

  useEffect(() => {
    if (editingText) {
      requestAnimationFrame(() => textInputRef.current?.focus());
    }
  }, [editingText]);

  const commit = useCallback((next: Annotation[]) => {
    setAnnotations((prev) => {
      setUndoStack((u) => [...u.slice(-49), prev]);
      setRedoStack([]);
      return next;
    });
  }, []);

  const commitText = useCallback(() => {
    if (!editingText) return;
    const trimmed = editingText.value.replace(/\s+$/, "");
    const at = editingText.at;
    setEditingText(null);
    if (!trimmed) return;
    commit([
      ...annotations,
      { id: nextAnnotationId(), kind: "text", at, text: trimmed, color, size },
    ]);
  }, [annotations, color, commit, editingText, size]);

  const undo = useCallback(() => {
    if (undoStack.length === 0) return;
    const prev = undoStack[undoStack.length - 1];
    setUndoStack((u) => u.slice(0, -1));
    setRedoStack((r) => [...r, annotations]);
    setAnnotations(prev);
  }, [annotations, undoStack]);

  const redo = useCallback(() => {
    if (redoStack.length === 0) return;
    const next = redoStack[redoStack.length - 1];
    setRedoStack((r) => r.slice(0, -1));
    setUndoStack((u) => [...u, annotations]);
    setAnnotations(next);
  }, [annotations, redoStack]);

  const resetAnnotations = useCallback(() => {
    if (annotations.length === 0) return;
    commit([]);
    setDraft(null);
    setCropRect(null);
    setEditingText(null);
  }, [annotations.length, commit]);

  // Export clean image without crop dashed overlay
  const exportDataUrl = useCallback((): string | null => {
    const img = imgRef.current;
    if (!img || !imgSize) return null;
    const out = document.createElement("canvas");
    out.width = imgSize.width;
    out.height = imgSize.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    ctx.drawImage(img, 0, 0);
    drawAnnotations(ctx, annotations, img, densityScale);
    if (editingText && editingText.value.trim()) {
      drawAnnotation(
        ctx,
        {
          id: "tmp",
          kind: "text",
          at: editingText.at,
          text: editingText.value.trimEnd(),
          color,
          size,
        },
        img,
        densityScale,
      );
    }
    return out.toDataURL("image/png");
  }, [annotations, color, densityScale, editingText, imgSize, size]);

  const applyCrop = useCallback(() => {
    const img = imgRef.current;
    if (!img || !imgSize || !cropRect || cropRect.w < 4 || cropRect.h < 4) return;
    const full = document.createElement("canvas");
    full.width = imgSize.width;
    full.height = imgSize.height;
    const fctx = full.getContext("2d");
    if (!fctx) return;
    fctx.drawImage(img, 0, 0);
    drawAnnotations(fctx, annotations, img, densityScale);

    const sx = Math.max(0, Math.round(cropRect.x));
    const sy = Math.max(0, Math.round(cropRect.y));
    const sw = Math.min(imgSize.width - sx, Math.round(cropRect.w));
    const sh = Math.min(imgSize.height - sy, Math.round(cropRect.h));
    if (sw < 4 || sh < 4) return;

    const cropped = document.createElement("canvas");
    cropped.width = sw;
    cropped.height = sh;
    cropped.getContext("2d")?.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
    const dataUrl = cropped.toDataURL("image/png");
    setCropRect(null);
    setTool("select");
    onImageCropped?.(dataUrl);
  }, [annotations, cropRect, densityScale, imgSize, onImageCropped]);

  useImperativeHandle(
    ref,
    () => ({
      exportDataUrl,
      getDimensions: () => imgSize,
      resetAnnotations,
    }),
    [exportDataUrl, imgSize, resetAnnotations],
  );

  // Keyboard shortcuts
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "TEXTAREA" || target?.tagName === "INPUT") {
        if (e.key === "Escape") {
          setEditingText(null);
        } else if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
          e.preventDefault();
          commitText();
        }
        return;
      }
      const mod = e.metaKey || e.ctrlKey;
      const key = e.key.toLowerCase();
      if (mod && key === "z") {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
        return;
      }
      if (mod && key === "y") {
        e.preventDefault();
        redo();
        return;
      }
      if (e.key === "Enter" && cropRect) {
        e.preventDefault();
        applyCrop();
        return;
      }
      if (e.key === "Escape" && cropRect) {
        setCropRect(null);
        return;
      }
      if (!mod && !e.altKey) {
        const hit = TOOL_BUTTONS.find((t) => t.shortcut.toLowerCase() === key);
        if (hit) {
          setTool(hit.id);
          if (hit.id !== "crop") setCropRect(null);
          if (hit.id === "highlighter" && color === "#FF3B30") setColor("#FFCC00");
        }
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyCrop, color, commitText, cropRect, redo, undo]);

  const toImagePoint = (e: React.PointerEvent<HTMLCanvasElement>): Point | null => {
    const canvas = canvasRef.current;
    if (!canvas || !imgSize) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.max(0, Math.min(imgSize.width, ((e.clientX - rect.left) / rect.width) * imgSize.width)),
      y: Math.max(0, Math.min(imgSize.height, ((e.clientY - rect.top) / rect.height) * imgSize.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    if (editingText) {
      commitText();
      return;
    }
    const pt = toImagePoint(e);
    if (!pt || tool === "select") return;

    if (tool === "text") {
      setEditingText({ at: pt, value: "" });
      return;
    }
    if (tool === "step") {
      commit([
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
    if (tool === "crop") {
      setCropAnchor(pt);
      setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
      return;
    }
    if (tool === "pen" || tool === "highlighter") {
      setDraft({ id: nextAnnotationId(), kind: tool, points: [pt], color, size });
      return;
    }
    setDraft({
      id: nextAnnotationId(),
      kind: tool,
      from: pt,
      to: pt,
      color,
      size,
    });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const pt = toImagePoint(e);
    if (!pt) return;
    if (cropAnchor) {
      setCropRect(normalizeRect(cropAnchor, pt));
      return;
    }
    if (!draft) return;
    if ("points" in draft) {
      setDraft({ ...draft, points: [...draft.points, pt] });
    } else if ("from" in draft) {
      let to = pt;
      if (e.shiftKey && (draft.kind === "rect" || draft.kind === "ellipse")) {
        const dx = pt.x - draft.from.x;
        const dy = pt.y - draft.from.y;
        const side = Math.max(Math.abs(dx), Math.abs(dy));
        to = {
          x: draft.from.x + Math.sign(dx || 1) * side,
          y: draft.from.y + Math.sign(dy || 1) * side,
        };
      }
      setDraft({ ...draft, to });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (cropAnchor) {
      setCropAnchor(null);
      if (cropRect && (cropRect.w < 6 || cropRect.h < 6)) setCropRect(null);
      return;
    }
    if (!draft) return;
    if (isMeaningfulAnnotation(draft)) {
      commit([...annotations, draft]);
    }
    setDraft(null);
  };

  const showColorBar = tool !== "select" && tool !== "crop" && tool !== "mosaic";
  const showSizeBar = tool !== "select" && tool !== "crop";

  return (
    <div className={`flex h-full min-h-0 flex-col gap-2.5 ${className}`}>
      {/* Annotation Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1.5 shadow-[0_1px_2px_rgba(0,0,0,0.03)]">
        <div className="flex flex-wrap items-center gap-0.5">
          {TOOL_BUTTONS.map((btn) => {
            const Icon = btn.icon;
            const active = tool === btn.id;
            return (
              <button
                key={btn.id}
                type="button"
                title={`${btn.label} (${btn.shortcut})`}
                aria-label={btn.label}
                aria-pressed={active}
                onClick={() => {
                  if (editingText) commitText();
                  setTool(btn.id);
                  if (btn.id !== "crop") setCropRect(null);
                  if (btn.id === "highlighter" && color === "#FF3B30") setColor("#FFCC00");
                }}
                className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                  active
                    ? "bg-[var(--accent)] text-white shadow-xs"
                    : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
              </button>
            );
          })}

          <span className="mx-1.5 h-4 w-px bg-[var(--border-color)]" />

          {/* Stroke / Strength size dots */}
          {showSizeBar && (
            <div className="flex items-center gap-0.5">
              {[0, 1, 2].map((s) => (
                <button
                  key={s}
                  type="button"
                  title={s === 0 ? "细 / 小" : s === 1 ? "中" : "粗 / 大"}
                  onClick={() => setSize(s)}
                  className={`inline-flex h-7 w-7 items-center justify-center rounded-lg transition-colors ${
                    size === s
                      ? "bg-[var(--bg-subtle)] text-[var(--text-primary)] ring-1 ring-[var(--border-color)]"
                      : "text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]"
                  }`}
                >
                  <span
                    className="rounded-full bg-current"
                    style={{ width: 5 + s * 3, height: 5 + s * 3 }}
                  />
                </button>
              ))}
            </div>
          )}

          {/* Color swatches */}
          {showColorBar && (
            <>
              <span className="mx-1 h-4 w-px bg-[var(--border-color)]" />
              <div className="flex items-center gap-1">
                {ANNOTATION_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    title={c.label}
                    aria-label={`颜色 ${c.label}`}
                    onClick={() => setColor(c.hex)}
                    className={`inline-flex h-5.5 w-5.5 items-center justify-center rounded-full transition-transform ${
                      color === c.hex
                        ? "scale-110 ring-2 ring-[var(--accent)] ring-offset-1 ring-offset-[var(--bg-surface)]"
                        : "hover:scale-105"
                    }`}
                  >
                    <span
                      className="h-4 w-4 rounded-full border border-black/20 dark:border-white/25"
                      style={{ backgroundColor: c.hex }}
                    />
                  </button>
                ))}
              </div>
            </>
          )}

          <span className="mx-1.5 h-4 w-px bg-[var(--border-color)]" />

          {/* Undo / Redo / Reset */}
          <button
            type="button"
            disabled={undoStack.length === 0}
            onClick={undo}
            title="撤销 (⌘Z)"
            aria-label="撤销"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-35"
          >
            <Undo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={redoStack.length === 0}
            onClick={redo}
            title="重做 (⌘⇧Z)"
            aria-label="重做"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] disabled:opacity-35"
          >
            <Redo2 className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            disabled={annotations.length === 0}
            onClick={resetAnnotations}
            title="清空所有标注"
            aria-label="清空所有标注"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg text-[var(--text-secondary)] transition hover:bg-[var(--bg-subtle)] hover:text-rose-500 disabled:opacity-35"
          >
            <RotateCcw className="h-3.5 w-3.5" />
          </button>
        </div>

        {toolbarExtra && <div className="flex items-center gap-1.5">{toolbarExtra}</div>}
      </div>

      {/* Crop confirmation bar */}
      {cropRect && cropRect.w >= 6 && cropRect.h >= 6 && !cropAnchor && (
        <div className="flex shrink-0 items-center justify-between rounded-lg border border-[var(--accent)]/30 bg-[var(--accent)]/8 px-3 py-1.5 text-[12px]">
          <span className="font-mono text-[var(--text-primary)] tabular-nums">
            裁剪区域：{Math.round(cropRect.w)} × {Math.round(cropRect.h)} px
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCropRect(null)}
              className="inline-flex items-center gap-1 rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            >
              <X className="h-3 w-3" />
              取消
            </button>
            <button
              type="button"
              onClick={applyCrop}
              className="inline-flex items-center gap-1 rounded-md bg-[var(--accent)] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[var(--accent-hover)]"
            >
              <Check className="h-3 w-3" />
              应用裁剪 (↵)
            </button>
          </div>
        </div>
      )}

      {/* Main Canvas Stage */}
      <div className="bg-checkerboard relative flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-xl border border-[var(--border-color)] p-4">
        <div className="relative inline-block max-h-full max-w-full shadow-lg">
          <canvas
            ref={canvasRef}
            onPointerDown={handlePointerDown}
            onPointerMove={handlePointerMove}
            onPointerUp={handlePointerUp}
            className="block max-h-[calc(100vh-230px)] max-w-full rounded-sm object-contain select-none"
            style={{
              cursor:
                tool === "select"
                  ? "default"
                  : tool === "text"
                    ? "text"
                    : "crosshair",
            }}
          />

          {/* Inline text editor positioned over canvas */}
          {editingText && imgSize && (
            <textarea
              ref={textInputRef}
              value={editingText.value}
              onChange={(e) => setEditingText({ ...editingText, value: e.target.value })}
              onBlur={commitText}
              placeholder="输入文字…"
              rows={1}
              style={{
                left: `${(editingText.at.x / imgSize.width) * 100}%`,
                top: `${(editingText.at.y / imgSize.height) * 100}%`,
                color,
              }}
              className="absolute z-20 min-w-[120px] resize rounded-md border border-[var(--accent)] bg-black/55 px-2 py-1 text-[14px] font-semibold shadow-md backdrop-blur-xs placeholder:text-white/50 focus:outline-none"
            />
          )}
        </div>

        {imgSize && (
          <div className="pointer-events-none absolute right-3 bottom-3 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)]/90 px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)] shadow-xs backdrop-blur tabular-nums">
            {imgSize.width} × {imgSize.height} px · {annotations.length} 处标注
          </div>
        )}
      </div>
    </div>
  );
});
