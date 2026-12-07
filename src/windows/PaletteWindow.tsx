import { useCallback, useEffect, useRef } from "react";
import { CommandPaletteContent } from "@/components/CommandPaletteModal";
import { ToastHost } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";

export default function PaletteWindow() {
  const readyAtRef = useRef<number>(Date.now());

  const hideWindow = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide();
    } catch {
      await api.closeWindowByLabel("palette").catch(() => {});
    }
  }, []);

  useEffect(() => {
    readyAtRef.current = Date.now();
    const onFocus = () => {
      readyAtRef.current = Date.now();
    };
    const onBlur = () => {
      // Avoid hiding on transient focus handoff right after window reveal
      if (Date.now() - readyAtRef.current < 160) return;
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
        className="w-full !bg-[var(--bg-glass)] backdrop-blur-[32px] backdrop-saturate-[160%]"
      />
      <ToastHost />
    </div>
  );
}
