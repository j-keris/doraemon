import { useCallback, useEffect, useRef } from "react";
import { CommandPaletteContent } from "@/components/CommandPaletteModal";
import { ToastHost } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useWindowReveal } from "@/lib/useWindowReveal";

export default function PaletteWindow() {
  const readyAtRef = useRef<number>(Date.now());

  const hideWindow = useCallback(async () => {
    if (!isTauri()) return;
    await api.closeWindowByLabel("palette").catch(async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide().catch(() => {});
    });
  }, []);

  useWindowReveal({
    ready: true,
    onRevealed: () => {
      readyAtRef.current = Date.now();
    },
  });

  useEffect(() => {
    readyAtRef.current = Date.now();
    const onFocus = () => {
      readyAtRef.current = Date.now();
    };
    const onBlur = () => {
      // Match Rust PALETTE_BLUR_DEBOUNCE_MS (280ms) to ignore transient focus handoff on reveal
      if (Date.now() - readyAtRef.current < 280) return;
      void hideWindow();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
    };
  }, [hideWindow]);

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-transparent p-3 select-none">
      <CommandPaletteContent
        mode="window"
        onClose={() => void hideWindow()}
        className="max-h-full w-full !bg-[var(--bg-glass)] backdrop-blur-xl"
      />
      <ToastHost />
    </div>
  );
}
