import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle,
  ArrowUpRight,
  CheckCircle2,
  ClipboardList,
  Coffee,
  Command,
  Eye,
  EyeOff,
  FolderSync,
  Pause,
  Pin,
  Pipette,
  Play,
  RefreshCw,
  ScanText,
  Scissors,
  Search,
  Settings,
  Square,
  StickyNote,
  Timer,
  WifiOff,
} from "lucide-react";
import { Badge, ToastHost, formatBytes, formatRelativeTime } from "@/components/ui";
import { api, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type {
  ClipboardItem,
  KeepAwakeStatus,
  MenubarStatusSnapshot,
  SyncFolder,
  SyncOverviewStatus,
  SyncProgressEvent,
} from "@/types/tools";

type PopoverTab = "overview" | "clipboard" | "sync";

const MODE_LABEL: Record<string, string> = {
  bidirectional: "双向",
  send_only: "仅发",
  receive_only: "仅收",
};

function syncBadgeMeta(ov: SyncOverviewStatus): {
  label: string;
  dot: string;
  tone: "neutral" | "blue" | "green" | "amber" | "red";
} {
  if (!ov.enabled) {
    return { label: "同步未开启", dot: "bg-zinc-400", tone: "neutral" };
  }
  switch (ov.badge) {
    case "syncing":
      return { label: "同步中", dot: "bg-sky-500 animate-pulse", tone: "blue" };
    case "conflict":
      return { label: `${ov.conflictCount} 冲突`, dot: "bg-amber-500", tone: "amber" };
    case "error":
      return { label: `${ov.errorCount} 异常`, dot: "bg-rose-500", tone: "red" };
    case "offline":
      return { label: "Tailscale 离线", dot: "bg-zinc-400", tone: "neutral" };
    default:
      if (ov.folderCount === 0) {
        return { label: "待添加目录", dot: "bg-emerald-500/70", tone: "neutral" };
      }
      return { label: "已一致", dot: "bg-emerald-500", tone: "green" };
  }
}

export default function MenubarWindow() {
  const toast = useAppStore((s) => s.toast);
  const settings = useAppStore((s) => s.settings);
  const isMac = useAppStore((s) =>
    s.platformInfo?.os ? s.platformInfo.os === "macos" : /Mac/i.test(navigator.platform),
  );
  const [tab, setTab] = useState<PopoverTab>("overview");
  const [status, setStatus] = useState<MenubarStatusSnapshot | null>(null);
  const [clips, setClips] = useState<ClipboardItem[]>([]);
  const [clipQuery, setClipQuery] = useState("");
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [folders, setFolders] = useState<SyncFolder[]>([]);
  const [progressMap, setProgressMap] = useState<Record<string, SyncProgressEvent>>({});
  const [syncingAll, setSyncingAll] = useState(false);

  const loadingThumbsRef = useRef<Set<string>>(new Set());

  const hidePopover = useCallback(async () => {
    if (!isTauri()) return;
    await api.closeWindowByLabel("menubar").catch(async () => {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide();
    });
  }, []);

  const refreshAll = useCallback(async () => {
    if (!isTauri()) return;
    const [st, clipList, folderList] = await Promise.all([
      api.getMenubarStatus().catch(() => null),
      api.listClipboard({ limit: 20 }).catch(() => [] as ClipboardItem[]),
      api.listSyncFolders().catch(() => [] as SyncFolder[]),
    ]);
    if (st) setStatus(st);
    setClips(clipList);
    setFolders(folderList);
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  // Lazy load thumbnails for visible image clipboard items.
  useEffect(() => {
    if (!isTauri()) return;
    let cancelled = false;
    const targets = clips.filter(
      (c) => c.kind === "image" && !thumbs[c.id] && !loadingThumbsRef.current.has(c.id),
    );
    for (const item of targets.slice(0, 6)) {
      loadingThumbsRef.current.add(item.id);
      void api
        .getClipboardImageDataUrl(item.id)
        .then((url) => {
          if (!cancelled) setThumbs((prev) => ({ ...prev, [item.id]: url }));
        })
        .catch(() => {})
        .finally(() => loadingThumbsRef.current.delete(item.id));
    }
    return () => {
      cancelled = true;
    };
  }, [clips, thumbs]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        void hidePopover();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [hidePopover]);

  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    const unlisteners: Array<() => void> = [];

    const bindEvents = async () => {
      const { listen } = await import("@tauri-apps/api/event");
      const bind = async <T,>(name: string, fn: (payload: T) => void) => {
        const u = await listen<T>(name, (e) => {
          if (!disposed) fn(e.payload);
        });
        if (disposed) u();
        else unlisteners.push(u);
      };

      await bind<number>("doraemon://menubar-opened", () => {
        void refreshAll();
      });
      await bind<unknown>("doraemon://clipboard-updated", () => {
        void api
          .listClipboard({ limit: 20 })
          .then((list) => {
            if (!disposed) setClips(list);
          })
          .catch(() => {});
      });
      await bind<KeepAwakeStatus>("doraemon://keep-awake-changed", (ka) => {
        setStatus((prev) => (prev ? { ...prev, keepAwake: ka } : prev));
      });
      await bind<string | null>("doraemon://pomodoro-tray-changed", (title) => {
        setStatus((prev) => (prev ? { ...prev, pomodoroTitle: title } : prev));
      });
      await bind<SyncOverviewStatus>("doraemon://sync-overview-changed", (ov) => {
        setStatus((prev) => (prev ? { ...prev, sync: ov } : prev));
        void api
          .listSyncFolders()
          .then((list) => {
            if (!disposed) setFolders(list);
          })
          .catch(() => {});
      });
      await bind<SyncProgressEvent>("doraemon://sync-status-changed", (evt) => {
        setProgressMap((prev) => {
          const next = { ...prev };
          if (evt.phase === "scanning" || evt.phase === "transferring") {
            next[evt.folderId] = evt;
          } else {
            delete next[evt.folderId];
          }
          return next;
        });
      });
    };

    void bindEvents();
    return () => {
      disposed = true;
      for (const u of unlisteners) u();
    };
  }, [refreshAll]);

  const openMainTool = async (toolId?: string) => {
    if (!isTauri()) return;
    await hidePopover();
    await api.showMainWindow(toolId ?? null).catch(() => {});
  };

  const triggerCapture = async (mode: "screenshot" | "color" | "ocr") => {
    if (!isTauri()) return;
    await hidePopover();
    try {
      await api.openCaptureWindow(mode);
    } catch (e) {
      toast(`启动失败: ${String(e)}`, "error");
    }
  };

  const handlePinClipboard = async () => {
    if (!isTauri()) return;
    await hidePopover();
    try {
      const img = await api.getCurrentClipboardImage();
      if (!img) {
        await api.showMainWindow("pin");
        return;
      }
      await api.createPinWindow({ imageDataUrl: img, title: "剪贴板贴图" });
    } catch {
      await api.showMainWindow("pin");
    }
  };

  const handleToggleKeepAwake = async () => {
    if (!isTauri()) return;
    const next = !(status?.keepAwake.active ?? false);
    try {
      const ka = await api.setKeepAwake(next, null, true);
      setStatus((prev) => (prev ? { ...prev, keepAwake: ka } : prev));
      toast(ka.active ? "已开启防休眠" : "已关闭防休眠", "success");
    } catch (e) {
      toast(`切换防休眠失败: ${String(e)}`, "error");
    }
  };

  const handleStopRecording = async () => {
    if (!isTauri()) return;
    try {
      const res = await api.stopScreenRecording();
      toast(`录屏已保存 (${formatBytes(res.bytes)})`, "success");
      void refreshAll();
    } catch (e) {
      toast(`停止录屏失败: ${String(e)}`, "error");
    }
  };

  const handleCopyClip = async (item: ClipboardItem) => {
    try {
      if (isTauri()) {
        await api.copyClipboardItem(item.id, false);
        await hidePopover();
      } else {
        await copyText(item.content);
        toast("已复制", "success");
      }
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  const handleSyncAll = async () => {
    if (!isTauri() || syncingAll) return;
    setSyncingAll(true);
    try {
      const results = await api.runSyncAll();
      if (results.length === 0) {
        toast("暂无可同步目录", "info");
      } else {
        const failed = results.filter((r) => r.status === "error" || r.status === "guard_blocked");
        const conflict = results.filter((r) => r.status === "conflict");
        if (failed.length > 0) toast(failed[0].message, "error");
        else if (conflict.length > 0) toast("同步完成，存在冲突待处理", "info");
        else toast("全部目录已保持一致", "success");
      }
      await refreshAll();
    } catch (e) {
      toast(`同步失败: ${String(e)}`, "error");
    } finally {
      setSyncingAll(false);
    }
  };

  const handleSyncOne = async (folderId: string) => {
    if (!isTauri()) return;
    try {
      const r = await api.runSyncFolder(folderId);
      toast(r.message, r.status === "error" || r.status === "guard_blocked" ? "error" : "success");
      await refreshAll();
    } catch (e) {
      toast(`同步失败: ${String(e)}`, "error");
    }
  };

  const handleTogglePause = async (f: SyncFolder) => {
    if (!isTauri()) return;
    try {
      await api.setSyncFolderPaused(f.id, !f.paused);
      await refreshAll();
    } catch (e) {
      toast(`操作失败: ${String(e)}`, "error");
    }
  };

  const filteredClips = useMemo(() => {
    const q = clipQuery.trim().toLowerCase();
    if (!q) return clips;
    return clips.filter(
      (c) =>
        c.preview.toLowerCase().includes(q) ||
        (c.sourceApp?.toLowerCase().includes(q) ?? false),
    );
  }, [clips, clipQuery]);

  const syncOv: SyncOverviewStatus = status?.sync ?? {
    enabled: false,
    serverListening: false,
    tailscaleRunning: false,
    selfIp: null,
    peerCount: 0,
    onlinePeerCount: 0,
    folderCount: 0,
    activeSyncCount: 0,
    conflictCount: 0,
    errorCount: 0,
    lastSyncAt: null,
    badge: "idle",
  };
  const badge = syncBadgeMeta(syncOv);
  const activeProgressList = Object.values(progressMap);
  const keepAwakeActive = status?.keepAwake.active ?? false;
  const isRecording = status?.recorder.recording ?? false;

  const quickActions = [
    {
      id: "screenshot",
      label: "截图",
      icon: Scissors,
      active: false,
      onClick: () => void triggerCapture("screenshot"),
    },
    {
      id: "ocr",
      label: "OCR",
      icon: ScanText,
      active: false,
      onClick: () => void triggerCapture("ocr"),
    },
    {
      id: "color",
      label: "取色",
      icon: Pipette,
      active: false,
      onClick: () => void triggerCapture("color"),
    },
    {
      id: "pin",
      label: "贴图",
      icon: Pin,
      active: false,
      onClick: () => void handlePinClipboard(),
    },
    {
      id: "clipboard",
      label: "剪贴板",
      icon: ClipboardList,
      active: false,
      onClick: async () => {
        await hidePopover();
        await api.toggleClipboardWindow().catch(() => {});
      },
    },
    {
      id: "palette",
      label: "命令",
      icon: Command,
      active: false,
      onClick: async () => {
        await hidePopover();
        await api.togglePaletteWindow().catch(() => {});
      },
    },
    {
      id: "notes",
      label: "便签",
      icon: StickyNote,
      active: false,
      onClick: () => void openMainTool("sticky-notes"),
    },
    {
      id: "awake",
      label: keepAwakeActive ? "常亮中" : "防休眠",
      icon: Coffee,
      active: keepAwakeActive,
      onClick: () => void handleToggleKeepAwake(),
    },
  ];

  return (
    <div className="flex h-screen w-screen flex-col p-1.5 select-none">
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[18px] border border-[var(--border-color)] bg-[var(--bg-glass)] text-[var(--text-primary)] shadow-[0_24px_60px_-15px_rgba(0,0,0,0.24),0_6px_20px_rgba(0,0,0,0.08)] backdrop-blur-[32px] backdrop-saturate-[160%] dark:shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_24px_60px_-15px_rgba(0,0,0,0.65),0_6px_20px_rgba(0,0,0,0.40)]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/75 px-3.5 py-2.5">
          <div className="flex min-w-0 items-center gap-2">
            <span className="text-[13px] font-semibold tracking-[-0.015em]">Doraemon</span>
            <button
              type="button"
              onClick={() => setTab("sync")}
              className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
              title="查看 Tailscale 文件同步状态"
            >
              <span className={`h-1.5 w-1.5 shrink-0 rounded-full ${badge.dot}`} />
              <span className="truncate">{badge.label}</span>
            </button>
          </div>
          <div className="flex shrink-0 items-center gap-1">
            {isMac && isTauri() && settings.menubar.hiddenBarEnabled && (
              <button
                type="button"
                onClick={() =>
                  void api.toggleMenubarHiddenIcons().catch((e) => {
                    toast(`切换菜单栏收纳失败: ${String(e)}`, "error");
                  })
                }
                title={
                  settings.menubar.hiddenBarCollapsed
                    ? "展开已隐藏的菜单栏图标"
                    : "收起分隔线左侧的菜单栏图标"
                }
                aria-label="展开或收起隐藏的菜单栏图标"
                className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
              >
                {settings.menubar.hiddenBarCollapsed ? (
                  <Eye className="h-3.5 w-3.5" />
                ) : (
                  <EyeOff className="h-3.5 w-3.5" />
                )}
              </button>
            )}
            <button
              type="button"
              onClick={() => void openMainTool("settings")}
              title="偏好设置"
              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
            >
              <Settings className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              onClick={() => void openMainTool()}
              title="打开主窗口"
              className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2.5 text-[11px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--cindy-surface-selected)]"
            >
              <span>主窗</span>
              <ArrowUpRight className="h-3 w-3 opacity-70" />
            </button>
          </div>
        </div>

        {/* Segmented tabs */}
        <div className="shrink-0 px-3 pt-2.5 pb-1.5">
          <div className="grid grid-cols-3 gap-0.5 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--cindy-surface-chip)] p-0.5">
            {(
              [
                { id: "overview", label: "概览" },
                { id: "clipboard", label: "剪贴板" },
                {
                  id: "sync",
                  label:
                    syncOv.conflictCount > 0 ? `同步 (${syncOv.conflictCount})` : "文件同步",
                },
              ] as const
            ).map((item) => (
              <button
                key={item.id}
                type="button"
                onClick={() => setTab(item.id)}
                className={`cursor-pointer rounded-[8px] py-1 text-[11.5px] font-medium transition-all ${
                  tab === item.id
                    ? "bg-[var(--nav-active-bg)] text-[var(--text-primary)] [box-shadow:var(--nav-active-shadow)]"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                {item.label}
              </button>
            ))}
          </div>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto px-3 pb-3">
          {tab === "overview" && (
            <div className="space-y-2.5 pt-1">
              {/* Active recording alert */}
              {isRecording && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11.5px] text-rose-700 dark:text-rose-200">
                  <div className="flex items-center gap-2 font-medium">
                    <span className="h-2 w-2 animate-pulse rounded-full bg-rose-500" />
                    <span>正在录屏 ({status?.recorder.format?.toUpperCase() || "REC"})</span>
                  </div>
                  <button
                    type="button"
                    onClick={() => void handleStopRecording()}
                    className="inline-flex cursor-pointer items-center gap-1 rounded-full bg-rose-600 px-2.5 py-0.5 text-[10.5px] font-medium text-white hover:bg-rose-700"
                  >
                    <Square className="h-2.5 w-2.5 fill-current" />
                    停止
                  </button>
                </div>
              )}

              {/* 4x2 Quick Action Grid */}
              <div className="grid grid-cols-4 gap-1.5">
                {quickActions.map((act) => {
                  const Icon = act.icon;
                  return (
                    <button
                      key={act.id}
                      type="button"
                      onClick={act.onClick}
                      className={`flex cursor-pointer flex-col items-center justify-center gap-1 rounded-xl border py-2.5 text-[11px] font-medium transition ${
                        act.active
                          ? "border-amber-500/45 bg-amber-500/14 text-amber-700 dark:text-amber-300"
                          : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-selected)]/60 hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <Icon className="h-4 w-4" strokeWidth={1.8} />
                      <span className="truncate">{act.label}</span>
                    </button>
                  );
                })}
              </div>

              {/* Pomodoro Mini Strip */}
              <button
                type="button"
                onClick={() => void openMainTool("pomodoro")}
                className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-2 text-left transition hover:border-[var(--cindy-border-strong)]"
              >
                <div className="flex items-center gap-2 text-[12px]">
                  <Timer
                    className={`h-3.5 w-3.5 ${
                      status?.pomodoroTitle ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
                    }`}
                  />
                  <span className="font-medium text-[var(--text-primary)]">
                    {status?.pomodoroTitle ? `番茄钟 · ${status.pomodoroTitle}` : "番茄钟 / 倒计时"}
                  </span>
                </div>
                <span className="text-[11px] text-[var(--text-muted)]">
                  {status?.pomodoroTitle ? "管理 →" : "去开启 →"}
                </span>
              </button>

              {/* Tailscale File Sync Card */}
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-3">
                <div className="flex items-center justify-between gap-2">
                  <button
                    type="button"
                    onClick={() => void openMainTool("file-sync")}
                    className="flex min-w-0 cursor-pointer items-center gap-2 text-left"
                  >
                    <FolderSync className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                    <div className="min-w-0">
                      <div className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                        Tailscale 文件同步
                      </div>
                      <div className="truncate text-[10.5px] text-[var(--text-muted)]">
                        {!syncOv.enabled
                          ? "点击进入配置并开启双机同步"
                          : !syncOv.tailscaleRunning
                            ? "等待 Tailscale 连接…"
                            : `${syncOv.folderCount} 个目录 · ${syncOv.onlinePeerCount}/${syncOv.peerCount} 台在线${
                                syncOv.lastSyncAt
                                  ? ` · ${formatRelativeTime(syncOv.lastSyncAt)}`
                                  : ""
                              }`}
                      </div>
                    </div>
                  </button>
                  {syncOv.enabled && syncOv.folderCount > 0 ? (
                    <button
                      type="button"
                      disabled={syncingAll || syncOv.activeSyncCount > 0}
                      onClick={() => void handleSyncAll()}
                      className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-primary)] transition hover:bg-[var(--cindy-surface-selected)] disabled:opacity-50"
                    >
                      <RefreshCw
                        className={`h-3 w-3 ${
                          syncingAll || syncOv.activeSyncCount > 0 ? "animate-spin" : ""
                        }`}
                      />
                      <span>同步</span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => void openMainTool("file-sync")}
                      className="inline-flex shrink-0 cursor-pointer items-center rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2.5 py-1 text-[10.5px] font-medium text-[var(--text-primary)] hover:bg-[var(--cindy-surface-selected)]"
                    >
                      配置
                    </button>
                  )}
                </div>

                {activeProgressList.length > 0 && (
                  <div className="mt-2 space-y-1 border-t border-[var(--border-subtle)] pt-2">
                    {activeProgressList.slice(0, 1).map((p) => {
                      const pct =
                        p.totalBytes > 0
                          ? Math.min(100, Math.round((p.doneBytes / p.totalBytes) * 100))
                          : p.totalFiles > 0
                            ? Math.min(100, Math.round((p.doneFiles / p.totalFiles) * 100))
                            : 15;
                      return (
                        <div key={p.folderId}>
                          <div className="flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                            <span className="truncate">
                              {p.currentFile || p.message || p.folderName}
                            </span>
                            <span className="shrink-0 font-mono tabular-nums">{pct}%</span>
                          </div>
                          <div className="mt-1 h-1 w-full overflow-hidden rounded-full bg-black/10 dark:bg-white/10">
                            <div
                              className="h-full rounded-full bg-[var(--accent)] transition-all"
                              style={{ width: `${pct}%` }}
                            />
                          </div>
                        </div>
                      );
                    })}
                  </div>
                )}

                {syncOv.conflictCount > 0 && (
                  <button
                    type="button"
                    onClick={() => void openMainTool("file-sync")}
                    className="mt-2 flex w-full cursor-pointer items-center justify-between rounded-lg bg-amber-500/12 px-2.5 py-1.5 text-[11px] font-medium text-amber-800 hover:bg-amber-500/18 dark:text-amber-200"
                  >
                    <span className="flex items-center gap-1.5">
                      <AlertTriangle className="h-3.5 w-3.5 text-amber-500" />
                      {syncOv.conflictCount} 个冲突文件待确认
                    </span>
                    <span>去处理 →</span>
                  </button>
                )}
              </div>

              {/* Recent Clipboard */}
              <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                <div className="flex items-center justify-between border-b border-[var(--border-subtle)] px-3 py-2">
                  <span className="text-[11.5px] font-medium text-[var(--text-primary)]">
                    最近剪贴板
                  </span>
                  <button
                    type="button"
                    onClick={() => setTab("clipboard")}
                    className="cursor-pointer text-[10.5px] text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                  >
                    全部 →
                  </button>
                </div>
                {clips.length === 0 ? (
                  <div className="px-3 py-4 text-center text-[11.5px] text-[var(--text-muted)]">
                    暂无剪贴板记录
                  </div>
                ) : (
                  <div className="divide-y divide-[var(--border-subtle)]">
                    {clips.slice(0, 4).map((item) => (
                      <button
                        key={item.id}
                        type="button"
                        onClick={() => void handleCopyClip(item)}
                        className="flex w-full cursor-pointer items-center gap-2 px-3 py-2 text-left transition hover:bg-[var(--cindy-surface-hover)]"
                      >
                        {item.kind === "image" && thumbs[item.id] ? (
                          <img
                            src={thumbs[item.id]}
                            alt=""
                            className="h-7 w-7 shrink-0 rounded-md border border-[var(--border-subtle)] object-cover"
                          />
                        ) : null}
                        <span className="min-w-0 flex-1 truncate text-[11.5px] text-[var(--text-primary)]">
                          {item.kind === "image"
                            ? `[图片] ${item.imageWidth ?? "?"}×${item.imageHeight ?? "?"}`
                            : item.preview.replace(/\s+/g, " ")}
                        </span>
                        <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                          {formatRelativeTime(item.updatedAt)}
                        </span>
                      </button>
                    ))}
                  </div>
                )}
              </div>
            </div>
          )}

          {tab === "clipboard" && (
            <div className="space-y-2 pt-1">
              <div className="relative">
                <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                <input
                  type="text"
                  value={clipQuery}
                  onChange={(e) => setClipQuery(e.target.value)}
                  placeholder="筛选最近剪贴板…"
                  className="w-full rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] py-1.5 pr-3 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                />
              </div>
              <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
                {filteredClips.length === 0 ? (
                  <div className="px-3 py-8 text-center text-[11.5px] text-[var(--text-muted)]">
                    没有匹配的记录
                  </div>
                ) : (
                  filteredClips.map((item) => (
                    <button
                      key={item.id}
                      type="button"
                      onClick={() => void handleCopyClip(item)}
                      className="flex w-full cursor-pointer items-center gap-2.5 px-3 py-2 text-left transition hover:bg-[var(--cindy-surface-hover)]"
                    >
                      {item.kind === "image" && thumbs[item.id] ? (
                        <img
                          src={thumbs[item.id]}
                          alt=""
                          className="h-8 w-8 shrink-0 rounded-md border border-[var(--border-subtle)] object-cover"
                        />
                      ) : null}
                      <div className="min-w-0 flex-1">
                        <div className="truncate text-[11.5px] text-[var(--text-primary)]">
                          {item.kind === "image"
                            ? `[图片] ${item.imageWidth ?? "?"}×${item.imageHeight ?? "?"}`
                            : item.preview.replace(/\s+/g, " ")}
                        </div>
                        <div className="mt-0.5 flex items-center gap-1.5 text-[10px] text-[var(--text-muted)]">
                          {item.pinned && <span className="text-amber-500">已置顶</span>}
                          {item.sourceApp && <span>{item.sourceApp}</span>}
                          <span>{formatRelativeTime(item.updatedAt)}</span>
                        </div>
                      </div>
                    </button>
                  ))
                )}
              </div>
              <button
                type="button"
                onClick={() => void openMainTool("clipboard")}
                className="w-full cursor-pointer rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
              >
                在主窗口查看完整历史 →
              </button>
            </div>
          )}

          {tab === "sync" && (
            <div className="space-y-2.5 pt-1">
              <div className="flex items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-2">
                <div className="min-w-0 text-[11.5px]">
                  <div className="flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    {syncOv.tailscaleRunning ? (
                      <CheckCircle2 className="h-3.5 w-3.5 text-emerald-500" />
                    ) : (
                      <WifiOff className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                    )}
                    <span className="truncate">
                      {syncOv.selfIp ? `本机 ${syncOv.selfIp}` : "Tailscale 未连接"}
                    </span>
                  </div>
                  <div className="mt-0.5 text-[10.5px] text-[var(--text-muted)]">
                    服务：{syncOv.serverListening ? "监听中" : syncOv.enabled ? "等待网卡" : "未开启"} · 配对{" "}
                    {syncOv.peerCount} 台
                  </div>
                </div>
                <button
                  type="button"
                  disabled={!syncOv.enabled || folders.length === 0 || syncingAll}
                  onClick={() => void handleSyncAll()}
                  className="inline-flex shrink-0 cursor-pointer items-center gap-1 rounded-full bg-[var(--cta-bg)] px-2.5 py-1 text-[11px] font-medium text-[var(--cta-fg)] transition hover:bg-[var(--cta-bg-hover)] disabled:opacity-40"
                >
                  <RefreshCw className={`h-3 w-3 ${syncingAll ? "animate-spin" : ""}`} />
                  全部同步
                </button>
              </div>

              {folders.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-8 text-center">
                  <FolderSync className="mx-auto h-6 w-6 text-[var(--text-muted)]" />
                  <p className="mt-2 text-[12px] text-[var(--text-secondary)]">
                    还没有绑定同步文件夹
                  </p>
                  <button
                    type="button"
                    onClick={() => void openMainTool("file-sync")}
                    className="mt-3 cursor-pointer rounded-full bg-[var(--cta-bg)] px-3.5 py-1.5 text-[11.5px] font-medium text-[var(--cta-fg)] hover:bg-[var(--cta-bg-hover)]"
                  >
                    前往配置 Tailscale 同步
                  </button>
                </div>
              ) : (
                <div className="space-y-1.5">
                  {folders.map((f) => {
                    const prog = progressMap[f.id];
                    const busy = Boolean(prog) || f.lastStatus === "syncing";
                    const tone =
                      f.lastStatus === "ok"
                        ? "green"
                        : f.lastStatus === "conflict"
                          ? "amber"
                          : f.lastStatus === "error" || f.lastStatus === "guard_blocked"
                            ? "red"
                            : busy
                              ? "blue"
                              : "neutral";
                    const stText = busy
                      ? "同步中"
                      : f.paused
                        ? "已暂停"
                        : f.lastStatus === "ok"
                          ? "已一致"
                          : f.lastStatus === "conflict"
                            ? `${f.conflictCount} 冲突`
                            : f.lastStatus === "guard_blocked"
                              ? "待确认删除"
                              : f.lastStatus === "error"
                                ? "异常"
                                : "待同步";
                    return (
                      <div
                        key={f.id}
                        className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-2"
                      >
                        <div className="flex items-center justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                                {f.name}
                              </span>
                              <Badge tone={tone} className="px-1.5 py-0 text-[9.5px]">
                                {stText}
                              </Badge>
                            </div>
                            <div className="mt-0.5 truncate text-[10px] text-[var(--text-muted)]">
                              {MODE_LABEL[f.mode] ?? "双向"} ↔ {f.peerName} · {f.fileCount} 文件
                              {f.lastSyncAt ? ` · ${formatRelativeTime(f.lastSyncAt)}` : ""}
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => void handleTogglePause(f)}
                              title={f.paused ? "恢复同步" : "暂停同步"}
                              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-[var(--border-color)] text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover)]"
                            >
                              {f.paused ? (
                                <Play className="h-3 w-3" />
                              ) : (
                                <Pause className="h-3 w-3" />
                              )}
                            </button>
                            <button
                              type="button"
                              disabled={busy || f.paused}
                              onClick={() => void handleSyncOne(f.id)}
                              title="立即同步"
                              className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full border border-[var(--border-color)] text-[var(--text-primary)] hover:bg-[var(--cindy-surface-hover)] disabled:opacity-40"
                            >
                              <RefreshCw className={`h-3 w-3 ${busy ? "animate-spin" : ""}`} />
                            </button>
                          </div>
                        </div>
                        {prog && (
                          <div className="mt-1.5 text-[10px] text-[var(--text-muted)]">
                            <div className="truncate">{prog.currentFile || prog.message}</div>
                          </div>
                        )}
                      </div>
                    );
                  })}
                  <button
                    type="button"
                    onClick={() => void openMainTool("file-sync")}
                    className="w-full cursor-pointer rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] py-1.5 text-[11.5px] font-medium text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
                  >
                    管理目录 / 冲突 / 回收站 →
                  </button>
                </div>
              )}
            </div>
          )}
        </div>
      </div>
      <ToastHost />
    </div>
  );
}
