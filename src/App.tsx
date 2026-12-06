import React, { Suspense, lazy, useEffect, useState } from "react";
import { Sidebar } from "@/components/Sidebar";
import { CommandPaletteModal } from "@/components/CommandPaletteModal";
import { ErrorBoundary } from "@/components/ErrorBoundary";
import { ToastHost } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { AppSettings, ToolId } from "@/types/tools";

const MenubarWindow = lazy(() => import("@/windows/MenubarWindow"));
const IBarWindow = lazy(() => import("@/windows/IBarWindow"));
const PaletteWindow = lazy(() => import("@/windows/PaletteWindow"));
const ClipboardWindow = lazy(() => import("@/windows/ClipboardWindow"));
const AiPopupWindow = lazy(() => import("@/windows/AiPopupWindow"));
const CaptureOverlayWindow = lazy(() => import("@/windows/CaptureOverlayWindow"));
const PinWindow = lazy(() => import("@/windows/PinWindow"));
const ScreenTranslateWindow = lazy(() => import("@/windows/ScreenTranslateWindow"));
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
  menubar: lazy(() => import("@/tools/system/MenubarTool")),
  vpn: lazy(() => import("@/tools/system/VpnTool")),
  // Media & Files (8-13)
  "image-converter": lazy(() => import("@/tools/media/ImageConverterTool")),
  qrcode: lazy(() => import("@/tools/media/QrCodeTool")),
  "icon-generator": lazy(() => import("@/tools/media/IconGeneratorTool")),
  "batch-rename": lazy(() => import("@/tools/media/BatchRenameTool")),
  "file-hash": lazy(() => import("@/tools/media/FileHashTool")),
  "file-sync": lazy(() => import("@/tools/media/FileSyncTool")),
  "screen-recorder": lazy(() => import("@/tools/media/ScreenRecorderTool")),
  // Dev & Text (14-22)
  "json-tool": lazy(() => import("@/tools/dev/JsonTool")),
  codec: lazy(() => import("@/tools/dev/CodecTool")),
  timestamp: lazy(() => import("@/tools/dev/TimestampTool")),
  "text-diff": lazy(() => import("@/tools/dev/TextDiffTool")),
  "regex-tester": lazy(() => import("@/tools/dev/RegexTesterTool")),
  "id-password": lazy(() => import("@/tools/dev/IdPasswordTool")),
  "two-fa": lazy(() => import("@/tools/dev/TwoFaTool")),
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

const PomodoroToolComponent = TOOL_COMPONENTS.pomodoro;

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
  const syncSettingsFromEvent = useAppStore((s) => s.syncSettingsFromEvent);
  const syncResolvedTheme = useAppStore((s) => s.syncResolvedTheme);
  const setShortcutWarnings = useAppStore((s) => s.setShortcutWarnings);
  const toast = useAppStore((s) => s.toast);

  // Keep Pomodoro mounted after first visit so timers, tray title, and hydration reminders survive tool switches.
  const [pomodoroMounted, setPomodoroMounted] = useState(activeTool === "pomodoro");
  useEffect(() => {
    if (activeTool === "pomodoro" && !pomodoroMounted) {
      setPomodoroMounted(true);
    }
  }, [activeTool, pomodoroMounted]);

  useEffect(() => {
    void loadBootstrap({ skipPlatformInfo: Boolean(windowKind) });
  }, [loadBootstrap, windowKind]);

  useEffect(() => {
    if (
      windowKind === "menubar" ||
      windowKind === "ibar" ||
      windowKind === "palette" ||
      windowKind === "clipboard" ||
      windowKind === "ai-popup" ||
      windowKind === "capture" ||
      windowKind === "pin" ||
      windowKind === "screen-translate" ||
      windowKind === "note"
    ) {
      document.documentElement.classList.add("window-transparent");
      return () => document.documentElement.classList.remove("window-transparent");
    }
  }, [windowKind]);

  useEffect(() => {
    syncResolvedTheme();
    if (theme !== "system") return;
    const mq = window.matchMedia("(prefers-color-scheme: dark)");
    const listener = () => syncResolvedTheme();
    mq.addEventListener("change", listener);
    return () => mq.removeEventListener("change", listener);
  }, [syncResolvedTheme, theme]);

  useEffect(() => {
    if (windowKind) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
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

  // Prevent WKWebView / WebView2 from navigating to file:// when files are dropped outside a dropzone.
  useEffect(() => {
    if (windowKind) return;
    const blockFileNav = (e: DragEvent) => {
      if (e.dataTransfer?.types?.includes("Files")) {
        e.preventDefault();
      }
    };
    window.addEventListener("dragover", blockFileNav);
    window.addEventListener("drop", blockFileNav);
    return () => {
      window.removeEventListener("dragover", blockFileNav);
      window.removeEventListener("drop", blockFileNav);
    };
  }, [windowKind]);

  // Keep settings & theme synced across all windows (fixes stale floating palette overwriting settings).
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const register = async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const bind = async <T,>(event: string, handler: (payload: T) => void) => {
        const unlisten = await listen<T>(event, (e) => {
          if (!disposed) handler(e.payload);
        });
        if (disposed) {
          unlisten();
        } else {
          unlisteners.push(unlisten);
        }
      };

      await bind<AppSettings>("doraemon://settings-changed", (payload) => {
        if (payload) syncSettingsFromEvent(payload);
      });

      if (!windowKind) {
        await bind<string[]>("doraemon://shortcut-warnings", (warnings) => {
          const list = Array.isArray(warnings) ? warnings : [];
          setShortcutWarnings(list);
          if (list.length > 0) {
            toast(list[0], "error");
          }
        });
        await bind<string>("doraemon://navigate", (payload) => {
          if (payload && Object.hasOwn(TOOL_COMPONENTS, payload)) {
            setActiveTool(payload as ToolId);
          }
        });
        await bind<string>("doraemon://trigger-action", (payload) => {
          if (payload === "screen-translate") {
            void api.quickScreenTranslate().catch((e) => {
              toast(`打开整页翻译失败: ${String(e)}`, "error");
            });
            return;
          }
          if (payload === "screenshot") {
            void api.openCaptureWindow("screenshot").catch((e) => {
              toast(`启动选区截图失败: ${String(e)}`, "error");
            });
            return;
          }
          if (payload) triggerAction(payload);
        });
        await bind<{
          target: ToolId;
          imageDataUrl?: string;
          text?: string;
          colorHex?: string;
        }>("doraemon://handoff", (payload) => {
          if (payload?.target) sendHandoff(payload);
        });
        await bind<string>("doraemon://open-settings-tab", (tabName) => {
          if (tabName) sendHandoff({ target: "settings", text: tabName });
        });
      }
    };

    void register();

    return () => {
      disposed = true;
      for (const fn of unlisteners) fn();
    };
  }, [
    windowKind,
    setActiveTool,
    triggerAction,
    sendHandoff,
    syncSettingsFromEvent,
    setShortcutWarnings,
    toast,
  ]);

  if (windowKind === "menubar") {
    return (
      <Suspense fallback={null}>
        <MenubarWindow />
      </Suspense>
    );
  }
  if (windowKind === "ibar") {
    return (
      <Suspense fallback={null}>
        <IBarWindow />
      </Suspense>
    );
  }
  if (windowKind === "palette") {
    return (
      <Suspense fallback={null}>
        <PaletteWindow />
      </Suspense>
    );
  }
  if (windowKind === "clipboard") {
    return (
      <Suspense fallback={null}>
        <ClipboardWindow />
      </Suspense>
    );
  }
  if (windowKind === "ai-popup") {
    return (
      <Suspense fallback={null}>
        <AiPopupWindow />
      </Suspense>
    );
  }
  if (windowKind === "capture") {
    return (
      <Suspense fallback={null}>
        <CaptureOverlayWindow
          mode={
            (params.get("mode") as "screenshot" | "color" | "ocr" | "translate" | "qr") ||
            "screenshot"
          }
          displayLabel={params.get("label") || "capture-0"}
        />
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
  if (windowKind === "screen-translate") {
    return (
      <Suspense fallback={null}>
        <ScreenTranslateWindow itemId={params.get("id") || ""} />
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
      <main className="relative flex min-w-0 flex-1 flex-col overflow-hidden bg-[var(--bg-app)]">
        {pomodoroMounted && (
          <div
            className={
              activeTool === "pomodoro"
                ? "flex h-full min-h-0 flex-1 flex-col overflow-hidden"
                : "hidden"
            }
          >
            <ErrorBoundary
              key="pomodoro"
              scope="pomodoro"
              onGoHome={() => setActiveTool("clipboard")}
            >
              <Suspense fallback={<LoadingFallback />}>
                <PomodoroToolComponent />
              </Suspense>
            </ErrorBoundary>
          </div>
        )}
        {activeTool !== "pomodoro" && (
          <ErrorBoundary
            key={activeTool}
            scope={activeTool}
            onGoHome={() => setActiveTool("clipboard")}
          >
            <Suspense fallback={<LoadingFallback />}>
              <ActiveComponent />
            </Suspense>
          </ErrorBoundary>
        )}
      </main>
      <CommandPaletteModal />
      <ToastHost />
    </div>
  );
}
