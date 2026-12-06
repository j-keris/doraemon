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
  Check,
  Circle,
  Crop,
  Droplet,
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
  | "blur"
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
      kind: "rect" | "ellipse" | "arrow" | "line" | "mosaic" | "blur";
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
  { hex: "#FF3B30", label: "红色" },
  { hex: "#FF9500", label: "橙色" },
  { hex: "#FFCC00", label: "黄色" },
  { hex: "#34C759", label: "绿色" },
  { hex: "#007AFF", label: "蓝色" },
  { hex: "#AF52DE", label: "紫色" },
  { hex: "#000000", label: "黑色" },
  { hex: "#FFFFFF", label: "白色" },
] as const;

/** Exact 6 ink colors from devoo/src/features/screenshot/screenshotColors.ts */
export const DEVOO_ANNOTATION_COLORS = [
  { hex: "#FF3B30", label: "红色" },
  { hex: "#FFCC00", label: "黄色" },
  { hex: "#34C759", label: "绿色" },
  { hex: "#007AFF", label: "蓝色" },
  { hex: "#000000", label: "黑色" },
  { hex: "#FFFFFF", label: "白色" },
] as const;

/** Functional overlay colors independent of light/dark UI theme (from devoo screenshotColors.ts) */
export const SCREENSHOT_OVERLAY = {
  backdrop: "#000000",
  shade: "rgba(0, 0, 0, 0.45)",
  edge: "#FFFFFF",
  edgeOuter: "rgba(0, 0, 0, 0.6)",
  crosshair: "rgba(0, 0, 0, 0.35)",
} as const;

export type ResizeHandle = "nw" | "n" | "ne" | "e" | "se" | "s" | "sw" | "w";

export const STROKE_WIDTHS = [2, 4, 6] as const;
export const HIGHLIGHT_WIDTHS = [12, 18, 26] as const;
export const TEXT_SIZES = [16, 22, 30] as const;
export const TEXT_LINE_HEIGHT = 1.25;
export const MOSAIC_BLOCKS = [6, 10, 16] as const;
export const BLUR_RADII = [4, 8, 14] as const;
export const STEP_RADII = [11, 14, 18] as const;
export const WHEEL_GESTURE_GAP_MS = 220;

export function textFont(size: number, scale = 1): string {
  const idx = Math.max(0, Math.min(2, size));
  return `500 ${TEXT_SIZES[idx] * scale}px -apple-system, BlinkMacSystemFont, "PingFang SC", system-ui, sans-serif`;
}

export function isPreciseWheel(event: WheelEvent): boolean {
  const legacy = (event as WheelEvent & { wheelDeltaY?: number }).wheelDeltaY;
  if (legacy) return legacy === -3 * event.deltaY;
  return event.deltaMode === 0 && !Number.isInteger(event.deltaY);
}

export function pinchZoomFactor(deltaY: number): number {
  return Math.exp(-Math.max(-50, Math.min(50, deltaY)) / 100);
}

export function snapToPixelGrid(value: number, scale: number): number {
  const s = scale > 0 && Number.isFinite(scale) ? scale : 1;
  return Math.round(value * s) / s;
}

export function normalizeSelectionToPixelGrid(
  rect: Rect,
  bounds: { w: number; h: number },
  scale = 1,
): Rect | null {
  const s = scale > 0 && Number.isFinite(scale) ? scale : 1;
  const left = Math.max(0, snapToPixelGrid(Math.min(rect.x, rect.x + rect.w), s));
  const top = Math.max(0, snapToPixelGrid(Math.min(rect.y, rect.y + rect.h), s));
  const right = Math.min(bounds.w, snapToPixelGrid(Math.max(rect.x, rect.x + rect.w), s));
  const bottom = Math.min(bounds.h, snapToPixelGrid(Math.max(rect.y, rect.y + rect.h), s));
  if ((right - left) * s < 1 - 1e-6 || (bottom - top) * s < 1 - 1e-6) return null;
  return { x: left, y: top, w: right - left, h: bottom - top };
}

export function rectFromDrag(
  anchor: Point,
  point: Point,
  bounds: { w: number; h: number },
  square = false,
): Rect {
  let x = Math.max(0, Math.min(bounds.w, point.x));
  let y = Math.max(0, Math.min(bounds.h, point.y));
  if (square) {
    const dirX = x >= anchor.x ? 1 : -1;
    const dirY = y >= anchor.y ? 1 : -1;
    const room = Math.min(
      dirX > 0 ? bounds.w - anchor.x : anchor.x,
      dirY > 0 ? bounds.h - anchor.y : anchor.y,
    );
    const side = Math.min(Math.max(Math.abs(x - anchor.x), Math.abs(y - anchor.y)), room);
    x = anchor.x + dirX * side;
    y = anchor.y + dirY * side;
  }
  return {
    x: Math.min(anchor.x, x),
    y: Math.min(anchor.y, y),
    w: Math.abs(x - anchor.x),
    h: Math.abs(y - anchor.y),
  };
}

export function regionHandleAt(rect: Rect, point: Point, tolerance = 6): ResizeHandle | null {
  const right = rect.x + rect.w;
  const bottom = rect.y + rect.h;
  if (point.x < rect.x - tolerance || point.x > right + tolerance) return null;
  if (point.y < rect.y - tolerance || point.y > bottom + tolerance) return null;
  const near = (value: number, edge: number) => Math.abs(value - edge) <= tolerance;
  const vertical = near(point.y, rect.y) ? "n" : near(point.y, bottom) ? "s" : "";
  const horizontal = near(point.x, rect.x) ? "w" : near(point.x, right) ? "e" : "";
  const handle = `${vertical}${horizontal}`;
  return handle ? (handle as ResizeHandle) : null;
}

/** Shift-constrain: line/arrow snap to 45° increments; shapes snap to square/circle. */
export function constrainShape(
  kind: "rect" | "ellipse" | "arrow" | "line" | "mosaic" | "blur",
  from: Point,
  to: Point,
): Point {
  const dx = to.x - from.x;
  const dy = to.y - from.y;
  if (kind === "line" || kind === "arrow") {
    const angle = Math.round(Math.atan2(dy, dx) / (Math.PI / 4)) * (Math.PI / 4);
    const length = Math.hypot(dx, dy);
    return { x: from.x + Math.cos(angle) * length, y: from.y + Math.sin(angle) * length };
  }
  const side = Math.max(Math.abs(dx), Math.abs(dy));
  return { x: from.x + Math.sign(dx || 1) * side, y: from.y + Math.sign(dy || 1) * side };
}

let measureCtx: CanvasRenderingContext2D | null = null;

export function textBounds(text: string, at: Point, size: number): Rect {
  const idx = Math.max(0, Math.min(2, size));
  const lines = text.split(/\r?\n/);
  const lineHeight = TEXT_SIZES[idx] * TEXT_LINE_HEIGHT;
  let width = 0;
  if (typeof document !== "undefined") {
    measureCtx ??= document.createElement("canvas").getContext("2d");
    if (measureCtx) {
      measureCtx.font = textFont(idx);
      for (const line of lines) width = Math.max(width, measureCtx.measureText(line).width);
    }
  }
  if (width === 0) {
    width = Math.max(...lines.map((l) => l.length), 1) * TEXT_SIZES[idx] * 0.6;
  }
  return { x: at.x, y: at.y, w: width, h: lines.length * lineHeight };
}

export function annotationBounds(ann: Annotation): Rect {
  const idx = Math.max(0, Math.min(2, ann.size));
  switch (ann.kind) {
    case "text":
      return textBounds(ann.text, ann.at, idx);
    case "step": {
      const r = STEP_RADII[idx];
      return { x: ann.at.x - r, y: ann.at.y - r, w: r * 2, h: r * 2 };
    }
    case "pen":
    case "highlighter": {
      if (ann.points.length === 0) return { x: 0, y: 0, w: 0, h: 0 };
      let minX = ann.points[0].x;
      let maxX = minX;
      let minY = ann.points[0].y;
      let maxY = minY;
      for (let i = 1; i < ann.points.length; i += 1) {
        const p = ann.points[i];
        if (p.x < minX) minX = p.x;
        if (p.x > maxX) maxX = p.x;
        if (p.y < minY) minY = p.y;
        if (p.y > maxY) maxY = p.y;
      }
      const pad = (ann.kind === "highlighter" ? HIGHLIGHT_WIDTHS : STROKE_WIDTHS)[idx] / 2;
      return { x: minX - pad, y: minY - pad, w: maxX + pad - (minX - pad), h: maxY + pad - (minY - pad) };
    }
    default:
      return normalizeRect(ann.from, ann.to);
  }
}

function distanceToSegment(p: Point, a: Point, b: Point): number {
  const dx = b.x - a.x;
  const dy = b.y - a.y;
  const lenSq = dx * dx + dy * dy;
  const t = lenSq === 0 ? 0 : Math.max(0, Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / lenSq));
  return Math.hypot(p.x - (a.x + t * dx), p.y - (a.y + t * dy));
}

function pointInsideRect(r: Rect, p: Point, pad = 0): boolean {
  return (
    p.x >= r.x - pad &&
    p.x <= r.x + r.w + pad &&
    p.y >= r.y - pad &&
    p.y <= r.y + r.h + pad
  );
}

/** Matches devoo annotations.ts hit-testing (outline for rect/ellipse, interior for mosaic/blur/text/step). */
export function hitAnnotation(ann: Annotation, point: Point): boolean {
  const idx = Math.max(0, Math.min(2, ann.size));
  const tol = 6;
  switch (ann.kind) {
    case "rect": {
      const r = normalizeRect(ann.from, ann.to);
      return (
        pointInsideRect(r, point, tol) &&
        !pointInsideRect(
          { x: r.x + tol, y: r.y + tol, w: r.w - tol * 2, h: r.h - tol * 2 },
          point,
        )
      );
    }
    case "ellipse": {
      const r = normalizeRect(ann.from, ann.to);
      const rx = r.w / 2;
      const ry = r.h / 2;
      if (rx < 1 || ry < 1) return pointInsideRect(r, point, tol);
      const nx = (point.x - (r.x + rx)) / rx;
      const ny = (point.y - (r.y + ry)) / ry;
      return Math.abs(Math.hypot(nx, ny) - 1) * Math.min(rx, ry) <= tol;
    }
    case "line":
    case "arrow":
      return distanceToSegment(point, ann.from, ann.to) <= tol + STROKE_WIDTHS[idx];
    case "pen":
    case "highlighter": {
      const w = (ann.kind === "highlighter" ? HIGHLIGHT_WIDTHS : STROKE_WIDTHS)[idx];
      const pts = ann.points;
      if (pts.length === 1) return Math.hypot(point.x - pts[0].x, point.y - pts[0].y) <= tol + w;
      for (let i = 1; i < pts.length; i += 1) {
        if (distanceToSegment(point, pts[i - 1], pts[i]) <= tol + w / 2) return true;
      }
      return false;
    }
    default:
      return pointInsideRect(annotationBounds(ann), point, 2);
  }
}

export function annotationAt(list: readonly Annotation[], point: Point): Annotation | null {
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (hitAnnotation(list[i], point)) return list[i];
  }
  return null;
}

export function moveAnnotation(ann: Annotation, dx: number, dy: number): Annotation {
  const shift = (p: Point): Point => ({ x: p.x + dx, y: p.y + dy });
  switch (ann.kind) {
    case "pen":
    case "highlighter":
      return { ...ann, points: ann.points.map(shift) };
    case "text":
    case "step":
      return { ...ann, at: shift(ann.at) };
    default:
      return { ...ann, from: shift(ann.from), to: shift(ann.to) };
  }
}

const MIN_SELECTION_EDGE = 4;
const MAX_BLUR_SURFACE_DIM = 4096;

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

/**
 * Pure helper for keyboard arrow nudging and Alt+Arrow right/bottom edge resizing.
 */
export function nudgeSelectionRect(
  rect: Rect,
  key: string,
  step: number,
  bounds: { w: number; h: number },
  resizeEdge: boolean,
): Rect {
  if (!Number.isFinite(step) || step <= 0 || bounds.w <= 0 || bounds.h <= 0) {
    return { ...rect };
  }

  if (resizeEdge) {
    const minW = Math.min(MIN_SELECTION_EDGE, bounds.w);
    const minH = Math.min(MIN_SELECTION_EDGE, bounds.h);
    const maxW = Math.max(minW, bounds.w - rect.x);
    const maxH = Math.max(minH, bounds.h - rect.y);
    switch (key) {
      case "ArrowRight":
        return { ...rect, w: Math.max(minW, Math.min(maxW, rect.w + step)) };
      case "ArrowLeft":
        return { ...rect, w: Math.max(minW, Math.min(maxW, rect.w - step)) };
      case "ArrowDown":
        return { ...rect, h: Math.max(minH, Math.min(maxH, rect.h + step)) };
      case "ArrowUp":
        return { ...rect, h: Math.max(minH, Math.min(maxH, rect.h - step)) };
      default:
        return { ...rect };
    }
  }

  const maxX = Math.max(0, bounds.w - rect.w);
  const maxY = Math.max(0, bounds.h - rect.h);
  switch (key) {
    case "ArrowLeft":
      return { ...rect, x: Math.max(0, Math.min(maxX, rect.x - step)) };
    case "ArrowRight":
      return { ...rect, x: Math.max(0, Math.min(maxX, rect.x + step)) };
    case "ArrowUp":
      return { ...rect, y: Math.max(0, Math.min(maxY, rect.y - step)) };
    case "ArrowDown":
      return { ...rect, y: Math.max(0, Math.min(maxY, rect.y + step)) };
    default:
      return { ...rect };
  }
}

export function isMeaningfulAnnotation(ann: Annotation): boolean {
  if (ann.kind === "step") return true;
  if (ann.kind === "text") return ann.text.trim().length > 0;
  if ("points" in ann) return ann.points.length >= 1;
  const dx = ann.to.x - ann.from.x;
  const dy = ann.to.y - ann.from.y;
  return Math.hypot(dx, dy) >= 3;
}

export function clearCanvasSurface(canvas: HTMLCanvasElement | null): void {
  if (!canvas) return;
  if (canvas.width !== 0) canvas.width = 0;
  if (canvas.height !== 0) canvas.height = 0;
}

function getSourceDimensions(source: HTMLImageElement | HTMLCanvasElement): {
  w: number;
  h: number;
} {
  if (source instanceof HTMLImageElement) {
    return { w: source.naturalWidth, h: source.naturalHeight };
  }
  return { w: source.width, h: source.height };
}

function drawArrowHead(
  ctx: CanvasRenderingContext2D,
  from: Point,
  to: Point,
  headLen: number,
) {
  const angle = Math.atan2(to.y - from.y, to.x - from.x);
  const spread = Math.PI / 7;
  ctx.beginPath();
  ctx.moveTo(to.x, to.y);
  ctx.lineTo(
    to.x - headLen * Math.cos(angle - spread),
    to.y - headLen * Math.sin(angle - spread),
  );
  ctx.lineTo(
    to.x - headLen * Math.cos(angle + spread),
    to.y - headLen * Math.sin(angle + spread),
  );
  ctx.closePath();
  ctx.fill();
}

function drawSmoothStroke(ctx: CanvasRenderingContext2D, points: readonly Point[]) {
  if (points.length === 0) return;
  ctx.beginPath();
  ctx.moveTo(points[0].x, points[0].y);
  if (points.length === 1) {
    ctx.lineTo(points[0].x + 0.01, points[0].y);
  } else {
    for (let i = 1; i < points.length - 1; i += 1) {
      const midX = (points[i].x + points[i + 1].x) / 2;
      const midY = (points[i].y + points[i + 1].y) / 2;
      ctx.quadraticCurveTo(points[i].x, points[i].y, midX, midY);
    }
    const last = points[points.length - 1];
    ctx.lineTo(last.x, last.y);
  }
  ctx.stroke();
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

/**
 * Draws a Gaussian-blurred rectangle sampled from `sourceImg` using padded overscan
 * so edges never bleed dark or transparent borders. Falls back to multi-pass smooth
 * downscale/upscale blur when Canvas 2D `ctx.filter` is unsupported.
 */
export function drawBlurRect(
  ctx: CanvasRenderingContext2D,
  sourceImg: HTMLImageElement | HTMLCanvasElement,
  x: number,
  y: number,
  w: number,
  h: number,
  radius: number,
  sourceScaleX = 1,
  sourceScaleY = 1,
): void {
  if (w < 2 || h < 2 || radius <= 0) return;
  const srcDim = getSourceDimensions(sourceImg);
  if (srcDim.w <= 0 || srcDim.h <= 0) return;

  const margin = Math.ceil(radius * 2);
  const padX = x - margin;
  const padY = y - margin;
  const padW = w + margin * 2;
  const padH = h + margin * 2;

  const rawW = Math.max(1, Math.round(padW * sourceScaleX));
  const rawH = Math.max(1, Math.round(padH * sourceScaleY));
  const downCap = Math.min(1, MAX_BLUR_SURFACE_DIM / Math.max(rawW, rawH));
  const bufW = Math.max(1, Math.round(rawW * downCap));
  const bufH = Math.max(1, Math.round(rawH * downCap));

  const srcX = padX * sourceScaleX;
  const srcY = padY * sourceScaleY;
  const srcW = padW * sourceScaleX;
  const srcH = padH * sourceScaleY;

  const clampedX0 = Math.max(0, Math.min(srcDim.w - 1, srcX));
  const clampedY0 = Math.max(0, Math.min(srcDim.h - 1, srcY));
  const clampedX1 = Math.max(clampedX0 + 1, Math.min(srcDim.w, srcX + srcW));
  const clampedY1 = Math.max(clampedY0 + 1, Math.min(srcDim.h, srcY + srcH));
  const clampedW = clampedX1 - clampedX0;
  const clampedH = clampedY1 - clampedY0;

  const rawCanvas = document.createElement("canvas");
  rawCanvas.width = bufW;
  rawCanvas.height = bufH;
  const rctx = rawCanvas.getContext("2d");
  if (!rctx) return;

  // Stretch-fill clamped pixels underneath so overscan outside image bounds keeps edge tones.
  rctx.imageSmoothingEnabled = true;
  rctx.drawImage(sourceImg, clampedX0, clampedY0, clampedW, clampedH, 0, 0, bufW, bufH);
  const offsetX = ((clampedX0 - srcX) / srcW) * bufW;
  const offsetY = ((clampedY0 - srcY) / srcH) * bufH;
  const alignedW = (clampedW / srcW) * bufW;
  const alignedH = (clampedH / srcH) * bufH;
  rctx.drawImage(
    sourceImg,
    clampedX0,
    clampedY0,
    clampedW,
    clampedH,
    offsetX,
    offsetY,
    alignedW,
    alignedH,
  );

  const blurPx = Math.max(1, radius * ((sourceScaleX + sourceScaleY) / 2) * downCap);
  const outCanvas = document.createElement("canvas");
  outCanvas.width = bufW;
  outCanvas.height = bufH;
  const octx = outCanvas.getContext("2d");
  if (!octx) return;

  if (typeof octx.filter === "string") {
    octx.filter = `blur(${blurPx.toFixed(2)}px)`;
    octx.drawImage(rawCanvas, 0, 0, bufW, bufH);
    octx.filter = "none";
  } else {
    // Multi-pass smooth downscale/upscale fallback for engines lacking CanvasRenderingContext2D.filter.
    const factor = Math.max(2, Math.min(18, Math.round(blurPx * 0.75)));
    const smallW = Math.max(1, Math.round(bufW / factor));
    const smallH = Math.max(1, Math.round(bufH / factor));
    const mid = document.createElement("canvas");
    mid.width = smallW;
    mid.height = smallH;
    const mctx = mid.getContext("2d");
    if (!mctx) return;
    mctx.imageSmoothingEnabled = true;
    mctx.imageSmoothingQuality = "high";
    octx.imageSmoothingEnabled = true;
    octx.imageSmoothingQuality = "high";
    mctx.drawImage(rawCanvas, 0, 0, bufW, bufH, 0, 0, smallW, smallH);
    octx.drawImage(mid, 0, 0, smallW, smallH, 0, 0, bufW, bufH);
    mctx.clearRect(0, 0, smallW, smallH);
    mctx.drawImage(outCanvas, 0, 0, bufW, bufH, 0, 0, smallW, smallH);
    octx.clearRect(0, 0, bufW, bufH);
    octx.drawImage(mid, 0, 0, smallW, smallH, 0, 0, bufW, bufH);
  }

  ctx.save();
  ctx.beginPath();
  ctx.rect(x, y, w, h);
  ctx.clip();
  ctx.drawImage(outCanvas, 0, 0, bufW, bufH, padX, padY, padW, padH);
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
      const dist = Math.hypot(ann.to.x - ann.from.x, ann.to.y - ann.from.y);
      const headLen = Math.min(dist, sw * 3 + 10 * scale);
      const angle = Math.atan2(ann.to.y - ann.from.y, ann.to.x - ann.from.x);
      const lineEnd = {
        x: ann.to.x - Math.cos(angle) * headLen * 0.8,
        y: ann.to.y - Math.sin(angle) * headLen * 0.8,
      };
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
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = STROKE_WIDTHS[sizeIdx] * scale;
      drawSmoothStroke(ctx, ann.points);
      break;
    }
    case "highlighter": {
      ctx.globalAlpha = 0.4;
      ctx.lineCap = "square";
      ctx.strokeStyle = ann.color;
      ctx.lineWidth = HIGHLIGHT_WIDTHS[sizeIdx] * scale;
      drawSmoothStroke(ctx, ann.points);
      break;
    }
    case "mosaic": {
      const r = normalizeRect(ann.from, ann.to);
      drawMosaicRect(ctx, source, r, MOSAIC_BLOCKS[sizeIdx] * scale, sourceScaleX, sourceScaleY);
      break;
    }
    case "blur": {
      const r = normalizeRect(ann.from, ann.to);
      drawBlurRect(
        ctx,
        source,
        r.x,
        r.y,
        r.w,
        r.h,
        BLUR_RADII[sizeIdx] * scale,
        sourceScaleX,
        sourceScaleY,
      );
      break;
    }
    case "text": {
      const lineHeight = TEXT_SIZES[sizeIdx] * scale * TEXT_LINE_HEIGHT;
      ctx.font = textFont(sizeIdx, scale);
      ctx.textBaseline = "top";
      ctx.fillStyle = ann.color;
      const lines = ann.text.split(/\r?\n/);
      lines.forEach((line, idx) => {
        ctx.fillText(line, ann.at.x, ann.at.y + idx * lineHeight);
      });
      break;
    }
    case "step": {
      const radius = STEP_RADII[sizeIdx] * scale;
      ctx.fillStyle = ann.color;
      ctx.beginPath();
      ctx.arc(ann.at.x, ann.at.y, radius, 0, Math.PI * 2);
      ctx.fill();
      ctx.fillStyle =
        ann.color === "#FFFFFF" || ann.color === "#FFCC00" ? "#000000" : "#FFFFFF";
      ctx.font = `600 ${Math.round(radius * 1.15)}px Inter, -apple-system, BlinkMacSystemFont, system-ui, sans-serif`;
      ctx.textAlign = "center";
      ctx.textBaseline = "middle";
      ctx.fillText(String(ann.num), ann.at.x, ann.at.y + radius * 0.05);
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

/**
 * Renders the committed annotations (and optionally the base image) into a reusable
 * offscreen cache canvas so pointermove draft frames only blit the cache + active draft.
 */
export function renderCommittedLayer(
  cacheCanvas: HTMLCanvasElement,
  img: HTMLImageElement | HTMLCanvasElement,
  annotations: readonly Annotation[],
  width: number,
  height: number,
  options?: {
    includeBaseImage?: boolean;
    scale?: number;
    dpr?: number;
    sourceScaleX?: number;
    sourceScaleY?: number;
  },
): boolean {
  if (width <= 0 || height <= 0) return false;
  const dpr = options?.dpr ?? 1;
  const pixelW = Math.max(1, Math.round(width * dpr));
  const pixelH = Math.max(1, Math.round(height * dpr));
  if (cacheCanvas.width !== pixelW || cacheCanvas.height !== pixelH) {
    cacheCanvas.width = pixelW;
    cacheCanvas.height = pixelH;
  }
  const ctx = cacheCanvas.getContext("2d");
  if (!ctx) return false;
  ctx.setTransform(1, 0, 0, 1, 0, 0);
  ctx.clearRect(0, 0, pixelW, pixelH);
  ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
  if (options?.includeBaseImage !== false) {
    ctx.drawImage(img, 0, 0, width, height);
  }
  if (annotations.length > 0) {
    drawAnnotations(
      ctx,
      annotations,
      img,
      options?.scale ?? 1,
      options?.sourceScaleX ?? 1,
      options?.sourceScaleY ?? 1,
    );
  }
  return true;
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
  { id: "line", label: "直线", shortcut: "L", icon: Minus },
  { id: "arrow", label: "箭头", shortcut: "A", icon: ArrowUpRight },
  { id: "pen", label: "画笔", shortcut: "P", icon: Pencil },
  { id: "highlighter", label: "荧光笔", shortcut: "M", icon: Highlighter },
  { id: "text", label: "文字", shortcut: "T", icon: Type },
  { id: "mosaic", label: "马赛克", shortcut: "X", icon: Grid2x2 },
  { id: "blur", label: "模糊", shortcut: "B", icon: Droplet },
  { id: "step", label: "序号", shortcut: "N", icon: ListOrdered },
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
  const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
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

  // Release offscreen cache memory on unmount
  useEffect(() => {
    return () => {
      clearCanvasSurface(committedCanvasRef.current);
      committedCanvasRef.current = null;
    };
  }, []);

  // Scale stroke proportionally when editing huge Retina captures
  const densityScale = imgSize
    ? Math.max(1, Math.min(2.6, Math.max(imgSize.width, imgSize.height) / 1100))
    : 1;

  // Load image whenever source dataUrl changes
  useEffect(() => {
    let cancelled = false;
    const img = new Image();
    img.onload = () => {
      if (cancelled) return;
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
    return () => {
      cancelled = true;
    };
  }, [imageDataUrl]);

  // Rebuild committed offscreen layer ONLY when base image, dimensions, or committed annotations change
  useEffect(() => {
    const img = imgRef.current;
    if (!img || !imgSize) {
      clearCanvasSurface(committedCanvasRef.current);
      return;
    }
    if (!committedCanvasRef.current) {
      committedCanvasRef.current = document.createElement("canvas");
    }
    renderCommittedLayer(
      committedCanvasRef.current,
      img,
      annotations,
      imgSize.width,
      imgSize.height,
      { includeBaseImage: true, scale: densityScale },
    );
  }, [annotations, densityScale, imgSize, imageDataUrl]);

  // Fast composite frame: blit cached committed layer + draw only active draft & crop mask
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

    const cache = committedCanvasRef.current;
    if (cache && cache.width === imgSize.width && cache.height === imgSize.height) {
      ctx.drawImage(cache, 0, 0);
    } else {
      ctx.drawImage(img, 0, 0);
      drawAnnotations(ctx, annotations, img, densityScale);
    }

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

  const annotationsRef = useRef(annotations);
  annotationsRef.current = annotations;

  const commit = useCallback((next: Annotation[]) => {
    const prev = annotationsRef.current;
    annotationsRef.current = next;
    setUndoStack((u) => [...u.slice(-49), prev]);
    setRedoStack([]);
    setAnnotations(next);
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
    const cache = committedCanvasRef.current;
    const hasPendingText = Boolean(editingText && editingText.value.trim());
    if (!hasPendingText && cache && cache.width === imgSize.width && cache.height === imgSize.height) {
      return cache.toDataURL("image/png");
    }
    const out = document.createElement("canvas");
    out.width = imgSize.width;
    out.height = imgSize.height;
    const ctx = out.getContext("2d");
    if (!ctx) return null;
    if (cache && cache.width === imgSize.width && cache.height === imgSize.height) {
      ctx.drawImage(cache, 0, 0);
    } else {
      ctx.drawImage(img, 0, 0);
      drawAnnotations(ctx, annotations, img, densityScale);
    }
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
    const sx = Math.max(0, Math.round(cropRect.x));
    const sy = Math.max(0, Math.round(cropRect.y));
    const sw = Math.min(imgSize.width - sx, Math.round(cropRect.w));
    const sh = Math.min(imgSize.height - sy, Math.round(cropRect.h));
    if (sw < 4 || sh < 4) return;

    let source: HTMLCanvasElement;
    const cache = committedCanvasRef.current;
    if (cache && cache.width === imgSize.width && cache.height === imgSize.height) {
      source = cache;
    } else {
      source = document.createElement("canvas");
      renderCommittedLayer(source, img, annotations, imgSize.width, imgSize.height, {
        includeBaseImage: true,
        scale: densityScale,
      });
    }

    const cropped = document.createElement("canvas");
    cropped.width = sw;
    cropped.height = sh;
    cropped.getContext("2d")?.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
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
      if (e.isComposing || e.keyCode === 229) return;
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
        const hit =
          key === "h"
            ? TOOL_BUTTONS.find((t) => t.id === "highlighter")
            : TOOL_BUTTONS.find((t) => t.shortcut.toLowerCase() === key);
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
      const to = e.shiftKey ? constrainShape(draft.kind, draft.from, pt) : pt;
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

  const showColorBar =
    tool !== "select" && tool !== "crop" && tool !== "mosaic" && tool !== "blur";
  const showSizeBar = tool !== "select" && tool !== "crop";
  const sizeLabels =
    tool === "mosaic" || tool === "blur"
      ? ["弱强度", "中强度", "强强度"]
      : tool === "text"
        ? ["小字号", "中字号", "大字号"]
        : ["细线条", "中线条", "粗线条"];

  return (
    <div className={`flex h-full min-h-0 flex-col gap-2.5 ${className}`}>
      {/* Devoo-aligned Annotation Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-black/[0.08] bg-[#FDFDF8]/95 px-2 py-1 text-black/88 shadow-xs dark:border-white/10 dark:bg-[#1F1F1F]/95 dark:text-white/82">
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
                className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#417CDD] ${
                  active
                    ? "bg-black/[0.08] text-[#1F1F1E] dark:bg-white/12 dark:text-[#EEEEEE]"
                    : "bg-transparent text-black/56 hover:bg-black/[0.05] hover:text-black/88 dark:text-white/55 dark:hover:bg-white/[0.06] dark:hover:text-white/85"
                }`}
              >
                <Icon className="h-[15px] w-[15px]" />
              </button>
            );
          })}

          <span className="mx-1 h-4 w-px bg-black/[0.08] dark:bg-white/10" />

          {/* Stroke / Strength size dots */}
          {showSizeBar && (
            <div className="flex items-center gap-0.5">
              {[0, 1, 2].map((s) => (
                <button
                  key={s}
                  type="button"
                  title={sizeLabels[s]}
                  aria-label={sizeLabels[s]}
                  aria-pressed={size === s}
                  onClick={() => setSize(s)}
                  className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#417CDD] ${
                    size === s
                      ? "bg-black/[0.08] text-[#1F1F1E] dark:bg-white/12 dark:text-[#EEEEEE]"
                      : "text-black/56 hover:bg-black/[0.05] hover:text-black/88 dark:text-white/55 dark:hover:bg-white/[0.06] dark:hover:text-white/85"
                  }`}
                >
                  <span
                    className="rounded-full bg-current"
                    style={{ width: 4 + s * 3, height: 4 + s * 3 }}
                  />
                </button>
              ))}
            </div>
          )}

          {/* Color swatches */}
          {showColorBar && (
            <>
              <span className="mx-1 h-4 w-px bg-black/[0.08] dark:bg-white/10" />
              <div className="flex items-center gap-0.5">
                {ANNOTATION_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    title={c.label}
                    aria-label={`颜色 ${c.label}`}
                    aria-pressed={color === c.hex}
                    onClick={() => setColor(c.hex)}
                    className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[#417CDD] ${
                      color === c.hex
                        ? "bg-black/[0.08] ring-1 ring-black/22 dark:bg-white/15 dark:ring-white/30"
                        : "bg-transparent hover:bg-black/[0.05] dark:hover:bg-white/10"
                    }`}
                  >
                    <span
                      className="h-4 w-4 rounded-full border border-black/15 dark:border-white/25"
                      style={{ backgroundColor: c.hex }}
                    />
                  </button>
                ))}
              </div>
            </>
          )}

          <span className="mx-1 h-4 w-px bg-black/[0.08] dark:bg-white/10" />

          {/* Undo / Redo / Reset */}
          <button
            type="button"
            disabled={undoStack.length === 0}
            onClick={undo}
            title="撤销 (⌘Z)"
            aria-label="撤销"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-black/56 transition-colors hover:bg-black/[0.05] hover:text-black/88 disabled:cursor-default disabled:opacity-35 dark:text-white/55 dark:hover:bg-white/[0.06] dark:hover:text-white/85"
          >
            <Undo2 className="h-[15px] w-[15px]" />
          </button>
          <button
            type="button"
            disabled={redoStack.length === 0}
            onClick={redo}
            title="重做 (⌘⇧Z)"
            aria-label="重做"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-black/56 transition-colors hover:bg-black/[0.05] hover:text-black/88 disabled:cursor-default disabled:opacity-35 dark:text-white/55 dark:hover:bg-white/[0.06] dark:hover:text-white/85"
          >
            <Redo2 className="h-[15px] w-[15px]" />
          </button>
          <button
            type="button"
            disabled={annotations.length === 0}
            onClick={resetAnnotations}
            title="清空所有标注"
            aria-label="清空所有标注"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-black/56 transition-colors hover:bg-black/[0.05] hover:text-rose-500 disabled:cursor-default disabled:opacity-35 dark:text-white/55 dark:hover:bg-white/[0.06] dark:hover:text-rose-400"
          >
            <RotateCcw className="h-[15px] w-[15px]" />
          </button>
        </div>

        {toolbarExtra && <div className="flex items-center gap-1.5">{toolbarExtra}</div>}
      </div>

      {/* Crop confirmation bar */}
      {cropRect && cropRect.w >= 6 && cropRect.h >= 6 && !cropAnchor && (
        <div className="flex shrink-0 items-center justify-between rounded-2xl border border-[var(--accent)]/30 bg-[var(--accent)]/8 px-3.5 py-1.5 text-[12px]">
          <span className="font-mono text-[var(--text-primary)] tabular-nums">
            裁剪区域：{Math.round(cropRect.w)} × {Math.round(cropRect.h)} px
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => setCropRect(null)}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover)]"
            >
              <X className="h-3 w-3" />
              取消
            </button>
            <button
              type="button"
              onClick={applyCrop}
              className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-[var(--cta-bg)] px-3 py-1 text-[11px] font-medium text-[var(--cta-fg)] hover:bg-[var(--cta-bg-hover)]"
            >
              <Check className="h-3 w-3" />
              应用裁剪 (↵)
            </button>
          </div>
        </div>
      )}

      {/* Main Canvas Stage */}
      <div className="bg-checkerboard relative flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-2xl border border-[var(--border-color)] p-4">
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
                caretColor: color,
                outline: "1px dashed #FFFFFF",
                outlineOffset: 3,
              }}
              className="absolute z-20 min-w-[48px] resize-none overflow-hidden border-0 bg-transparent p-0 text-[16px] leading-[1.25] font-medium focus:shadow-none focus:outline-dashed"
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
