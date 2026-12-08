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
  SectionCard,
  ToolShell,
  formatRelativeTime,
} from "@/components/ui";
import { api, copyImageDataUrl, isTauri, pickSavePath, toAssetUrl } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { PinItem } from "@/types/tools";

function getPinImageSrc(pin: PinItem): string {
  return toAssetUrl(pin.imagePath) || pin.dataUrl || "";
}

async function resolvePinDataUrl(pin: PinItem): Promise<string | null> {
  if (pin.dataUrl) return pin.dataUrl;
  const src = getPinImageSrc(pin);
  if (!src) return null;
  const res = await fetch(src);
  if (!res.ok) return null;
  const blob = await res.blob();
  return await new Promise<string>((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(blob);
  });
}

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
    const dataUrl = await resolvePinDataUrl(pin).catch(() => null);
    if (!dataUrl) {
      toast("无法读取贴图数据", "error");
      return;
    }
    if (isTauri()) {
      const path = await pickSavePath({
        title: "保存贴图",
        defaultPath: `${pin.title.replace(/\.[^.]+$/, "") || "pin"}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) return;
      try {
        await api.saveDataUrlImage(dataUrl, path);
        toast("已保存 PNG", "success");
      } catch (e) {
        toast(`保存失败: ${String(e)}`, "error");
      }
    } else {
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `pin-${pin.id}.png`;
      a.click();
    }
  };

  const copyPinImage = async (pin: PinItem) => {
    try {
      const dataUrl = await resolvePinDataUrl(pin);
      if (!dataUrl) throw new Error("无法读取贴图数据");
      await copyImageDataUrl(dataUrl);
      toast("已复制图片", "success");
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  return (
    <ToolShell
      title="屏幕贴图"
      description="将截图或图片置顶悬浮在所有窗口之前 · 支持滚轮缩放、不透明度调节与鼠标穿透"
      fullHeight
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
            <Button
              variant="secondary"
              size="sm"
              title="刷新贴图列表"
              aria-label="刷新贴图列表"
              className="w-8 px-0"
              onClick={() => void loadPins()}
            >
              <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            </Button>
          )}
          {pins.length > 1 && (
            <Button variant="danger" size="sm" onClick={() => void closeAll()}>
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
        className="flex h-full min-h-0 flex-col gap-3"
      >
        {!isTauri() && (
          <div className="shrink-0 [&>div]:mb-0">
            <NativeOnlyNotice message="浏览器预览模式使用页面内模拟贴图卡片展示；在桌面端会弹出真正的无边框置顶悬浮窗口（支持滚轮缩放 25%–400%、双击/Esc 关闭、⌘+滚轮调透明度）。" />
          </div>
        )}

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 md:grid-cols-[300px_minmax(0,1fr)]">
          {/* Left: Create pin / dropzone / tips */}
          <SectionCard
            title="新建贴图"
            extra={<Badge tone="neutral">{pins.length} 个活动</Badge>}
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex flex-1 min-h-0 flex-col gap-3.5 overflow-y-auto"
          >
            <button
              type="button"
              onClick={() => fileInputRef.current?.click()}
              className={`flex min-h-[160px] flex-1 cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed p-5 text-center transition-colors ${
                dragOver
                  ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                  : "border-[var(--border-strong)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent)]"
              }`}
            >
              <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--accent)]">
                <Pin className="h-5 w-5" />
              </div>
              <span className="text-[13px] font-semibold text-[var(--text-primary)]">
                拖放或点击选择图片
              </span>
              <span className="mt-1 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                或直接按{" "}
                <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10.5px]">
                  ⌘V
                </kbd>{" "}
                粘贴剪贴板图片立即贴图
              </span>
            </button>

            <div className="grid shrink-0 grid-cols-1 gap-2">
              <Button size="sm" variant="primary" className="w-full" onClick={() => void pinClipboard()}>
                <ClipboardPaste className="h-3.5 w-3.5" />
                贴图当前剪贴板
              </Button>
              <Button
                size="sm"
                variant="secondary"
                className="w-full"
                onClick={() => fileInputRef.current?.click()}
              >
                <ImagePlus className="h-3.5 w-3.5" />
                选择本地图片
              </Button>
            </div>

            <div className="shrink-0 space-y-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
              <div className="font-medium text-[var(--text-primary)]">悬浮贴图快捷键</div>
              <div>· 滚轮缩放贴图大小（25%–400%）</div>
              <div>· 按住 ⌘ + 滚轮调节窗口不透明度</div>
              <div>· 双击窗口或按 Esc 快速关闭</div>
              <div>· 开启鼠标穿透后，可在右侧列表随时恢复交互</div>
            </div>
          </SectionCard>

          {/* Right: Full-height scrollable active pins grid */}
          <SectionCard
            title={`活动贴图 (${pins.length})`}
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex flex-1 min-h-0 flex-col overflow-y-auto"
          >
            {pins.length === 0 ? (
              <EmptyState
                icon={<Pin className="h-5 w-5" />}
                title="暂无活动贴图"
                description="在左侧点击「贴图当前剪贴板」、拖放本地图片，或在截图工具中一键贴图"
                className="flex-1 justify-center"
              />
            ) : (
              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 xl:grid-cols-3">
                {pins.map((pin) => {
                  const op = simOpacities[pin.id] ?? 1;
                  return (
                    <div
                      key={pin.id}
                      className="flex flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] transition-colors hover:border-[var(--border-strong)]"
                    >
                      <div
                        onClick={() => !isTauri() && setPreviewPin(pin)}
                        className={`bg-checkerboard relative flex h-44 items-center justify-center overflow-hidden border-b border-[var(--border-subtle)] p-3 ${
                          !isTauri() ? "cursor-zoom-in" : ""
                        }`}
                      >
                        <img
                          src={getPinImageSrc(pin)}
                          alt={pin.title}
                          loading="lazy"
                          decoding="async"
                          style={{ opacity: op }}
                          className="max-h-full max-w-full rounded-lg object-contain shadow-sm"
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
                            aria-label="关闭贴图"
                            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-rose-500/10 hover:text-rose-500"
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
                            onClick={() => void copyPinImage(pin)}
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
          </SectionCard>
        </div>
      </div>

      {/* Inline simulated floating pin preview modal for browser mode */}
      {previewPin && (
        <div
          onClick={() => setPreviewPin(null)}
          className="overlay-fade-animate fixed inset-0 z-50 flex items-center justify-center bg-black/45 p-6 backdrop-blur-[4px] dark:bg-black/68"
        >
          <div
            onClick={(e) => e.stopPropagation()}
            className="quick-runner-animate relative max-h-[85vh] max-w-[85vw] overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[#181818] [box-shadow:var(--panel-shadow)]"
          >
            <img
              src={getPinImageSrc(previewPin)}
              alt={previewPin.title}
              decoding="async"
              style={{ opacity: simOpacities[previewPin.id] ?? 1 }}
              className="block max-h-[80vh] max-w-[80vw] object-contain"
            />
            <button
              type="button"
              aria-label="关闭预览"
              onClick={() => setPreviewPin(null)}
              className="absolute top-2.5 right-2.5 inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full bg-black/65 text-white transition-colors hover:bg-black/85"
            >
              <X className="h-4 w-4" />
            </button>
          </div>
        </div>
      )}
    </ToolShell>
  );
}
