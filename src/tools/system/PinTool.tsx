import { useCallback, useEffect, useRef, useState } from "react";
import {
  ClipboardPaste,
  Copy,
  Download,
  ImagePlus,
  MousePointerClick,
  Pin,
  RefreshCw,
  Trash2,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  NativeOnlyNotice,
  ToolShell,
  formatRelativeTime,
} from "@/components/ui";
import { api, copyImageDataUrl, isTauri, pickSavePath } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { PinItem } from "@/types/tools";

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function readImageDimensions(dataUrl: string): Promise<{ width: number; height: number }> {
  return new Promise((resolve) => {
    const img = new Image();
    img.onload = () => resolve({ width: img.naturalWidth, height: img.naturalHeight });
    img.onerror = () => resolve({ width: 400, height: 300 });
    img.src = dataUrl;
  });
}

export default function PinTool() {
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const pendingAction = useAppStore((s) => s.pendingAction);
  const consumeAction = useAppStore((s) => s.consumeAction);
  const toast = useAppStore((s) => s.toast);

  const [pins, setPins] = useState<PinItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [dragOver, setDragOver] = useState(false);
  const [simOpacities, setSimOpacities] = useState<Record<string, number>>({});
  const [previewPin, setPreviewPin] = useState<PinItem | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const loadPins = useCallback(async () => {
    if (!isTauri()) return;
    setLoading(true);
    try {
      const list = await api.listPins();
      setPins(list);
    } catch (e) {
      toast(`获取贴图列表失败: ${String(e)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [toast]);

  useEffect(() => {
    void loadPins();
  }, [loadPins]);

  const createPinFromDataUrl = useCallback(
    async (imageDataUrl: string, title = "屏幕贴图") => {
      const dims = await readImageDimensions(imageDataUrl);
      if (isTauri()) {
        try {
          const dpr = window.devicePixelRatio || 1;
          const w = Math.max(1, dims.width / dpr);
          const h = Math.max(1, dims.height / dpr);
          const ratio = Math.min(1, 900 / w, 700 / h);
          const item = await api.createPinWindow({
            imageDataUrl,
            title,
            width: Math.max(1, Math.round(w * ratio)),
            height: Math.max(1, Math.round(h * ratio)),
          });
          setPins((prev) => [item, ...prev.filter((p) => p.id !== item.id)]);
          toast("已创建置顶悬浮贴图", "success");
        } catch (e) {
          toast(`创建贴图失败: ${String(e)}`, "error");
        }
      } else {
        const sim: PinItem = {
          id: `sim-${Date.now().toString(36)}`,
          windowLabel: "preview",
          title,
          dataUrl: imageDataUrl,
          width: dims.width,
          height: dims.height,
          clickThrough: false,
          createdAt: Date.now(),
        };
        setPins((prev) => [sim, ...prev]);
        setSimOpacities((prev) => ({ ...prev, [sim.id]: 1 }));
        toast("已添加到模拟贴图预览", "success");
      }
    },
    [toast],
  );

  const pinClipboard = useCallback(async () => {
    try {
      if (isTauri()) {
        const dataUrl = await api.getCurrentClipboardImage();
        if (!dataUrl) {
          toast("当前剪贴板中没有图片", "info");
          return;
        }
        await createPinFromDataUrl(dataUrl, "剪贴板贴图");
        return;
      }
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            const url = await fileToDataUrl(new File([blob], "clip.png", { type: imgType }));
            await createPinFromDataUrl(url, "剪贴板贴图");
            return;
          }
        }
      }
      toast("请按 ⌘V / Ctrl+V 直接粘贴图片，或拖入本地图片", "info");
    } catch (e) {
      toast(`读取剪贴板失败: ${String(e)}`, "error");
    }
  }, [createPinFromDataUrl, toast]);

  // Consume handoff & pending action
  useEffect(() => {
    const incoming = consumeHandoff("pin");
    if (incoming?.imageDataUrl) {
      void createPinFromDataUrl(incoming.imageDataUrl, "转入贴图");
    }
  }, [handoff, consumeHandoff, createPinFromDataUrl]);

  useEffect(() => {
    if (consumeAction("pin-clipboard")) {
      void pinClipboard();
    }
  }, [pendingAction, consumeAction, pinClipboard]);

  // Global paste listener
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void fileToDataUrl(file).then((url) => createPinFromDataUrl(url, "粘贴贴图"));
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [createPinFromDataUrl]);

  const handleFiles = async (files: FileList | null) => {
    if (!files) return;
    for (const file of Array.from(files)) {
      if (!file.type.startsWith("image/")) continue;
      const url = await fileToDataUrl(file);
      await createPinFromDataUrl(url, file.name);
    }
  };

  const toggleClickThrough = async (pin: PinItem) => {
    const next = !pin.clickThrough;
    if (isTauri()) {
      try {
        await api.setPinClickThrough(pin.id, next);
      } catch (e) {
        toast(`切换穿透失败: ${String(e)}`, "error");
        return;
      }
    }
    setPins((prev) => prev.map((p) => (p.id === pin.id ? { ...p, clickThrough: next } : p)));
    toast(next ? "已开启鼠标穿透" : "已恢复鼠标交互", "info");
  };

  const closePin = async (id: string) => {
    if (isTauri()) {
      try {
        await api.closePinWindow(id);
      } catch (e) {
        toast(`关闭贴图失败: ${String(e)}`, "error");
        return;
      }
    }
    setPins((prev) => prev.filter((p) => p.id !== id));
    if (previewPin?.id === id) setPreviewPin(null);
  };

  const closeAll = async () => {
    for (const p of pins) {
      if (isTauri()) await api.closePinWindow(p.id).catch(() => {});
    }
    setPins([]);
    setPreviewPin(null);
    toast("已关闭全部贴图", "info");
  };

  const savePinPng = async (pin: PinItem) => {
    if (isTauri()) {
      const path = await pickSavePath({
        title: "保存贴图",
        defaultPath: `${pin.title.replace(/\.[^.]+$/, "") || "pin"}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) return;
      try {
        await api.saveDataUrlImage(pin.dataUrl, path);
        toast("已保存 PNG", "success");
      } catch (e) {
        toast(`保存失败: ${String(e)}`, "error");
      }
    } else {
      const a = document.createElement("a");
      a.href = pin.dataUrl;
      a.download = `pin-${pin.id}.png`;
      a.click();
    }
  };

  return (
    <ToolShell
      title="屏幕贴图"
      description="将截图或图片置顶悬浮在所有窗口之前 · 支持滚轮缩放、不透明度调节与鼠标穿透"
      actions={
        <>
          <Button variant="primary" size="sm" onClick={() => void pinClipboard()}>
            <ClipboardPaste className="h-3.5 w-3.5" />
            贴图剪贴板
          </Button>
          <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            选择图片
          </Button>
          {isTauri() && (
            <Button variant="secondary" size="sm" onClick={() => void loadPins()}>
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </Button>
          )}
          {pins.length > 1 && (
            <Button variant="ghost" size="sm" className="text-rose-500" onClick={() => void closeAll()}>
              <Trash2 className="h-3.5 w-3.5" />
              全部关闭
            </Button>
          )}
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            multiple
            onChange={(e) => {
              void handleFiles(e.target.files);
              e.target.value = "";
            }}
            className="hidden"
          />
        </>
      }
    >
      <div
        onDragOver={(e) => {
          e.preventDefault();
          setDragOver(true);
        }}
        onDragLeave={() => setDragOver(false)}
        onDrop={(e) => {
          e.preventDefault();
          setDragOver(false);
          void handleFiles(e.dataTransfer.files);
        }}
        className="space-y-4"
      >
        <NativeOnlyNotice message="浏览器预览模式使用页面内模拟贴图卡片展示；在桌面端会弹出真正的无边框置顶悬浮窗口（支持滚轮缩放 25%–400%、双击/Esc 关闭、⌘+滚轮调透明度）。" />

        {/* Dropzone banner */}
        <div
          className={`flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed px-4 py-3 text-[12.5px] transition-colors ${
            dragOver
              ? "border-[var(--accent)] bg-[var(--accent)]/8 text-[var(--accent)]"
              : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
          }`}
        >
          <div className="flex items-center gap-2.5">
            <Pin className="h-4 w-4 shrink-0 text-[var(--accent)]" />
            <span>
              拖放图片到此处，或直接按{" "}
              <kbd className="rounded border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px]">
                ⌘V
              </kbd>{" "}
              粘贴图片即可立即贴图。开启鼠标穿透后，可在此页面随时恢复交互。
            </span>
          </div>
          <Badge tone="neutral">{pins.length} 个活动贴图</Badge>
        </div>

        {/* Active Pins Grid */}
        {pins.length === 0 ? (
          <EmptyState
            icon={<Pin className="h-10 w-10 opacity-55" />}
            title="暂无活动贴图"
            description="点击「贴图剪贴板」、选择本地图片，或在截图工具中一键贴图"
            action={
              <div className="flex items-center gap-2">
                <Button variant="primary" onClick={() => void pinClipboard()}>
                  <ClipboardPaste className="h-3.5 w-3.5" />
                  贴图当前剪贴板
                </Button>
                <Button variant="secondary" onClick={() => fileInputRef.current?.click()}>
                  <ImagePlus className="h-3.5 w-3.5" />
                  选择本地图片
                </Button>
              </div>
            }
          />
        ) : (
          <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
            {pins.map((pin) => {
              const op = simOpacities[pin.id] ?? 1;
              return (
                <div
                  key={pin.id}
                  className="flex flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] shadow-xs"
                >
                  <div
                    onClick={() => !isTauri() && setPreviewPin(pin)}
                    className={`bg-checkerboard relative flex h-44 items-center justify-center overflow-hidden border-b border-[var(--border-color)] p-3 ${
                      !isTauri() ? "cursor-zoom-in" : ""
                    }`}
                  >
                    <img
                      src={pin.dataUrl}
                      alt={pin.title}
                      style={{ opacity: op }}
                      className="max-h-full max-w-full rounded object-contain shadow-sm"
                    />
                    {pin.clickThrough && (
                      <Badge tone="amber" className="absolute top-2 left-2 shadow-xs">
                        鼠标穿透中
                      </Badge>
                    )}
                    {!isTauri() && (
                      <Badge tone="blue" className="absolute top-2 right-2">
                        模拟预览
                      </Badge>
                    )}
                  </div>

                  <div className="flex flex-col gap-2.5 p-3">
                    <div className="flex items-center justify-between gap-2">
                      <div className="min-w-0">
                        <div className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                          {pin.title || "屏幕贴图"}
                        </div>
                        <div className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
                          {pin.width} × {pin.height} · {formatRelativeTime(pin.createdAt)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={() => void closePin(pin.id)}
                        title="关闭贴图"
                        className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] hover:bg-rose-500/10 hover:text-rose-500"
                      >
                        <X className="h-3.5 w-3.5" />
                      </button>
                    </div>

                    {!isTauri() && (
                      <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                        <span>透明度</span>
                        <input
                          type="range"
                          min={0.25}
                          max={1}
                          step={0.05}
                          value={op}
                          onChange={(e) =>
                            setSimOpacities((prev) => ({
                              ...prev,
                              [pin.id]: Number(e.target.value),
                            }))
                          }
                          className="h-1 flex-1 accent-[var(--accent)]"
                        />
                        <span className="w-8 text-right font-mono tabular-nums">
                          {Math.round(op * 100)}%
                        </span>
                      </div>
                    )}

                    <div className="flex items-center gap-1.5">
                      <Button
                        size="xs"
                        variant={pin.clickThrough ? "primary" : "secondary"}
                        className="flex-1"
                        onClick={() => void toggleClickThrough(pin)}
                      >
                        <MousePointerClick className="h-3 w-3" />
                        {pin.clickThrough ? "恢复交互" : "鼠标穿透"}
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        title="复制图片"
                        onClick={() =>
                          void copyImageDataUrl(pin.dataUrl)
                            .then(() => toast("已复制图片", "success"))
                            .catch((e) => toast(`复制失败: ${String(e)}`, "error"))
                        }
                      >
                        <Copy className="h-3 w-3" />
                      </Button>
                      <Button
                        size="xs"
                        variant="secondary"
                        title="保存 PNG"
                        onClick={() => void savePinPng(pin)}
                      >
                        <Download className="h-3 w-3" />
                      </Button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Inline simulated floating pin preview modal for browser mode */}
      {previewPin && (
        <div
          onClick={() => setPreviewPin(null)}
          className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-6 backdrop-blur-xs"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="relative max-h-[85vh] max-w-[85vw] overflow-hidden rounded-xl border border-white/25 bg-zinc-900 shadow-2xl"
          >
            <img
              src={previewPin.dataUrl}
              alt={previewPin.title}
              style={{ opacity: simOpacities[previewPin.id] ?? 1 }}
              className="block max-h-[80vh] max-w-[80vw] object-contain"
            />
            <button
              type="button"
              onClick={() => setPreviewPin(null)}
              className="absolute top-2 right-2 inline-flex h-7 w-7 items-center justify-center rounded-full bg-black/70 text-white hover:bg-black"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </ToolShell>
  );
}
