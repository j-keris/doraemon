import { create } from "zustand";
import { api, isTauri } from "@/lib/tauri";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type PlatformInfo,
  type ToolHandoff,
  type ToolId,
} from "@/types/tools";

export interface ToastItem {
  id: string;
  message: string;
  tone: "info" | "success" | "error";
}

interface AppStore {
  activeTool: ToolId;
  settings: AppSettings;
  platformInfo: PlatformInfo | null;
  paletteOpen: boolean;
  sidebarCollapsed: boolean;
  handoff: ToolHandoff | null;
  pendingAction: { action: string; timestamp: number } | null;
  toasts: ToastItem[];
  resolvedTheme: "light" | "dark";

  setActiveTool: (id: ToolId) => void;
  setPaletteOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  loadBootstrap: () => Promise<void>;
  updateSettings: (partial: Partial<AppSettings>) => Promise<void>;
  sendHandoff: (payload: Omit<ToolHandoff, "timestamp">) => void;
  consumeHandoff: (target: ToolId) => ToolHandoff | null;
  triggerAction: (action: string) => void;
  consumeAction: (action: string) => boolean;
  toast: (message: string, tone?: ToastItem["tone"]) => void;
  dismissToast: (id: string) => void;
  refreshPlatformInfo: () => Promise<void>;
}

const LOCAL_SETTINGS_KEY = "doraemon.settings.v1";

function loadLocalSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(LOCAL_SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    return { ...DEFAULT_SETTINGS, ...JSON.parse(raw) };
  } catch {
    return DEFAULT_SETTINGS;
  }
}

export function applyThemeClass(theme: AppSettings["theme"]): "light" | "dark" {
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const effective: "light" | "dark" =
    theme === "system" ? (prefersDark ? "dark" : "light") : theme;
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("dark", effective === "dark");
  }
  return effective;
}

export const useAppStore = create<AppStore>((set, get) => ({
  activeTool: "clipboard",
  settings: DEFAULT_SETTINGS,
  platformInfo: null,
  paletteOpen: false,
  sidebarCollapsed: false,
  handoff: null,
  pendingAction: null,
  toasts: [],
  resolvedTheme: "light",

  setActiveTool: (id) => set({ activeTool: id }),
  setPaletteOpen: (open) => set({ paletteOpen: open }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  loadBootstrap: async () => {
    let settings = loadLocalSettings();
    let platformInfo: PlatformInfo | null = null;
    if (isTauri()) {
      try {
        settings = await api.getSettings();
      } catch (e) {
        console.warn("Failed to load settings from backend:", e);
      }
      try {
        platformInfo = await api.getPlatformInfo();
      } catch (e) {
        console.warn("Failed to load platform info:", e);
      }
    } else {
      platformInfo = {
        os: navigator.platform.toLowerCase().includes("mac") ? "macos" : "web",
        arch: "browser",
        permissions: { screenRecording: "not_required", accessibility: "not_required" },
        hasFfmpeg: false,
        hasTesseract: false,
        hasSwift: false,
        dataDir: "browser://localStorage",
      };
    }
    const resolvedTheme = applyThemeClass(settings.theme);
    set({ settings, platformInfo, resolvedTheme });
  },

  refreshPlatformInfo: async () => {
    if (!isTauri()) return;
    try {
      const platformInfo = await api.getPlatformInfo();
      set({ platformInfo });
    } catch {
      // ignore transient error
    }
  },

  updateSettings: async (partial) => {
    const next: AppSettings = {
      ...get().settings,
      ...partial,
      shortcuts: partial.shortcuts ?? get().settings.shortcuts,
      translator: partial.translator ?? get().settings.translator,
    };
    const resolvedTheme = applyThemeClass(next.theme);
    set({ settings: next, resolvedTheme });
    try {
      localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(next));
    } catch {
      // ignore storage quota
    }
    if (isTauri()) {
      try {
        const saved = await api.saveSettings(next);
        set({ settings: saved });
      } catch (e) {
        get().toast(`保存设置失败: ${String(e)}`, "error");
      }
    }
  },

  sendHandoff: (payload) => {
    set({
      activeTool: payload.target,
      handoff: { ...payload, timestamp: Date.now() },
    });
  },

  consumeHandoff: (target) => {
    const cur = get().handoff;
    if (cur && cur.target === target) {
      set({ handoff: null });
      return cur;
    }
    return null;
  },

  triggerAction: (action) => {
    set({ pendingAction: { action, timestamp: Date.now() } });
  },

  consumeAction: (action) => {
    const cur = get().pendingAction;
    if (cur && cur.action === action) {
      set({ pendingAction: null });
      return true;
    }
    return false;
  },

  toast: (message, tone = "info") => {
    const id = `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
    set((s) => ({ toasts: [...s.toasts.slice(-3), { id, message, tone }] }));
    setTimeout(() => {
      set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) }));
    }, 2800);
  },

  dismissToast: (id) => set((s) => ({ toasts: s.toasts.filter((t) => t.id !== id) })),
}));
