import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { LogicalSize, getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  Copy,
  Download,
  MousePointerClick,
  ScanText,
  Square,
  X,
} from "lucide-react";
import {
  SCREENSHOT_OVERLAY,
  canvasToPngDataUrlAsync,
  clearCanvasSurface,
  isPreciseWheel,
  pinchZoomFactor,
} from "@/lib/annotationEngine";
import { api, copyImageDataUrl, isTauri, pickSavePath, toAssetUrl } from "@/lib/tauri";
import { useWindowReveal } from "@/lib/useWindowReveal";
import { useAppStore } from "@/store/useAppStore";
import type { PinItem } from "@/types/tools";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;
const WHEEL_STEP = 40;
const ZOOM_BADGE_MS = 900;

interface PinNotice {
  text: string;
  tone: "info" | "success" | "error";
}

export default function PinWindow({ pinId }: { pinId: string }) {
  const isDark = useAppStore((s) => s.resolvedTheme === "dark");
  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);

  const [pin, setPin] = useState<PinItem | null>(null);
  const [pinSettled, setPinSettled] = useState(() => !isTauri());
  const [imgReady, setImgReady] = useState(false);
  const [zoom, setZoom] = useState(1);
  const [opacity, setOpacity] = useState(1);
  const [showBorder, setShowBorder] = useState(true);
  const [clickThrough, setClickThrough] = useState(false);
  const [showZoomBadge, setShowZoomBadge] = useState(false);
  const [notice, setNotice] = useState<PinNotice | null>(null);
  const [copied, setCopied] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const imgRef = useRef<HTMLImageElement>(null);
  const imgDecodeGenRef = useRef(0);
  const baseSizeRef = useRef<{ width: number; height: number }>({ width: 400, height: 300 });
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const wheelAccumRef = useRef(0);
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const zoomRafRef = useRef<number | null>(null);
  const resizeInFlightRef = useRef(false);
  const pendingZoomRef = useRef<number | null>(null);

  const flashNotice = useCallback((text: string, tone: PinNotice["tone"] = "info") => {
    setNotice({ text, tone });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 1500);
  }, []);

  useEffect(() => {
    if (!pinId) {
      setPinSettled(true);
      return;
    }
    let disposed = false;
    if (isTauri()) {
      setPinSettled(false);
      void api
        .getPinItem(pinId)
        .then((item) => {
          if (disposed) return;
          if (item) {
            setPin(item);
            setClickThrough(item.clickThrough);
            baseSizeRef.current = {
              width: Math.max(80, item.width || window.innerWidth),
              height: Math.max(80, item.height || window.innerHeight),
            };
          }
        })
        .catch(() => {})
        .finally(() => {
          if (!disposed) setPinSettled(true);
        });
    }
    return () => {
      disposed = true;
      if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      if (zoomRafRef.current !== null) cancelAnimationFrame(zoomRafRef.current);
    };
  }, [pinId]);

  const pinImageSrc = useMemo(() => {
    if (!pin) return "";
    return toAssetUrl(pin.imagePath) || pin.dataUrl || "";
  }, [pin]);

  useEffect(() => {
    imgDecodeGenRef.current += 1;
    const gen = imgDecodeGenRef.current;
    if (!pinImageSrc) {
      setImgReady(false);
      return;
    }
    const el = imgRef.current;
    if (el && el.complete && el.naturalWidth > 0) {
      if (typeof el.decode === "function") {
        void el
          .decode()
          .catch(() => {})
          .finally(() => {
            if (imgDecodeGenRef.current === gen) setImgReady(true);
          });
      } else {
        setImgReady(true);
      }
    } else {
      setImgReady(false);
    }
    return () => {
      imgDecodeGenRef.current += 1;
    };
  }, [pinImageSrc]);

  const resolvePinDataUrl = useCallback(async (): Promise<string | null> => {
    if (!pin) return null;
    if (pin.dataUrl) return pin.dataUrl;
    if (pinImageSrc) {
      try {
        const res = await fetch(pinImageSrc);
        if (res.ok) {
          const blob = await res.blob();
          return await new Promise<string>((resolve, reject) => {
            const reader = new FileReader();
            reader.onload = () => resolve(String(reader.result));
            reader.onerror = () => reject(reader.error ?? new Error("FileReader failed"));
            reader.readAsDataURL(blob);
          });
        }
      } catch {
        // fallback to loaded <img> canvas encode below
      }
    }
    const imgEl = imgRef.current;
    if (imgEl && imgEl.naturalWidth > 0 && imgEl.naturalHeight > 0) {
      const canvas = document.createElement("canvas");
      canvas.width = imgEl.naturalWidth;
      canvas.height = imgEl.naturalHeight;
      try {
        canvas.getContext("2d")?.drawImage(imgEl, 0, 0);
        return await canvasToPngDataUrlAsync(canvas);
      } finally {
        clearCanvasSurface(canvas);
      }
    }
    return null;
  }, [pin, pinImageSrc]);

  const closePin = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await api.closePinWindow(pinId);
    } catch {
      await getCurrentWindow().close().catch(() => {});
    }
  }, [pinId]);

  const flushWindowResize = useCallback(() => {
    if (!isTauri() || resizeInFlightRef.current) return;
    const targetZoom = pendingZoomRef.current;
    if (targetZoom === null) return;
    pendingZoomRef.current = null;
    resizeInFlightRef.current = true;
    const w = Math.max(80, Math.round(baseSizeRef.current.width * targetZoom));
    const h = Math.max(80, Math.round(baseSizeRef.current.height * targetZoom));
    void getCurrentWindow()
      .setSize(new LogicalSize(w, h))
      .catch(() => {
        // fallback gracefully if OS blocks resize
      })
      .finally(() => {
        resizeInFlightRef.current = false;
        if (pendingZoomRef.current !== null) {
          flushWindowResize();
        }
      });
  }, []);

  const applyZoom = useCallback(
    (nextZoomRaw: number) => {
      const next = Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoomRaw)) * 100) / 100;
      zoomRef.current = next;
      pendingZoomRef.current = next;
      if (zoomRafRef.current === null) {
        zoomRafRef.current = requestAnimationFrame(() => {
          zoomRafRef.current = null;
          setZoom(zoomRef.current);
          setShowZoomBadge(true);
          if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
          zoomTimerRef.current = setTimeout(() => setShowZoomBadge(false), ZOOM_BADGE_MS);
          flushWindowResize();
        });
      }
    },
    [flushWindowResize],
  );

  const handleCopy = useCallback(async () => {
    const dataUrl = await resolvePinDataUrl();
    if (!dataUrl) return;
    try {
      await copyImageDataUrl(dataUrl);
      setCopied(true);
      flashNotice("已复制到剪贴板", "success");
      if (copiedTimerRef.current) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopied(false);
      }, 1200);
    } catch (e) {
      flashNotice(`复制失败: ${String(e)}`, "error");
    }
  }, [flashNotice, resolvePinDataUrl]);

  const handleSave = useCallback(async () => {
    if (!pin) return;
    const dataUrl = await resolvePinDataUrl();
    if (!dataUrl) return;
    if (isTauri()) {
      const path = await pickSavePath({
        title: "保存贴图",
        defaultPath: `pin-${pin.id.slice(0, 6)}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) return;
      try {
        await api.saveDataUrlImage(dataUrl, path);
        flashNotice("已保存 PNG", "success");
      } catch (e) {
        flashNotice(`保存失败: ${String(e)}`, "error");
      }
    }
  }, [flashNotice, pin, resolvePinDataUrl]);

  const handleOcr = useCallback(async () => {
    if (!isTauri()) return;
    const dataUrl = await resolvePinDataUrl();
    if (!dataUrl) return;
    try {
      const { emit } = await import("@tauri-apps/api/event");
      await api.showMainWindow("ocr");
      await emit("doraemon://handoff", { target: "ocr", imageDataUrl: dataUrl });
      flashNotice("已发送到 OCR 识字", "info");
    } catch (e) {
      flashNotice(`发送 OCR 失败: ${String(e)}`, "error");
    }
  }, [flashNotice, resolvePinDataUrl]);

  const handleToggleClickThrough = useCallback(async () => {
    const next = !clickThrough;
    setClickThrough(next);
    if (isTauri()) {
      try {
        await api.setPinClickThrough(pinId, next);
        flashNotice(next ? "已开启穿透（可在主窗口恢复）" : "已关闭鼠标穿透", "info");
      } catch (e) {
        setClickThrough(!next);
        flashNotice(`设置失败: ${String(e)}`, "error");
      }
    }
  }, [clickThrough, flashNotice, pinId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = isMac ? e.metaKey : e.ctrlKey;
      const k = e.key.toLowerCase();
      if (e.key === "Escape") {
        void closePin();
      } else if (mod && k === "c") {
        e.preventDefault();
        void handleCopy();
      } else if (mod && k === "s") {
        e.preventDefault();
        void handleSave();
      } else if (mod && k === "o") {
        e.preventDefault();
        void handleOcr();
      } else if (!mod && k === "0") {
        void applyZoom(1);
      } else if (k === "+" || k === "=") {
        void applyZoom(zoomRef.current * 1.1);
      } else if (k === "-") {
        void applyZoom(zoomRef.current / 1.1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyZoom, closePin, handleCopy, handleOcr, handleSave, isMac]);

  useEffect(() => {
    const el = rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      if (clickThrough) return;
      e.preventDefault();
      // macOS trackpad two-finger pinch maps to ctrlKey + wheel
      if (isMac && e.ctrlKey) {
        void applyZoom(zoomRef.current * pinchZoomFactor(e.deltaY));
        return;
      }
      // Ignore smooth two-finger trackpad scroll unless holding Cmd for opacity (matches devoo PinView)
      if (isMac && !e.metaKey && isPreciseWheel(e)) return;
      wheelAccumRef.current += e.deltaY;
      if (Math.abs(wheelAccumRef.current) < WHEEL_STEP) return;
      const step = wheelAccumRef.current < 0 ? 1 : -1;
      wheelAccumRef.current = 0;
      if (isMac ? e.metaKey : e.ctrlKey) {
        setOpacity((o) => Math.max(0.2, Math.min(1, Math.round((o + step * 0.08) * 100) / 100)));
      } else {
        void applyZoom(zoomRef.current * (step > 0 ? 1.1 : 1 / 1.1));
      }
    };
    el.addEventListener("wheel", onWheel, { passive: false });
    return () => el.removeEventListener("wheel", onWheel);
  }, [applyZoom, clickThrough, isMac, pin]);

  const handleStartDrag = (e: React.MouseEvent) => {
    if (!isTauri() || clickThrough || e.button !== 0 || e.detail !== 1) return;
    if ((e.target as HTMLElement | null)?.closest("button, input, textarea, select, a")) return;
    void getCurrentWindow().startDragging().catch(() => {});
  };

  const hudClass =
    "border-white/10 bg-[#181818]/94 text-white/90 shadow-[0_14px_36px_-8px_rgba(0,0,0,0.65)] backdrop-blur-xl";

  const iconBtnClass = "text-white/60 hover:bg-white/[0.1] hover:text-white/95";

  useWindowReveal({
    ready: pinSettled && (!pin || !pinImageSrc || imgReady),
    triggerKey: pin?.id ?? (pinSettled ? "__empty__" : null),
  });

  if (!pin) {
    if (isTauri() && !pinSettled) {
      return null;
    }
    return (
      <div
        onMouseDown={handleStartDrag}
        className="flex h-screen w-screen items-center justify-center rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-glass)] text-[12px] text-[var(--text-secondary)] backdrop-blur-xl"
      >
        加载贴图中…
      </div>
    );
  }

  return (
    <div
      ref={rootRef}
      onMouseDown={handleStartDrag}
      onDoubleClick={() => {
        if (!clickThrough) void closePin();
      }}
      style={{ opacity, cursor: "move", background: SCREENSHOT_OVERLAY.backdrop }}
      className="group fixed inset-0 overflow-hidden select-none"
    >
      <img
        ref={imgRef}
        src={pinImageSrc}
        alt={pin.title}
        decoding="async"
        draggable={false}
        className="absolute inset-0 block h-full w-full cursor-move object-contain"
        onLoad={(e) => {
          const img = e.currentTarget;
          if (!pin.width && img.naturalWidth) {
            baseSizeRef.current = { width: img.naturalWidth, height: img.naturalHeight };
          }
          const gen = imgDecodeGenRef.current;
          if (typeof img.decode === "function") {
            void img
              .decode()
              .catch(() => {})
              .finally(() => {
                if (imgDecodeGenRef.current === gen) setImgReady(true);
              });
          } else {
            setImgReady(true);
          }
        }}
        onError={() => {
          setImgReady(true);
        }}
      />

      {/* Theme-aware crisp 1px inset hairline */}
      {showBorder && (
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            boxShadow: isDark
              ? "inset 0 0 0 1px rgba(255, 255, 255, 0.22)"
              : "inset 0 0 0 1px rgba(0, 0, 0, 0.16)",
          }}
        />
      )}

      {/* Transient zoom readout badge */}
      {showZoomBadge && (
        <div
          className={`pointer-events-none absolute top-2 left-2 rounded-full border px-2.5 py-0.5 font-mono text-[11px] tabular-nums ${hudClass}`}
        >
          {Math.round(zoom * 100)}%
        </div>
      )}

      {/* Status notice pill with tone indicator dot */}
      {notice?.text && (
        <div
          role="status"
          aria-live="polite"
          className={`pointer-events-none absolute bottom-2 left-1/2 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] leading-[1.35] transition-transform duration-150 group-hover:-translate-y-10 ${hudClass}`}
        >
          <span
            className={`h-1.5 w-1.5 shrink-0 rounded-full ${
              notice.tone === "success"
                ? "bg-emerald-400"
                : notice.tone === "error"
                  ? "bg-rose-400"
                  : "bg-[#417CDD]"
            }`}
          />
          <span className="truncate">{notice.text}</span>
        </div>
      )}

      {/* Cindy Charcoal hover micro-toolbar */}
      {!clickThrough && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className={`absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-full border p-1 opacity-0 transition-opacity duration-150 group-hover:opacity-100 ${hudClass}`}
        >
          <input
            type="range"
            min={0.2}
            max={1}
            step={0.05}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
            title={`不透明度 ${Math.round(opacity * 100)}%`}
            className="ml-1.5 h-1 w-14 cursor-pointer accent-[#417CDD]"
          />
          <span className="w-7 text-center font-mono text-[10px] text-white/60 tabular-nums">
            {Math.round(opacity * 100)}%
          </span>
          <span className="mx-0.5 h-3.5 w-px bg-white/10" />
          <button
            type="button"
            onClick={() => setShowBorder((b) => !b)}
            title={showBorder ? "隐藏边框" : "显示边框"}
            aria-label={showBorder ? "隐藏边框" : "显示边框"}
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none transition-colors ${
              showBorder
                ? "bg-[#417CDD]/24 text-[#7CA8F0] ring-1 ring-inset ring-[#417CDD]/42"
                : `bg-transparent ${iconBtnClass}`
            }`}
          >
            <Square className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void handleToggleClickThrough()}
            title="开启鼠标穿透（可在主窗口恢复）"
            aria-label="开启鼠标穿透"
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${iconBtnClass}`}
          >
            <MousePointerClick className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void handleOcr()}
            title="OCR 识字 (⌘O)"
            aria-label="OCR 识字"
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${iconBtnClass}`}
          >
            <ScanText className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            title="复制图片 (⌘C)"
            aria-label="复制图片"
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${iconBtnClass}`}
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            title="保存 PNG (⌘S)"
            aria-label="保存 PNG"
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${iconBtnClass}`}
          >
            <Download className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void closePin()}
            title="关闭贴图 (Esc / 双击)"
            aria-label="关闭贴图"
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent text-white/60 transition-colors hover:bg-rose-500/20 hover:text-rose-300"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}
