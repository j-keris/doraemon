import React, { useCallback, useEffect, useRef, useState } from "react";
import {
  AppWindow,
  ClipboardPaste,
  Copy,
  Download,
  ImagePlus,
  Monitor,
  Pin,
  QrCode,
  ScanText,
  Scissors,
  Sparkles,
  Trash2,
} from "lucide-react";
import { Button, NativeOnlyNotice, PermissionNotice, ToolShell } from "@/components/ui";
import { api, copyImageDataUrl, isTauri, pickSavePath } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import { AnnotationCanvas, type AnnotationCanvasHandle } from "@/tools/system/AnnotationCanvas";

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function makeSampleCanvasDataUrl(): string {
  const c = document.createElement("canvas");
  c.width = 960;
  c.height = 540;
  const ctx = c.getContext("2d")!;
  const grad = ctx.createLinearGradient(0, 0, 960, 540);
  grad.addColorStop(0, "#f8fafc");
  grad.addColorStop(1, "#e2e8f0");
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, 960, 540);
  // Card mockup
  ctx.fillStyle = "#ffffff";
  ctx.shadowColor = "rgba(15,23,42,0.12)";
  ctx.shadowBlur = 24;
  ctx.fillRect(100, 72, 760, 396);
  ctx.shadowBlur = 0;
  ctx.fillStyle = "#417cdd";
  ctx.fillRect(100, 72, 760, 54);
  ctx.fillStyle = "#ffffff";
  ctx.font = "600 20px -apple-system, sans-serif";
  ctx.fillText("Doraemon Screenshot Canvas · 示例画布", 132, 106);
  ctx.fillStyle = "#1e293b";
  ctx.font = "500 18px -apple-system, sans-serif";
  ctx.fillText("试试上方工具栏：矩形 (R) / 箭头 (A) / 高亮 (H) / 马赛克 (M) / 序号 (N) / 裁剪 (C)", 132, 185);
  ctx.fillStyle = "#64748b";
  ctx.font = "15px monospace";
  ctx.fillText("API_SECRET = sk-demo-9f28c41a-sensitive-token-try-mosaic", 132, 240);
  const swatches = ["#FF3B30", "#FF9500", "#FFCC00", "#34C759", "#007AFF", "#AF52DE"];
  swatches.forEach((hex, idx) => {
    ctx.fillStyle = hex;
    ctx.fillRect(132 + idx * 106, 300, 86, 86);
  });
  return c.toDataURL("image/png");
}

export default function ScreenshotTool() {
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const consumeAction = useAppStore((s) => s.consumeAction);
  const handoff = useAppStore((s) => s.handoff);
  const pendingAction = useAppStore((s) => s.pendingAction);
  const toast = useAppStore((s) => s.toast);

  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
  const [capturing, setCapturing] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const canvasHandleRef = useRef<AnnotationCanvasHandle>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const handleOpenOverlay = useCallback(async () => {
    if (!isTauri()) {
      toast("全屏遮罩截图需在桌面端使用，已为你加载示例画布", "info");
      setImageDataUrl(makeSampleCanvasDataUrl());
      return;
    }
    setCapturing(true);
    try {
      await api.openCaptureWindow("screenshot");
    } catch (e) {
      toast(`启动选区截图失败: ${String(e)}`, "error");
    } finally {
      setCapturing(false);
    }
  }, [toast]);

  const handleNativeCapture = useCallback(
    async (mode: "interactive" | "window" | "fullscreen") => {
      if (!isTauri()) {
        toast("原生截图需在桌面端使用", "info");
        return;
      }
      setCapturing(true);
      try {
        const snap = await api.captureScreen(mode);
        if (snap?.dataUrl) {
          setImageDataUrl(snap.dataUrl);
          toast(`截图成功 (${snap.width}×${snap.height})`, "success");
        }
      } catch (e) {
        toast(`截图失败: ${String(e)}`, "error");
      } finally {
        setCapturing(false);
      }
    },
    [toast],
  );

  const handlePasteFromClipboard = useCallback(async () => {
    try {
      if (isTauri()) {
        const dataUrl = await api.getCurrentClipboardImage();
        if (!dataUrl) {
          toast("剪贴板中暂无图片", "info");
          return;
        }
        setImageDataUrl(dataUrl);
        toast("已粘贴剪贴板图片", "success");
        return;
      }
      if (navigator.clipboard?.read) {
        const items = await navigator.clipboard.read();
        for (const item of items) {
          const imgType = item.types.find((t) => t.startsWith("image/"));
          if (imgType) {
            const blob = await item.getType(imgType);
            const url = await fileToDataUrl(new File([blob], "paste.png", { type: imgType }));
            setImageDataUrl(url);
            toast("已粘贴剪贴板图片", "success");
            return;
          }
        }
      }
      toast("请按 ⌘V / Ctrl+V 直接粘贴图片，或拖入本地图片", "info");
    } catch (e) {
      toast(`读取剪贴板图片失败: ${String(e)}`, "error");
    }
  }, [toast]);

  // Consume incoming handoff image
  useEffect(() => {
    const incoming = consumeHandoff("screenshot");
    if (incoming?.imageDataUrl) {
      setImageDataUrl(incoming.imageDataUrl);
    }
  }, [handoff, consumeHandoff]);

  // Consume tray / global shortcut action
  useEffect(() => {
    if (consumeAction("screenshot")) {
      void handleOpenOverlay();
    }
  }, [pendingAction, consumeAction, handleOpenOverlay]);

  // Global Cmd/Ctrl+V paste image listener
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "TEXTAREA" || target?.tagName === "INPUT") return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void fileToDataUrl(file).then((url) => {
              setImageDataUrl(url);
              toast("已粘贴图片到标注画布", "success");
            });
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [toast]);

  const handleFiles = async (files: FileList | null) => {
    const file = files?.[0];
    if (!file || !file.type.startsWith("image/")) {
      if (file) toast("请选择有效的图片文件", "error");
      return;
    }
    try {
      const url = await fileToDataUrl(file);
      setImageDataUrl(url);
    } catch (e) {
      toast(`加载图片失败: ${String(e)}`, "error");
    }
  };

  const getExported = () => {
    const dataUrl = canvasHandleRef.current?.exportDataUrl() ?? imageDataUrl;
    if (!dataUrl) {
      toast("当前没有可导出的图片", "error");
      return null;
    }
    return dataUrl;
  };

  const handleCopyResult = async () => {
    const dataUrl = getExported();
    if (!dataUrl) return;
    try {
      await copyImageDataUrl(dataUrl);
      toast("已复制标注后的图片到剪贴板", "success");
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  const handleSavePng = async () => {
    const dataUrl = getExported();
    if (!dataUrl) return;
    if (isTauri()) {
      const path = await pickSavePath({
        title: "保存标注图片",
        defaultPath: `doraemon-capture-${Date.now()}.png`,
        filters: [{ name: "PNG 图片", extensions: ["png"] }],
      });
      if (!path) return;
      try {
        await api.saveDataUrlImage(dataUrl, path);
        toast("图片已保存", "success");
      } catch (e) {
        toast(`保存失败: ${String(e)}`, "error");
      }
    } else {
      const a = document.createElement("a");
      a.href = dataUrl;
      a.download = `doraemon-capture-${Date.now()}.png`;
      a.click();
      toast("已开始下载 PNG", "success");
    }
  };

  const handlePinResult = async () => {
    const dataUrl = getExported();
    if (!dataUrl) return;
    const dims = canvasHandleRef.current?.getDimensions();
    if (isTauri()) {
      try {
        let width: number | undefined;
        let height: number | undefined;
        if (dims && dims.width > 0 && dims.height > 0) {
          const dpr = window.devicePixelRatio || 1;
          const w = dims.width / dpr;
          const h = dims.height / dpr;
          const ratio = Math.min(1, 900 / w, 700 / h);
          width = Math.max(1, Math.round(w * ratio));
          height = Math.max(1, Math.round(h * ratio));
        }
        await api.createPinWindow({
          imageDataUrl: dataUrl,
          title: "标注贴图",
          width,
          height,
        });
        toast("已创建悬浮贴图", "success");
      } catch (e) {
        toast(`贴图失败: ${String(e)}`, "error");
      }
    } else {
      sendHandoff({ target: "pin", imageDataUrl: dataUrl });
    }
  };

  const handleHandoff = (target: "ocr" | "qrcode") => {
    const dataUrl = getExported();
    if (!dataUrl) return;
    sendHandoff({ target, imageDataUrl: dataUrl });
  };

  return (
    <ToolShell
      title="截图与标注"
      description="区域/窗口/全屏截图，支持形状、箭头、荧光笔、文字、马赛克、序号与裁剪标注"
      fullHeight
      actions={
        <>
          <Button variant="primary" size="sm" disabled={capturing} onClick={() => void handleOpenOverlay()}>
            <Scissors className="h-3.5 w-3.5" />
            遮罩选区
          </Button>
          {isTauri() && (
            <>
              {/Mac/i.test(navigator.platform) && (
                <>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={capturing}
                    onClick={() => void handleNativeCapture("interactive")}
                  >
                    系统交互
                  </Button>
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={capturing}
                    onClick={() => void handleNativeCapture("window")}
                  >
                    <AppWindow className="h-3.5 w-3.5" />
                    窗口
                  </Button>
                </>
              )}
              <Button
                variant="secondary"
                size="sm"
                disabled={capturing}
                onClick={() => void handleNativeCapture("fullscreen")}
              >
                <Monitor className="h-3.5 w-3.5" />
                全屏
              </Button>
            </>
          )}
          <Button variant="secondary" size="sm" onClick={() => void handlePasteFromClipboard()}>
            <ClipboardPaste className="h-3.5 w-3.5" />
            粘贴
          </Button>
          <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            打开图片
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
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
            <NativeOnlyNotice message="浏览器预览模式支持拖放/上传本地图片、⌘V 粘贴图片或加载示例画布进行完整 Canvas 标注与 PNG 导出。" />
          </div>
        )}
        <PermissionNotice
          kind="screen_recording"
          message="未授予 macOS「屏幕录制」权限，区域 / 窗口 / 全屏截图可能无法捕获屏幕画面。"
          className="shrink-0"
        />

        {imageDataUrl ? (
          <AnnotationCanvas
            ref={canvasHandleRef}
            imageDataUrl={imageDataUrl}
            className="min-h-0 flex-1"
            onImageCropped={(next) => {
              setImageDataUrl(next);
              toast("裁剪已应用", "success");
            }}
            toolbarExtra={
              <>
                <Button size="xs" variant="secondary" onClick={() => void handlePinResult()}>
                  <Pin className="h-3 w-3" />
                  贴图
                </Button>
                <Button size="xs" variant="secondary" onClick={() => handleHandoff("ocr")}>
                  <ScanText className="h-3 w-3" />
                  OCR
                </Button>
                <Button size="xs" variant="secondary" onClick={() => handleHandoff("qrcode")}>
                  <QrCode className="h-3 w-3" />
                  扫码
                </Button>
                <Button size="xs" variant="secondary" onClick={() => void handleSavePng()}>
                  <Download className="h-3 w-3" />
                  保存
                </Button>
                <Button size="xs" variant="primary" onClick={() => void handleCopyResult()}>
                  <Copy className="h-3 w-3" />
                  复制
                </Button>
                <button
                  type="button"
                  title="清空画布"
                  aria-label="清空画布"
                  onClick={() => setImageDataUrl(null)}
                  className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-rose-500/10 hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </>
            }
          />
        ) : (
          <div
            className={`flex min-h-0 flex-1 flex-col items-center justify-center rounded-xl border border-dashed p-8 text-center transition-colors ${
              dragOver
                ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                : "border-[var(--border-color)] bg-[var(--bg-surface)]/70"
            }`}
          >
            <div className="mb-4 inline-flex h-12 w-12 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-chip)] text-[var(--text-primary)]">
              <Scissors className="h-6 w-6" />
            </div>
            <h2 className="m-0 text-[15px] font-semibold text-[var(--text-primary)]">
              开始截图或拖入图片标注
            </h2>
            <p className="mt-1.5 max-w-md text-[12.5px] leading-relaxed text-[var(--text-muted)]">
              支持拖放 PNG/JPG/WebP 图片、按{" "}
              <kbd className="rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[10.5px]">
                ⌘V
              </kbd>{" "}
              直接粘贴剪贴板图片，或调用原生截屏。
            </p>
            <div className="mt-5 flex flex-wrap items-center justify-center gap-2">
              <Button size="sm" variant="primary" onClick={() => void handleOpenOverlay()}>
                <Scissors className="h-3.5 w-3.5" />
                {isTauri() ? "全屏遮罩选区" : "加载示例画布"}
              </Button>
              <Button size="sm" variant="secondary" onClick={() => fileInputRef.current?.click()}>
                <ImagePlus className="h-3.5 w-3.5" />
                选择本地图片
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void handlePasteFromClipboard()}>
                <ClipboardPaste className="h-3.5 w-3.5" />
                粘贴剪贴板图片
              </Button>
              {isTauri() && (
                <Button
                  size="sm"
                  variant="ghost"
                  onClick={() => setImageDataUrl(makeSampleCanvasDataUrl())}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  示例画布
                </Button>
              )}
            </div>
          </div>
        )}
      </div>
    </ToolShell>
  );
}
