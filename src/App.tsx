import React, { Suspense, lazy, useEffect } from "react";
import { Sidebar } from "@/components/Sidebar";
import { CommandPaletteModal } from "@/components/CommandPaletteModal";
import { ToastHost } from "@/components/ui";
import { isTauri } from "@/lib/tauri";
import { applyThemeClass, useAppStore } from "@/store/useAppStore";
import type { ToolId } from "@/types/tools";

const PaletteWindow = lazy(() => import("@/windows/PaletteWindow"));
const CaptureOverlayWindow = lazy(() => import("@/windows/CaptureOverlayWindow"));
const PinWindow = lazy(() => import("@/windows/PinWindow"));
const StickyNoteWindow = lazy(() => import("@/windows/StickyNoteWindow"));

const TOOL_COMPONENTS: Record<ToolId, React.LazyExoticComponent<React.ComponentType>> = {
  // System (1-7)
  clipboard: lazy(() => import("@/tools/system/ClipboardTool")),
  screenshot: lazy(() => import("@/tools/system/ScreenshotTool")),
  pin: lazy(() => import("@/tools/system/PinTool")),
  "color-picker": lazy(() => import("@/tools/system/ColorPickerTool")),
  ocr: lazy(() => import("@/tools/system/OcrTool")),
  "command-palette": lazy(() => import("@/tools/system/CommandPaletteTool")),
  snippets: lazy(() => import("@/tools/system/SnippetsTool")),
  // Media & Files (8-13)
  "image-converter": lazy(() => import("@/tools/media/ImageConverterTool")),
  qrcode: lazy(() => import("@/tools/media/QrCodeTool")),
  "icon-generator": lazy(() => import("@/tools/media/IconGeneratorTool")),
  "batch-rename": lazy(() => import("@/tools/media/BatchRenameTool")),
  "file-hash": lazy(() => import("@/tools/media/FileHashTool")),
  "screen-recorder": lazy(() => import("@/tools/media/ScreenRecorderTool")),
  // Dev & Text (14-22)
  "json-tool": lazy(() => import("@/tools/dev/JsonTool")),
  codec: lazy(() => import("@/tools/dev/CodecTool")),
  timestamp: lazy(() => import("@/tools/dev/TimestampTool")),
  "text-diff": lazy(() => import("@/tools/dev/TextDiffTool")),
  "regex-tester": lazy(() => import("@/tools/dev/RegexTesterTool")),
  "id-password": lazy(() => import("@/tools/dev/IdPasswordTool")),
  "cron-parser": lazy(() => import("@/tools/dev/CronParserTool")),
  "color-studio": lazy(() => import("@/tools/dev/ColorStudioTool")),
  "base-unit": lazy(() => import("@/tools/dev/BaseUnitTool")),
  // Daily (23-29)
  "sticky-notes": lazy(() => import("@/tools/daily/StickyNotesTool")),
  translator: lazy(() => import("@/tools/daily/TranslatorTool")),
  "keep-awake": lazy(() => import("@/tools/daily/KeepAwakeTool")),
  pomodoro: lazy(() => import("@/tools/daily/PomodoroTool")),
  "network-hosts": lazy(() => import("@/tools/daily/NetworkHostsTool")),
  calculator: lazy(() => import("@/tools/daily/CalculatorTool")),
  "window-manager": lazy(() => import("@/tools/daily/WindowManagerTool")),
  // Settings
  settings: lazy(() => import("@/tools/settings/SettingsTool")),
};

function LoadingFallback() {
  return (
    <div className="flex h-full w-full items-center justify-center text-[13px] text-[var(--text-muted)]">
      加载中...
    </div>
  );
}

export default function App() {
  const params = new URLSearchParams(window.location.search);
  const windowKind = params.get("window");

  const activeTool = useAppStore((s) => s.activeTool);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const setPaletteOpen = useAppStore((s) => s.setPaletteOpen);
  const loadBootstrap = useAppStore((s) => s.loadBootstrap);
  const theme = useAppStore((s) => s.settings.theme);
  const triggerAction = useAppStore((s) => s.triggerAction);
  const sendHandoff = useAppStore((s) => s.sendHandoff);

  useEffect(() => {
    void loadBootstrap();
  }, [loadBootstrap]);

  useEffect(() => {
    if (windowKind === "palette" || windowKind === "capture" || windowKind === "pin") {
      document.documentElement.classList.add("window-transparent");
      return () => document.documentElement.classList.remove("window-transparent");
    }
  }, [windowKind]);

  useEffect(() => {
    applyThemeClass(theme);
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => applyThemeClass("system");
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [theme]);

  useEffect(() => {
    if (windowKind) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "k") {
        e.preventDefault();
        setPaletteOpen(!useAppStore.getState().paletteOpen);
      } else if ((e.metaKey || e.ctrlKey) && e.key === ",") {
        e.preventDefault();
        setActiveTool("settings");
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [windowKind, setPaletteOpen, setActiveTool]);

  useEffect(() => {
    if (!isTauri() || windowKind) return;
    let unlistenNav: (() => void) | undefined;
    let unlistenAction: (() => void) | undefined;
    let unlistenHandoff: (() => void) | undefined;

    void (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      unlistenNav = await listen<string>("doraemon://navigate", (e) => {
        if (e.payload && e.payload in TOOL_COMPONENTS) {
          setActiveTool(e.payload as ToolId);
        }
      });
      unlistenAction = await listen<string>("doraemon://trigger-action", (e) => {
        if (e.payload) triggerAction(e.payload);
      });
      unlistenHandoff = await listen<{
        target: ToolId;
        imageDataUrl?: string;
        text?: string;
        colorHex?: string;
      }>("doraemon://handoff", (e) => {
        if (e.payload?.target) sendHandoff(e.payload);
      });
    })();

    return () => {
      unlistenNav?.();
      unlistenAction?.();
      unlistenHandoff?.();
    };
  }, [windowKind, setActiveTool, triggerAction, sendHandoff]);

  if (windowKind === "palette") {
    return (
      <Suspense fallback={null}>
        <PaletteWindow />
      </Suspense>
    );
  }
  if (windowKind === "capture") {
    return (
      <Suspense fallback={null}>
        <CaptureOverlayWindow mode={(params.get("mode") as "screenshot" | "color" | "ocr" | "qr") || "screenshot"} />
      </Suspense>
    );
  }
  if (windowKind === "pin") {
    return (
      <Suspense fallback={null}>
        <PinWindow pinId={params.get("id") || ""} />
      </Suspense>
    );
  }
  if (windowKind === "note") {
    return (
      <Suspense fallback={null}>
        <StickyNoteWindow noteId={params.get("id") || ""} />
      </Suspense>
    );
  }

  const ActiveComponent = TOOL_COMPONENTS[activeTool] ?? TOOL_COMPONENTS.clipboard;

  return (
    <div className="flex h-screen w-screen overflow-hidden bg-[var(--bg-app)] text-[var(--text-primary)]">
      <Sidebar />
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden">
        <Suspense fallback={<LoadingFallback />}>
          <ActiveComponent />
        </Suspense>
      </main>
      <CommandPaletteModal />
      <ToastHost />
    </div>
  );
}
