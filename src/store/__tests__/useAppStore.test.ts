import { beforeEach, describe, expect, it, vi } from "vitest";
import { DEFAULT_SETTINGS, type AppSettings } from "@/types/tools";

type Deferred<T> = {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
};

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

const mockGetSettings = vi.fn<() => Promise<AppSettings>>();
const mockSaveSettings = vi.fn<(s: AppSettings, applyAutostart?: boolean) => Promise<AppSettings>>();
const mockGetPlatformInfo = vi.fn();

vi.mock("@/lib/tauri", () => ({
  isTauri: () => true,
  api: {
    getSettings: () => mockGetSettings(),
    saveSettings: (s: AppSettings, applyAutostart?: boolean) =>
      mockSaveSettings(s, applyAutostart),
    getPlatformInfo: () => mockGetPlatformInfo(),
  },
}));

describe("useAppStore settings concurrency guards", () => {
  beforeEach(() => {
    vi.resetModules();
    mockGetSettings.mockReset();
    mockSaveSettings.mockReset();
    mockGetPlatformInfo.mockReset();
  });

  it("drops an older concurrent refreshSettings response that resolves out of order", async () => {
    const first = createDeferred<AppSettings>();
    const second = createDeferred<AppSettings>();
    mockGetSettings
      .mockReturnValueOnce(first.promise)
      .mockReturnValueOnce(second.promise);

    const { useAppStore } = await import("@/store/useAppStore");
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, launchAtLogin: true } });

    const p1 = useAppStore.getState().refreshSettings();
    const p2 = useAppStore.getState().refreshSettings();

    second.resolve({ ...DEFAULT_SETTINGS, launchAtLogin: false });
    await p2;
    expect(useAppStore.getState().settings.launchAtLogin).toBe(false);

    first.resolve({ ...DEFAULT_SETTINGS, launchAtLogin: true });
    await p1;
    expect(useAppStore.getState().settings.launchAtLogin).toBe(false);
  });

  it("defers refreshSettings during an in-flight updateSettings and refreshes after commit", async () => {
    const saveDeferred = createDeferred<AppSettings>();
    const postSaveRefresh = createDeferred<AppSettings>();
    mockSaveSettings.mockReturnValueOnce(saveDeferred.promise);
    mockGetSettings.mockReturnValueOnce(postSaveRefresh.promise);

    const { useAppStore } = await import("@/store/useAppStore");
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, launchAtLogin: false } });

    const savePromise = useAppStore.getState().updateSettings({ launchAtLogin: true });
    expect(useAppStore.getState().settings.launchAtLogin).toBe(true);

    // Focus refresh during save must be deferred rather than fetching pre-commit state.
    await useAppStore.getState().refreshSettings();
    expect(mockGetSettings).not.toHaveBeenCalled();
    expect(useAppStore.getState().settings.launchAtLogin).toBe(true);

    saveDeferred.resolve({ ...DEFAULT_SETTINGS, launchAtLogin: true });
    await savePromise;
    expect(mockSaveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ launchAtLogin: true }),
      true,
    );

    // Deferred refresh runs once the save finishes.
    expect(mockGetSettings).toHaveBeenCalledTimes(1);
    postSaveRefresh.resolve({ ...DEFAULT_SETTINGS, launchAtLogin: true });
    await Promise.resolve();
    expect(useAppStore.getState().settings.launchAtLogin).toBe(true);
  });

  it("prevents a slow loadBootstrap from overwriting a newer refreshSettings result", async () => {
    const bootSettings = createDeferred<AppSettings>();
    const bootPlatform = createDeferred<null>();
    const freshSettings = createDeferred<AppSettings>();
    mockGetSettings
      .mockReturnValueOnce(bootSettings.promise)
      .mockReturnValueOnce(freshSettings.promise);
    mockGetPlatformInfo.mockReturnValueOnce(bootPlatform.promise);

    const { useAppStore } = await import("@/store/useAppStore");
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, launchAtLogin: false } });

    const bootPromise = useAppStore.getState().loadBootstrap();
    const refreshPromise = useAppStore.getState().refreshSettings();

    freshSettings.resolve({ ...DEFAULT_SETTINGS, launchAtLogin: true });
    await refreshPromise;
    expect(useAppStore.getState().settings.launchAtLogin).toBe(true);

    bootSettings.resolve({ ...DEFAULT_SETTINGS, launchAtLogin: false });
    bootPlatform.resolve(null);
    await bootPromise;
    expect(useAppStore.getState().settings.launchAtLogin).toBe(true);
  });

  it("passes applyAutostart=false for unrelated settings updates", async () => {
    mockSaveSettings.mockResolvedValueOnce({
      ...DEFAULT_SETTINGS,
      theme: "dark",
      launchAtLogin: true,
    });

    const { useAppStore } = await import("@/store/useAppStore");
    useAppStore.setState({ settings: { ...DEFAULT_SETTINGS, theme: "light", launchAtLogin: false } });

    await useAppStore.getState().updateSettings({ theme: "dark" });
    expect(mockSaveSettings).toHaveBeenCalledWith(
      expect.objectContaining({ theme: "dark" }),
      false,
    );
    expect(useAppStore.getState().settings.launchAtLogin).toBe(true);
  });
});
