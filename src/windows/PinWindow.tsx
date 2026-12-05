import React, { useCallback, useEffect, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import {
  Check,
  Copy,
  Download,
  MousePointerClick,
  Square,
  X,
} from "lucide-react";
import { api, copyImageDataUrl, isTauri, pickSavePath } from "@/lib/tauri";
import type { PinItem } from "@/types/tools";

const MIN_ZOOM = 0.25;
const MAX_ZOOM = 4;

export default function PinWindow({ pinId }: { pinId: string }) {
  const [pin, setPin] = useState<PinItem | null>(null);
  const [zoom, setZoom] = useState(1);
  const [opacity, setOpacity] = useState(1);
  const [showBorder, setShowBorder] = useState(true);
  const [clickThrough, setClickThrough] = useState(false);
  const [showZoomBadge, setShowZoomBadge] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);

  const baseSizeRef = useRef<{ width: number; height: number }>({ width: 400, height: 300 });
  const zoomTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const noticeTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

  const flashNotice = useCallback((text: string) => {
    setNotice(text);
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
    setZoom(next);
    setShowZoomBadge(true);
    if (zoomTimerRef.current) clearTimeout(zoomTimerRef.current);
    zoomTimerRef.current = setTimeout(() => setShowZoomBadge(false), 900);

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
      flashNotice("已复制到剪贴板");
      setTimeout(() => setCopied(false), 1200);
    } catch (e) {
      flashNotice(`复制失败: ${String(e)}`);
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
        flashNotice("已保存 PNG");
      } catch (e) {
        flashNotice(`保存失败: ${String(e)}`);
      }
    }
  }, [flashNotice, pin]);

  const handleToggleClickThrough = useCallback(async () => {
    const next = !clickThrough;
    setClickThrough(next);
    if (isTauri()) {
      try {
        await api.setPinClickThrough(pinId, next);
        flashNotice(next ? "已开启穿透（可在主窗口恢复）" : "已关闭鼠标穿透");
      } catch (e) {
        setClickThrough(!next);
        flashNotice(`设置失败: ${String(e)}`);
      }
    }
  }, [clickThrough, flashNotice, pinId]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      const mod = e.metaKey || e.ctrlKey;
      const k = e.key.toLowerCase();
      if (e.key === "Escape") {
        void closePin();
      } else if (mod && k === "c") {
        e.preventDefault();
        void handleCopy();
      } else if (mod && k === "s") {
        e.preventDefault();
        void handleSave();
      } else if (!mod && k === "0") {
        void applyZoom(1);
      } else if (k === "+" || k === "=") {
        void applyZoom(zoom * 1.1);
      } else if (k === "-") {
        void applyZoom(zoom / 1.1);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [applyZoom, closePin, handleCopy, handleSave, zoom]);

  const handleWheel = (e: React.WheelEvent) => {
    if (clickThrough) return;
    e.preventDefault();
    if (e.metaKey || e.ctrlKey) {
      const delta = e.deltaY < 0 ? 0.08 : -0.08;
      setOpacity((o) => Math.max(0.2, Math.min(1, Math.round((o + delta) * 100) / 100)));
      return;
    }
    const factor = e.deltaY < 0 ? 1.08 : 1 / 1.08;
    void applyZoom(zoom * factor);
  };

  const handleStartDrag = (e: React.MouseEvent) => {
    if (!isTauri() || clickThrough || e.button !== 0 || e.detail !== 1) return;
    if ((e.target as HTMLElement | null)?.closest("button, input, textarea, select, a")) return;
    void getCurrentWindow().startDragging().catch(() => {});
  };

  if (!pin) {
    return (
      <div
        onMouseDown={handleStartDrag}
        className="flex h-screen w-screen items-center justify-center rounded-xl border border-white/15 bg-zinc-900/80 text-[12px] text-white/70"
      >
        加载贴图中…
      </div>
    );
  }

  return (
    <div
      onMouseDown={handleStartDrag}
      onDoubleClick={() => {
        if (!clickThrough) void closePin();
      }}
      onWheel={handleWheel}
      style={{ opacity }}
      className={`group relative h-screen w-screen overflow-hidden bg-transparent select-none ${
        showBorder ? "ring-1 ring-black/25 ring-inset dark:ring-white/30" : ""
      }`}
    >
      <img
        src={pin.dataUrl}
        alt={pin.title}
        draggable={false}
        className="block h-full w-full cursor-move object-contain"
        onLoad={(e) => {
          const img = e.currentTarget;
          if (!pin.width && img.naturalWidth) {
            baseSizeRef.current = { width: img.naturalWidth, height: img.naturalHeight };
          }
        }}
      />

      {/* Crisp inner hairline when border enabled */}
      {showBorder && (
        <div
          className="pointer-events-none absolute inset-0"
          style={{ boxShadow: "inset 0 0 0 1px rgba(255,255,255,0.28), inset 0 0 0 2px rgba(0,0,0,0.12)" }}
        />
      )}

      {/* Transient zoom readout pill */}
      {showZoomBadge && (
        <div className="pointer-events-none absolute top-2 left-2 rounded-full border border-white/15 bg-zinc-900/88 px-2 py-0.5 font-mono text-[11px] text-white shadow tabular-nums">
          {Math.round(zoom * 100)}%
        </div>
      )}

      {/* Status notice */}
      {notice && (
        <div className="pointer-events-none absolute top-2 left-1/2 -translate-x-1/2 rounded-full border border-white/15 bg-zinc-900/90 px-2.5 py-0.5 text-[11px] whitespace-nowrap text-white shadow">
          {notice}
        </div>
      )}

      {/* Hover micro-toolbar */}
      {!clickThrough && (
        <div
          onMouseDown={(e) => e.stopPropagation()}
          onDoubleClick={(e) => e.stopPropagation()}
          className="absolute bottom-2 left-1/2 flex -translate-x-1/2 items-center gap-1 rounded-full border border-white/15 bg-zinc-900/88 px-2 py-1 text-white/85 opacity-0 shadow-xl backdrop-blur-md transition-opacity duration-150 group-hover:opacity-100"
        >
          <input
            type="range"
            min={0.2}
            max={1}
            step={0.05}
            value={opacity}
            onChange={(e) => setOpacity(Number(e.target.value))}
            title={`不透明度 ${Math.round(opacity * 100)}%`}
            className="h-1 w-14 cursor-pointer accent-white"
          />
          <span className="w-7 text-center font-mono text-[10px] text-white/70 tabular-nums">
            {Math.round(opacity * 100)}%
          </span>
          <span className="mx-0.5 h-3.5 w-px bg-white/15" />
          <button
            type="button"
            onClick={() => setShowBorder((b) => !b)}
            title={showBorder ? "隐藏边框" : "显示边框"}
            className={`inline-flex h-6 w-6 items-center justify-center rounded-full transition ${
              showBorder ? "bg-white/20 text-white" : "hover:bg-white/12"
            }`}
          >
            <Square className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void handleToggleClickThrough()}
            title="开启鼠标穿透（可在主窗口恢复）"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/12"
          >
            <MousePointerClick className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void handleCopy()}
            title="复制图片 (⌘C)"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/12"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
          </button>
          <button
            type="button"
            onClick={() => void handleSave()}
            title="保存 PNG (⌘S)"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-white/12"
          >
            <Download className="h-3 w-3" />
          </button>
          <button
            type="button"
            onClick={() => void closePin()}
            title="关闭贴图 (Esc / 双击)"
            className="inline-flex h-6 w-6 items-center justify-center rounded-full transition hover:bg-rose-500/80 hover:text-white"
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      )}
    </div>
  );
}
