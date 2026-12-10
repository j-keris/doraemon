import { Suspense, lazy, useEffect, useMemo } from "react";
import { registerTauriListeners } from "@/lib/useTauriEvents";
import { applyPerformanceClass, useAppStore } from "@/store/useAppStore";
import type { AppSettings } from "@/types/tools";

const MainShell = lazy(() => import("./MainShell"));
const MenubarWindow = lazy(() => import("@/windows/MenubarWindow"));
const IBarWindow = lazy(() => import("@/windows/IBarWindow"));
const PaletteWindow = lazy(() => import("@/windows/PaletteWindow"));
const ClipboardWindow = lazy(() => import("@/windows/ClipboardWindow"));
const AiPopupWindow = lazy(() => import("@/windows/AiPopupWindow"));
const loadCaptureOverlayWindow = () => import("@/windows/CaptureOverlayWindow");
const CaptureOverlayWindow = lazy(loadCaptureOverlayWindow);
const PinWindow = lazy(() => import("@/windows/PinWindow"));
const StickyNoteWindow = lazy(() => import("@/windows/StickyNoteWindow"));

// Kick off CaptureOverlayWindow chunk fetch immediately on cold capture window boot.
if (
  typeof window !== "undefined" &&
  new URLSearchParams(window.location.search).get("window") === "capture"
) {
  void loadCaptureOverlayWindow();
}

const TRANSPARENT_WINDOW_KINDS = new Set([
  "menubar",
  "ibar",
  "palette",
  "clipboard",
  "ai-popup",
  "capture",
  "pin",
  "note",
]);

// Minimal floating windows rely on localStorage + settings-changed events and skip eager getSettings IPC.
const SKIP_BOOTSTRAP_WINDOW_KINDS = new Set(["pin", "ibar", "capture", "note", "clipboard"]);

function MainLoadingFallback() {
  return (
    <div className="flex h-screen w-screen items-center justify-center bg-[var(--bg-app)] text-[13px] text-[var(--text-muted)]">
      加载中...
    </div>
  );
}

export default function App() {
  const { windowKind, captureMode, captureLabel, itemId } = useMemo(() => {
    const params = new URLSearchParams(window.location.search);
    return {
      windowKind: params.get("window"),
      captureMode:
        (params.get("mode") as "screenshot" | "color" | "ocr" | "qr") || "screenshot",
      captureLabel: params.get("label") || "capture-0",
      itemId: params.get("id") || "",
    };
  }, []);

  const loadBootstrap = useAppStore((s) => s.loadBootstrap);
  const theme = useAppStore((s) => s.settings.theme);
  const syncSettingsFromEvent = useAppStore((s) => s.syncSettingsFromEvent);
  const syncResolvedTheme = useAppStore((s) => s.syncResolvedTheme);

  // Floating windows that need live backend settings (menubar / palette / ai-popup) fetch without platformInfo;
  // MainShell runs the full bootstrap when mounted; minimal windows skip redundant startup IPC entirely.
  useEffect(() => {
    applyPerformanceClass(useAppStore.getState().performanceMode);
    if (!windowKind || SKIP_BOOTSTRAP_WINDOW_KINDS.has(windowKind)) return;
    void loadBootstrap({ skipPlatformInfo: true });
  }, [loadBootstrap, windowKind]);

  useEffect(() => {
    if (windowKind && TRANSPARENT_WINDOW_KINDS.has(windowKind)) {
      document.documentElement.classList.add("window-transparent");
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

  // Keep settings & theme synced across all windows.
  useEffect(() => {
    return registerTauriListeners(async (bind) => {
      await bind<AppSettings>("doraemon://settings-changed", (payload) => {
        if (payload) syncSettingsFromEvent(payload);
      });
    });
  }, [syncSettingsFromEvent]);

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
        <CaptureOverlayWindow mode={captureMode} displayLabel={captureLabel} />
      </Suspense>
    );
  }
  if (windowKind === "pin") {
    return (
      <Suspense fallback={null}>
        <PinWindow pinId={itemId} />
      </Suspense>
    );
  }
  if (windowKind === "note") {
    return (
      <Suspense fallback={null}>
        <StickyNoteWindow noteId={itemId} />
      </Suspense>
    );
  }

  return (
    <Suspense fallback={<MainLoadingFallback />}>
      <MainShell />
    </Suspense>
  );
}
