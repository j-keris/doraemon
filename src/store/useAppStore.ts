import { flushSync } from "react-dom";
import { create } from "zustand";
import { api, isTauri } from "@/lib/tauri";
import {
  DEFAULT_SETTINGS,
  type AppSettings,
  type PermissionKind,
  type PlatformInfo,
  type ToolHandoff,
  type ToolId,
} from "@/types/tools";

export interface ToastItem {
  id: string;
  message: string;
  tone: "info" | "success" | "error";
}

export type ThemeClickCoords = { clientX: number; clientY: number };

interface AppStore {
  activeTool: ToolId;
  settings: AppSettings;
  platformInfo: PlatformInfo | null;
  paletteOpen: boolean;
  sidebarCollapsed: boolean;
  performanceMode: boolean;
  shortcutWarnings: string[];
  handoff: ToolHandoff | null;
  pendingAction: { action: string; timestamp: number } | null;
  toasts: ToastItem[];
  resolvedTheme: "light" | "dark";

  setActiveTool: (id: ToolId) => void;
  setPaletteOpen: (open: boolean) => void;
  toggleSidebar: () => void;
  setPerformanceMode: (enabled: boolean) => void;
  setShortcutWarnings: (warnings: string[]) => void;
  syncResolvedTheme: () => void;
  syncSettingsFromEvent: (settings: AppSettings) => void;
  loadBootstrap: (options?: { skipPlatformInfo?: boolean }) => Promise<void>;
  updateSettings: (partial: Partial<AppSettings>) => Promise<boolean>;
  setThemeWithTransition: (
    nextPref: AppSettings["theme"],
    coords?: ThemeClickCoords,
  ) => Promise<void>;
  sendHandoff: (payload: Omit<ToolHandoff, "timestamp">) => void;
  consumeHandoff: (target: ToolId) => ToolHandoff | null;
  openPermissions: (kind?: PermissionKind) => void;
  triggerAction: (action: string) => void;
  consumeAction: (action: string) => boolean;
  toast: (message: string, tone?: ToastItem["tone"]) => void;
  dismissToast: (id: string) => void;
  refreshSettings: () => Promise<void>;
  refreshPlatformInfo: () => Promise<void>;
}

const LOCAL_SETTINGS_KEY = "doraemon.settings.v1";
const LOCAL_PERF_MODE_KEY = "doraemon.perfMode.v1";

function normalizeSettings(parsed?: Partial<AppSettings> | null): AppSettings {
  if (!parsed) return DEFAULT_SETTINGS;
  return {
    ...DEFAULT_SETTINGS,
    ...parsed,
    shortcuts: { ...DEFAULT_SETTINGS.shortcuts, ...(parsed.shortcuts ?? {}) },
    translator: { ...DEFAULT_SETTINGS.translator, ...(parsed.translator ?? {}) },
    menubar: { ...DEFAULT_SETTINGS.menubar, ...(parsed.menubar ?? {}) },
    sync: { ...DEFAULT_SETTINGS.sync, ...(parsed.sync ?? {}) },
    ai: { ...DEFAULT_SETTINGS.ai, ...(parsed.ai ?? {}) },
  };
}

function stripSensitiveSettings(settings: AppSettings): AppSettings {
  if (!settings.translator.apiKey) return settings;
  return {
    ...settings,
    translator: {
      ...settings.translator,
      apiKey: "",
    },
  };
}

function persistLocalSettings(settings: AppSettings): void {
  try {
    localStorage.setItem(LOCAL_SETTINGS_KEY, JSON.stringify(stripSensitiveSettings(settings)));
  } catch {
    // ignore storage quota
  }
}

function loadLocalSettings(): AppSettings {
  try {
    const raw = localStorage.getItem(LOCAL_SETTINGS_KEY);
    if (!raw) return DEFAULT_SETTINGS;
    const normalized = normalizeSettings(JSON.parse(raw) as Partial<AppSettings>);
    if (normalized.translator.apiKey) {
      const cleaned = stripSensitiveSettings(normalized);
      persistLocalSettings(cleaned);
      return cleaned;
    }
    return normalized;
  } catch {
    return DEFAULT_SETTINGS;
  }
}

function loadPerformanceMode(): boolean {
  try {
    return localStorage.getItem(LOCAL_PERF_MODE_KEY) === "true";
  } catch {
    return false;
  }
}

export function applyPerformanceClass(enabled: boolean): void {
  if (typeof document !== "undefined") {
    document.documentElement.classList.toggle("performance-mode", enabled);
  }
}

export function applyThemeClass(theme: AppSettings["theme"]): "light" | "dark" {
  const prefersDark =
    typeof window !== "undefined" &&
    window.matchMedia("(prefers-color-scheme: dark)").matches;
  const effective: "light" | "dark" =
    theme === "system" ? (prefersDark ? "dark" : "light") : theme;
  if (typeof document !== "undefined") {
    const root = document.documentElement;
    root.classList.toggle("dark", effective === "dark");
    root.classList.toggle("light", effective === "light");
  }
  return effective;
}

const initialSettings = loadLocalSettings();
let settingsRevision = 0;
let settingsReadSeq = 0;
let pendingSaveCount = 0;
let refreshQueuedAfterSave = false;

export const useAppStore = create<AppStore>((set, get) => ({
  activeTool: "clipboard",
  settings: initialSettings,
  platformInfo: null,
  paletteOpen: false,
  sidebarCollapsed: false,
  performanceMode: loadPerformanceMode(),
  shortcutWarnings: [],
  handoff: null,
  pendingAction: null,
  toasts: [],
  resolvedTheme: applyThemeClass(initialSettings.theme),

  setActiveTool: (id) => set({ activeTool: id }),
  setPaletteOpen: (open) => set({ paletteOpen: open }),
  toggleSidebar: () => set((s) => ({ sidebarCollapsed: !s.sidebarCollapsed })),

  setPerformanceMode: (enabled) => {
    applyPerformanceClass(enabled);
    set({ performanceMode: enabled });
    try {
      localStorage.setItem(LOCAL_PERF_MODE_KEY, String(enabled));
    } catch {
      // ignore storage quota
    }
  },

  setShortcutWarnings: (warnings) => set({ shortcutWarnings: warnings }),

  syncResolvedTheme: () => {
    const resolvedTheme = applyThemeClass(get().settings.theme);
    if (get().resolvedTheme !== resolvedTheme) {
      set({ resolvedTheme });
    }
  },

  syncSettingsFromEvent: (rawSettings) => {
    settingsRevision += 1;
    settingsReadSeq += 1;
    const settings = stripSensitiveSettings(normalizeSettings(rawSettings));
    const resolvedTheme = applyThemeClass(settings.theme);
    set({ settings, resolvedTheme });
    persistLocalSettings(settings);
  },

  loadBootstrap: async (options) => {
    const perf = loadPerformanceMode();
    applyPerformanceClass(perf);

    let settings = loadLocalSettings();
    let platformInfo: PlatformInfo | null = get().platformInfo;
    if (isTauri()) {
      if (pendingSaveCount > 0) {
        refreshQueuedAfterSave = true;
        set({ performanceMode: perf });
      } else {
        const readSeq = ++settingsReadSeq;
        const startRev = settingsRevision;
        const canApplyRead = () =>
          readSeq === settingsReadSeq && settingsRevision === startRev && pendingSaveCount === 0;
        try {
          settings = stripSensitiveSettings(normalizeSettings(await api.getSettings()));
        } catch (e) {
          console.warn("Failed to load settings from backend:", e);
        }
        if (canApplyRead()) {
          persistLocalSettings(settings);
          const resolvedTheme = applyThemeClass(settings.theme);
          set({ settings, resolvedTheme, performanceMode: perf });
        } else {
          set({ performanceMode: perf });
        }
      }
      if (!options?.skipPlatformInfo) {
        try {
          platformInfo = await api.getPlatformInfo();
        } catch (e) {
          console.warn("Failed to load platform info:", e);
        }
      }
      set({ platformInfo, performanceMode: perf });
      return;
    } else if (!options?.skipPlatformInfo) {
      platformInfo = {
        os: navigator.platform.toLowerCase().includes("mac") ? "macos" : "web",
        arch: "browser",
        permissions: {
          screenRecording: "not_required",
          accessibility: "not_required",
          inputMonitoring: "not_required",
        },
        hasFfmpeg: false,
        hasTesseract: false,
        hasSwift: false,
        dataDir: "browser://localStorage",
      };
    }
    const readSeq = ++settingsReadSeq;
    const startRev = settingsRevision;
    if (readSeq === settingsReadSeq && settingsRevision === startRev && pendingSaveCount === 0) {
      persistLocalSettings(settings);
      const resolvedTheme = applyThemeClass(settings.theme);
      set({ settings, platformInfo, resolvedTheme, performanceMode: perf });
    } else {
      set({ platformInfo, performanceMode: perf });
    }
  },

  refreshSettings: async () => {
    if (!isTauri()) return;
    if (pendingSaveCount > 0) {
      refreshQueuedAfterSave = true;
      return;
    }
    const readSeq = ++settingsReadSeq;
    const startRev = settingsRevision;
    try {
      const settings = stripSensitiveSettings(normalizeSettings(await api.getSettings()));
      if (
        readSeq === settingsReadSeq &&
        settingsRevision === startRev &&
        pendingSaveCount === 0
      ) {
        persistLocalSettings(settings);
        const resolvedTheme = applyThemeClass(settings.theme);
        set({ settings, resolvedTheme });
      }
    } catch {
      // ignore transient error
    }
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
    settingsRevision += 1;
    settingsReadSeq += 1;
    const myRev = settingsRevision;
    const prev = get().settings;
    const next: AppSettings = stripSensitiveSettings({
      ...prev,
      ...partial,
      shortcuts: partial.shortcuts ?? prev.shortcuts,
      translator: partial.translator
        ? { ...prev.translator, ...partial.translator }
        : prev.translator,
      menubar: partial.menubar
        ? { ...prev.menubar, ...partial.menubar }
        : prev.menubar,
      sync: partial.sync
        ? { ...prev.sync, ...partial.sync }
        : prev.sync,
      ai: partial.ai
        ? { ...prev.ai, ...partial.ai }
        : prev.ai,
    });
    const resolvedTheme = applyThemeClass(next.theme);
    set({ settings: next, resolvedTheme });
    persistLocalSettings(next);
    if (isTauri()) {
      const applyAutostart = "launchAtLogin" in partial;
      pendingSaveCount += 1;
      try {
        const saved = stripSensitiveSettings(
          normalizeSettings(await api.saveSettings(next, applyAutostart)),
        );
        // Guard against out-of-order/stale responses overwriting newer rapid toggles.
        if (settingsRevision === myRev && get().settings === next) {
          const syncedTheme = applyThemeClass(saved.theme);
          set({ settings: saved, resolvedTheme: syncedTheme });
          persistLocalSettings(saved);
        }
        return true;
      } catch (e) {
        if (settingsRevision === myRev && get().settings === next) {
          const rollbackTheme = applyThemeClass(prev.theme);
          set({ settings: prev, resolvedTheme: rollbackTheme });
          persistLocalSettings(prev);
        }
        get().toast(`保存设置失败: ${String(e)}`, "error");
        return false;
      } finally {
        settingsReadSeq += 1;
        pendingSaveCount = Math.max(0, pendingSaveCount - 1);
        if (pendingSaveCount === 0 && refreshQueuedAfterSave) {
          refreshQueuedAfterSave = false;
          void get().refreshSettings();
        }
      }
    }
    return true;
  },

  setThemeWithTransition: async (nextPref, coords) => {
    const doc = document as Document & {
      startViewTransition?: (cb: () => void) => { ready: Promise<void> };
    };
    const prevResolved = get().resolvedTheme;
    const prefersDark = window.matchMedia("(prefers-color-scheme: dark)").matches;
    const nextResolved: "light" | "dark" =
      nextPref === "system" ? (prefersDark ? "dark" : "light") : nextPref;

    if (
      get().performanceMode ||
      !coords ||
      prevResolved === nextResolved ||
      typeof doc.startViewTransition !== "function"
    ) {
      await get().updateSettings({ theme: nextPref });
      return;
    }

    const { clientX: x, clientY: y } = coords;
    const endRadius = Math.hypot(
      Math.max(x, window.innerWidth - x),
      Math.max(y, window.innerHeight - y),
    );
    const isLightToDark = nextResolved === "dark";

    const transition = doc.startViewTransition(() => {
      flushSync(() => {
        settingsRevision += 1;
        applyThemeClass(nextPref);
        set((s) => ({
          settings: { ...s.settings, theme: nextPref },
          resolvedTheme: nextResolved,
        }));
      });
    });

    transition.ready
      .then(() => {
        const clipPath = [
          `circle(0px at ${x}px ${y}px)`,
          `circle(${endRadius}px at ${x}px ${y}px)`,
        ];
        document.documentElement.animate(
          { clipPath: isLightToDark ? clipPath : [...clipPath].reverse() },
          {
            duration: 420,
            easing: "ease-in-out",
            pseudoElement: isLightToDark
              ? "::view-transition-new(root)"
              : "::view-transition-old(root)",
          },
        );
      })
      .catch(() => {
        // Safely ignore interrupted view transitions.
      });

    await get().updateSettings({ theme: nextPref });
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

  openPermissions: (kind) => {
    get().sendHandoff({
      target: "settings",
      text: kind ? `permissions:${kind}` : "permissions",
    });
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
