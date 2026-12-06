import React, { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  Copy,
  Download,
  MousePointerClick,
  ScanText,
  Square,
  X,
} from "lucide-react";
import { api, copyImageDataUrl, isTauri, pickSavePath } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import {
  SCREENSHOT_OVERLAY,
  isPreciseWheel,
  pinchZoomFactor,
} from "@/tools/system/AnnotationCanvas";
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
  const [zoom, setZoom] = useState(1);
  const [opacity, setOpacity] = useState(1);
  const [showBorder, setShowBorder] = useState(true);
  const [clickThrough, setClickThrough] = useState(false);
  const [showZoomBadge, setShowZoomBadge] = useState(false);
  const [notice, setNotice] = useState<PinNotice | null>(null);
  const [copied, setCopied] = useState(false);

  const rootRef = useRef<HTMLDivElement>(null);
  const baseSizeRef = useRef<{ width: number; height: number }>({ width: 400, height: 300 });
  const zoomRef = useRef(1);
  zoomRef.current = zoom;
  const wheelAccumRef = useRef(0);
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashNotice = useCallback((text: string, tone: PinNotice["tone"] = "info") => {
    setNotice({ text, tone });
    if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    noticeTimerRef.current = setTimeout(() => setNotice(null), 1500);
  }, []);

  useEffect(() => {
    if (!pinId) return;
    if (isTauri()) {
      void api
        .getPinItem(pinId)
        .then((item) => {
          if (item) {
            setPin(item);
            setClickThrough(item.clickThrough);
            baseSizeRef.current = {
              width: Math.max(80, item.width || window.innerWidth),
              height: Math.max(80, item.height || window.innerHeight),
            };
          }
        })
        .catch(() => {});
    }
    return () => {
      if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
      if (noticeTimerRef.current) clearTimeout(noticeTimerRef.current);
    };
  }, [pinId]);

  const closePin = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await api.closePinWindow(pinId);
    } catch {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().close().catch(() => {});
    }
  }, [pinId]);

  const applyZoom = useCallback(async (nextZoomRaw: number) => {
    const next = Math.round(Math.max(MIN_ZOOM, Math.min(MAX_ZOOM, nextZoomRaw)) * 100) / 100;
    zoomRef.current = next;
    setZoom(next);
    setShowZoomBadge(true);
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => setShowZoomBadge(false), ZOOM_BADGE_MS);

    if (isTauri()) {
      try {
        const { getCurrentWindow, LogicalSize } = await import("@tauri-apps/api/window");
        const w = Math.max(80, Math.round(baseSizeRef.current.width * next));
        const h = Math.max(80, Math.round(baseSizeRef.current.height * next));
        await getCurrentWindow().setSize(new LogicalSize(w, h));
      } catch {
        // fallback gracefully if OS blocks resize
      }
    }
  }, []);

  const handleCopy = useCallback(async () => {
    if (!pin?.dataUrl) return;
    try {
      await copyImageDataUrl(pin.dataUrl);
      setCopied(true);
      flashNotice("已复制到剪贴板", "success");
      setTimeout(() => setCopied(false), 1200);
    } catch (e) {
      flashNotice(`复制失败: ${String(e)}`, "error");
    }
  }, [flashNotice, pin?.dataUrl]);

  const handleSave = useCallback(async () => {
    if (!pin?.dataUrl) return;
    if (isTauri()) {
      const path = await pickSavePath({
        title: "保存贴图",
        defaultPath: `pin-${pin.id.slice(0, 6)}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) return;
      try {
        await api.saveDataUrlImage(pin.dataUrl, path);
        flashNotice("已保存 PNG", "success");
      } catch (e) {
        flashNotice(`保存失败: ${String(e)}`, "error");
      }
    }
  }, [flashNotice, pin]);

  const handleOcr = useCallback(async () => {
    if (!pin?.dataUrl || !isTauri()) return;
    try {
      const { emit } = await import("@tauri-apps/api/event");
      await api.showMainWindow("ocr");
      await emit("doraemon://handoff", { target: "ocr", imageDataUrl: pin.dataUrl });
      flashNotice("已发送到 OCR 识字", "info");
    } catch (e) {
      flashNotice(`发送 OCR 失败: ${String(e)}`, "error");
    }
  }, [flashNotice, pin?.dataUrl]);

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

  const pillClass = isDark
    ? "border-white/10 bg-[#1F1F1F]/90 text-white/82"
    : "border-black/[0.08] bg-[#FDFDF8]/90 text-black/88";

  const iconBtnClass = isDark
    ? "text-white/55 hover:bg-white/[0.06] hover:text-white/85"
    : "text-black/56 hover:bg-black/[0.05] hover:text-black/88";

  if (!pin) {
    return (
      <div
        onMouseDown={handleStartDrag}
        className={`flex h-screen w-screen items-center justify-center rounded-xl border text-[12px] ${pillClass}`}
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
        src={pin.dataUrl}
        alt={pin.title}
        draggable={false}
        className="absolute inset-0 block h-full w-full cursor-move object-contain"
        onLoad={(e) => {
          const img = e.currentTarget;
          if (!pin.width && img.naturalWidth) {
            baseSizeRef.current = { width: img.naturalWidth, height: img.naturalHeight };
          }
        }}
      />

      {/* Devoo theme-aware crisp 1px inset hairline */}
      {showBorder && (
        <div
          className="pointer-events-none absolute inset-0"
          style={{
            boxShadow: isDark
              ? "inset 0 0 0 1px rgba(255, 255, 255, 0.22)"
              : "inset 0 0 0 1px rgba(0, 0, 0, 0.18)",
          }}
        />
      )}

      {/* Transient zoom readout pill (matches devoo PinView) */}
      {showZoomBadge && (
        <div
          className={`pointer-events-none absolute top-2 left-2 rounded-full border px-2 py-0.5 font-mono text-[11px] shadow-md tabular-nums ${pillClass}`}
        >
          {Math.round(zoom * 100)}%
        </div>
      )}

      {/* Devoo status notice pill with tone indicator dot */}
      {notice?.text && (
        <div
          role="status"
          aria-live="polite"
          className={`pointer-events-none absolute bottom-2 left-1/2 flex max-w-[calc(100%-16px)] -translate-x-1/2 items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-[11px] leading-[1.35] shadow-md transition-transform duration-150 group-hover:-translate-y-10 ${
            isDark
              ? "border-white/12 bg-[#1F1F1F]/92 text-white/88"
              : "border-black/[0.08] bg-[#FDFDF8]/94 text-black/88"
          }`}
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

      {/* Devoo-styled hover micro-toolbar (preserves all Doraemon pin controls + OCR) */}
      {!clickThrough && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className={`absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-0.5 rounded-xl border p-1 opacity-0 shadow-lg transition-opacity duration-150 group-hover:opacity-100 ${
            isDark
              ? "border-white/10 bg-[#1F1F1F]/95 text-white/82"
              : "border-black/[0.08] bg-[#FDFDF8]/95 text-black/88"
          }`}
        >
          <input
            type="range"
            min={0.2}
            max={1}
            step={0.05}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
            title={`不透明度 ${Math.round(opacity * 100)}%`}
            className={`ml-1 h-1 w-14 cursor-pointer ${isDark ? "accent-white" : "accent-[#3C3F43]"}`}
          />
          <span
            className={`w-7 text-center font-mono text-[10px] tabular-nums ${
              isDark ? "text-white/55" : "text-black/56"
            }`}
          >
            {Math.round(opacity * 100)}%
          </span>
          <span className={`mx-0.5 h-3.5 w-px ${isDark ? "bg-white/10" : "bg-black/[0.08]"}`} />
          <button
            type="button"
            onClick={() => setShowBorder((b) => !b)}
            title={showBorder ? "隐藏边框" : "显示边框"}
            aria-label={showBorder ? "隐藏边框" : "显示边框"}
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${
              showBorder
                ? isDark
                  ? "bg-white/12 text-[#EEEEEE]"
                  : "bg-black/[0.08] text-[#1F1F1E]"
                : iconBtnClass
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
            className={`inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${iconBtnClass}`}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}
