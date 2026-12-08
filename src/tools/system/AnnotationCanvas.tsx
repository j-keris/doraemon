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
import { Button } from "@/components/ui";
import {
  ANNOTATION_COLORS,
  clearCanvasSurface,
  constrainShape,
  drawAnnotation,
  drawAnnotations,
  isMeaningfulAnnotation,
  nextAnnotationId,
  nextStepNumber,
  normalizeRect,
  releaseAnnotationScratchCanvases,
  renderCommittedLayer,
  type Annotation,
  type AnnotationTool,
  type Point,
  type Rect,
} from "@/lib/annotationEngine";

export * from "@/lib/annotationEngine";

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
  const moveRafRef = useRef<number | null>(null);
  const pendingMoveRef = useRef<{ pt: Point; shiftKey: boolean; strokePts: Point[] } | null>(null);
  const cachedRectRef = useRef<DOMRect | null>(null);
  const textEditSeqRef = useRef(0);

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
  const [editingText, setEditingText] = useState<{ id: number; at: Point; value: string } | null>(
    null,
  );

  // Release main + offscreen canvas memory on unmount
  useEffect(() => {
    return () => {
      if (moveRafRef.current !== null) cancelAnimationFrame(moveRafRef.current);
      clearCanvasSurface(canvasRef.current);
      clearCanvasSurface(committedCanvasRef.current);
      committedCanvasRef.current = null;
      cachedRectRef.current = null;
      releaseAnnotationScratchCanvases();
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
      drawAnnotation(ctx, draft, img, densityScale, 1, 1, true);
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

  const editingTextId = editingText?.id ?? null;
  useEffect(() => {
    if (editingTextId === null) return;
    const raf = requestAnimationFrame(() => textInputRef.current?.focus());
    return () => cancelAnimationFrame(raf);
  }, [editingTextId]);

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
    try {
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
    } finally {
      clearCanvasSurface(out);
    }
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
    let tempSource: HTMLCanvasElement | null = null;
    const cache = committedCanvasRef.current;
    if (cache && cache.width === imgSize.width && cache.height === imgSize.height) {
      source = cache;
    } else {
      tempSource = document.createElement("canvas");
      source = tempSource;
      renderCommittedLayer(source, img, annotations, imgSize.width, imgSize.height, {
        includeBaseImage: true,
        scale: densityScale,
      });
    }

    const cropped = document.createElement("canvas");
    cropped.width = sw;
    cropped.height = sh;
    let dataUrl = "";
    try {
      cropped.getContext("2d")?.drawImage(source, sx, sy, sw, sh, 0, 0, sw, sh);
      dataUrl = cropped.toDataURL("image/png");
    } finally {
      clearCanvasSurface(cropped);
      if (tempSource) clearCanvasSurface(tempSource);
    }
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

  const toImagePoint = (
    e: React.PointerEvent<HTMLCanvasElement>,
    rectOverride?: DOMRect | null,
  ): Point | null => {
    const canvas = canvasRef.current;
    if (!canvas || !imgSize) return null;
    const rect = rectOverride ?? cachedRectRef.current ?? canvas.getBoundingClientRect();
    if (rect.width === 0 || rect.height === 0) return null;
    return {
      x: Math.max(
        0,
        Math.min(imgSize.width, ((e.clientX - rect.left) / rect.width) * imgSize.width),
      ),
      y: Math.max(
        0,
        Math.min(imgSize.height, ((e.clientY - rect.top) / rect.height) * imgSize.height),
      ),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (e.button !== 0) return;
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    pendingMoveRef.current = null;
    if (editingText) {
      commitText();
      return;
    }
    const canvas = canvasRef.current;
    const rect = canvas ? canvas.getBoundingClientRect() : null;
    cachedRectRef.current = rect;
    const pt = toImagePoint(e, rect);
    if (!pt || tool === "select") {
      cachedRectRef.current = null;
      return;
    }

    if (tool === "text") {
      cachedRectRef.current = null;
      setEditingText({ id: ++textEditSeqRef.current, at: pt, value: "" });
      return;
    }
    if (tool === "step") {
      cachedRectRef.current = null;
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

  const applyPendingPointerMove = useCallback(
    (payload: { pt: Point; shiftKey: boolean; strokePts: Point[] }) => {
      if (cropAnchor) {
        setCropRect(normalizeRect(cropAnchor, payload.pt));
        return;
      }
      setDraft((cur) => {
        if (!cur) return cur;
        if ("points" in cur) {
          if (payload.strokePts.length === 0) return cur;
          return { ...cur, points: [...cur.points, ...payload.strokePts] };
        }
        if ("from" in cur) {
          const to = payload.shiftKey ? constrainShape(cur.kind, cur.from, payload.pt) : payload.pt;
          return { ...cur, to };
        }
        return cur;
      });
    },
    [cropAnchor],
  );

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!cropAnchor && !draft) return;
    const pt = toImagePoint(e);
    if (!pt) return;
    const prev = pendingMoveRef.current;
    const strokePts = prev ? prev.strokePts : [];
    const last = strokePts[strokePts.length - 1];
    if (!last || Math.hypot(pt.x - last.x, pt.y - last.y) >= 1.5) {
      strokePts.push(pt);
    }
    pendingMoveRef.current = { pt, shiftKey: e.shiftKey, strokePts };
    if (moveRafRef.current === null) {
      moveRafRef.current = requestAnimationFrame(() => {
        moveRafRef.current = null;
        const payload = pendingMoveRef.current;
        pendingMoveRef.current = null;
        if (payload) applyPendingPointerMove(payload);
      });
    }
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    cachedRectRef.current = null;
    if (e.currentTarget.hasPointerCapture(e.pointerId)) {
      e.currentTarget.releasePointerCapture(e.pointerId);
    }
    if (moveRafRef.current !== null) {
      cancelAnimationFrame(moveRafRef.current);
      moveRafRef.current = null;
    }
    const pending = pendingMoveRef.current;
    pendingMoveRef.current = null;
    if (cropAnchor) {
      const finalRect = pending ? normalizeRect(cropAnchor, pending.pt) : cropRect;
      setCropAnchor(null);
      setCropRect(finalRect && finalRect.w >= 6 && finalRect.h >= 6 ? finalRect : null);
      return;
    }
    if (!draft) return;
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
      commit([...annotations, finalDraft]);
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
    <div className={`flex min-h-0 flex-1 flex-col gap-2.5 ${className}`}>
      {/* Annotation Toolbar */}
      <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1.5 text-[var(--text-primary)] [box-shadow:var(--card-shadow)]">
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
                className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                  active
                    ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                    : "bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                }`}
              >
                <Icon className="h-[15px] w-[15px]" />
              </button>
            );
          })}

          <span className="mx-1 h-4 w-px bg-[var(--border-color)]" />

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
                  className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                    size === s
                      ? "bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
              <span className="mx-1 h-4 w-px bg-[var(--border-color)]" />
              <div className="flex items-center gap-0.5">
                {ANNOTATION_COLORS.map((c) => (
                  <button
                    key={c.hex}
                    type="button"
                    title={c.label}
                    aria-label={`颜色 ${c.label}`}
                    aria-pressed={color === c.hex}
                    onClick={() => setColor(c.hex)}
                    className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full border-none outline-none transition-colors focus-visible:ring-2 focus-visible:ring-[var(--accent)] ${
                      color === c.hex
                        ? "bg-[var(--bg-hover)] ring-1 ring-[var(--border-strong)]"
                        : "bg-transparent hover:bg-[var(--bg-hover)]"
                    }`}
                  >
                    <span
                      className="h-4 w-4 rounded-full border border-[var(--border-color)]"
                      style={{ backgroundColor: c.hex }}
                    />
                  </button>
                ))}
              </div>
            </>
          )}

          <span className="mx-1 h-4 w-px bg-[var(--border-color)]" />

          {/* Undo / Redo / Reset */}
          <button
            type="button"
            disabled={undoStack.length === 0}
            onClick={undo}
            title="撤销 (⌘Z)"
            aria-label="撤销"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-35"
          >
            <Undo2 className="h-[15px] w-[15px]" />
          </button>
          <button
            type="button"
            disabled={redoStack.length === 0}
            onClick={redo}
            title="重做 (⌘⇧Z)"
            aria-label="重做"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-default disabled:opacity-35"
          >
            <Redo2 className="h-[15px] w-[15px]" />
          </button>
          <button
            type="button"
            disabled={annotations.length === 0}
            onClick={resetAnnotations}
            title="清空所有标注"
            aria-label="清空所有标注"
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition-colors hover:bg-rose-500/10 hover:text-rose-500 disabled:cursor-default disabled:opacity-35"
          >
            <RotateCcw className="h-[15px] w-[15px]" />
          </button>
        </div>

        {toolbarExtra && <div className="flex items-center gap-1.5">{toolbarExtra}</div>}
      </div>

      {/* Crop confirmation bar */}
      {cropRect && cropRect.w >= 6 && cropRect.h >= 6 && !cropAnchor && (
        <div className="flex shrink-0 items-center justify-between rounded-xl border border-[var(--accent-border)] bg-[var(--accent-soft)] px-3.5 py-2 text-[12px]">
          <span className="font-mono text-[var(--text-primary)] tabular-nums">
            裁剪区域：{Math.round(cropRect.w)} × {Math.round(cropRect.h)} px
          </span>
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="secondary" onClick={() => setCropRect(null)}>
              <X className="h-3 w-3" />
              取消
            </Button>
            <Button size="xs" variant="primary" onClick={applyCrop}>
              <Check className="h-3 w-3" />
              应用裁剪 (↵)
            </Button>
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
            onPointerCancel={handlePointerUp}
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
          <div className="pointer-events-none absolute right-3 bottom-3 rounded-full border border-[var(--border-color)] bg-[var(--bg-glass)] px-2.5 py-0.5 font-mono text-[11px] text-[var(--text-muted)] shadow-xs backdrop-blur tabular-nums">
            {imgSize.width} × {imgSize.height} px · {annotations.length} 处标注
          </div>
        )}
      </div>
    </div>
  );
});
