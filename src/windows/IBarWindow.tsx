import React, { useCallback, useEffect, useRef, useState } from "react";
import { ArrowLeftRight, Pin, Settings } from "lucide-react";
import { api, isTauri } from "@/lib/tauri";
import type { IBarStatusItem, IBarWindowPayload } from "@/types/tools";

const PREVIEW_PAYLOAD: IBarWindowPayload = {
  seq: 1,
  shape: "pill",
  compact: false,
  autoCollapseSecs: 5,
  pinned: false,
  screenRecording: true,
  accessibility: true,
  alwaysHiddenCount: 1,
  items: [
    {
      windowId: 1,
      pid: 101,
      ownerName: "Docker",
      title: "",
      bundleId: "com.docker.docker",
      zone: "hidden",
      x: 0,
      y: 0,
      width: 26,
      height: 24,
      iconDataUrl: "",
      isNativeIcon: false,
    },
    {
      windowId: 2,
      pid: 102,
      ownerName: "Slack",
      title: "",
      bundleId: "com.tinyspeck.slackmacgap",
      zone: "hidden",
      x: 28,
      y: 0,
      width: 26,
      height: 24,
      iconDataUrl: "",
      isNativeIcon: false,
    },
  ],
};

function initialsFor(name: string): string {
  const clean = name.trim();
  if (!clean) return "•";
  return Array.from(clean)[0]?.toUpperCase() ?? "•";
}

export default function IBarWindow() {
  const native = isTauri();

  const [payload, setPayload] = useState<IBarWindowPayload | null>(() =>
    native ? null : PREVIEW_PAYLOAD,
  );
  const [animKey, setAnimKey] = useState(0);
  const [pinned, setPinned] = useState(false);
  const [hovered, setHovered] = useState(false);
  const [progress, setProgress] = useState(1);
  const [notice, setNotice] = useState<{ text: string; needsAccessibility?: boolean } | null>(null);

  const lastSeqRef = useRef(0);
  const deadlineRef = useRef<number | null>(null);
  const hoveredRef = useRef(false);
  const pinnedRef = useRef(false);
  const secsRef = useRef(0);
  const noticeTimerRef = useRef<number | null>(null);
  hoveredRef.current = hovered;
  pinnedRef.current = pinned;

  const clearNoticeTimer = useCallback(() => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
      noticeTimerRef.current = null;
    }
  }, []);

  const applyPayload = useCallback((next: IBarWindowPayload) => {
    if (next.seq <= lastSeqRef.current) return;
    lastSeqRef.current = next.seq;
    clearNoticeTimer();
    hoveredRef.current = false;
    setHovered(false);
    setPayload(next);
    setPinned(next.pinned);
    pinnedRef.current = next.pinned;
    secsRef.current = next.autoCollapseSecs;
    setAnimKey((k) => k + 1);
    setNotice(null);
    if (next.autoCollapseSecs > 0 && !next.pinned) {
      deadlineRef.current = Date.now() + next.autoCollapseSecs * 1000;
      setProgress(1);
    } else {
      deadlineRef.current = null;
      setProgress(1);
    }
  }, [clearNoticeTimer]);

  useEffect(() => {
    if (!native) return;
    let disposed = false;
    let unlisten: (() => void) | null = null;

    void (async () => {
      try {
        const { listen } = await import("@tauri-apps/api/event");
        if (disposed) return;
        const stop = await listen<IBarWindowPayload>("doraemon://ibar-opened", (ev) => {
          if (!disposed && ev.payload) applyPayload(ev.payload);
        });
        if (disposed) {
          stop();
          return;
        }
        unlisten = stop;
      } catch (err) {
        console.error("[ibar] failed to listen doraemon://ibar-opened:", err);
      }
      if (disposed) return;
      const initial = await api.getIbarState().catch(() => null);
      if (!disposed && initial) applyPayload(initial);
    })();

    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [applyPayload, native]);

  // Smooth auto-collapse countdown (pauses while hovered or pinned).
  useEffect(() => {
    const secs = payload?.autoCollapseSecs ?? 0;
    if (!native || secs <= 0 || pinned) {
      deadlineRef.current = null;
      setProgress(1);
      return;
    }
    if (hovered) {
      deadlineRef.current = null;
      setProgress(1);
      return;
    }
    const totalMs = secs * 1000;
    deadlineRef.current = Date.now() + totalMs;
    setProgress(1);

    const timer = window.setInterval(() => {
      if (hoveredRef.current || pinnedRef.current || deadlineRef.current === null) return;
      const remain = deadlineRef.current - Date.now();
      if (remain <= 0) {
        window.clearInterval(timer);
        setProgress(0);
        void api.hideIbarWindow().catch(() => {});
        return;
      }
      setProgress(Math.max(0, Math.min(1, remain / totalMs)));
    }, 80);

    return () => window.clearInterval(timer);
  }, [animKey, hovered, native, payload?.autoCollapseSecs, pinned]);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && native) {
        e.preventDefault();
        hoveredRef.current = false;
        setHovered(false);
        void api.hideIbarWindow().catch(() => {});
      }
    };
    const onBlur = () => {
      hoveredRef.current = false;
      setHovered(false);
    };
    window.addEventListener("keydown", onKeyDown, true);
    window.addEventListener("blur", onBlur);
    return () => {
      window.removeEventListener("keydown", onKeyDown, true);
      window.removeEventListener("blur", onBlur);
      clearNoticeTimer();
    };
  }, [clearNoticeTimer, native]);

  const handleTogglePin = async () => {
    const next = !pinned;
    setPinned(next);
    pinnedRef.current = next;
    if (native) {
      await api.setIbarPinned(next).catch(() => {});
    }
  };

  const handleItemClick = async (item: IBarStatusItem, rightClick: boolean) => {
    if (!native) return;
    try {
      const ok = await api.clickIbarItem(item.windowId, rightClick);
      if (!ok) {
        setNotice({ text: "需「辅助功能」权限才能转发点击", needsAccessibility: true });
        clearNoticeTimer();
        noticeTimerRef.current = window.setTimeout(() => {
          noticeTimerRef.current = null;
          setNotice(null);
        }, 3500);
      }
    } catch {
      setNotice({ text: "触发失败，可点右侧展开顶栏直接点击" });
      clearNoticeTimer();
      noticeTimerRef.current = window.setTimeout(() => {
        noticeTimerRef.current = null;
        setNotice(null);
      }, 1800);
    }
  };

  const handleExpandReorder = async () => {
    if (!native) return;
    await api.expandIbarForReorder(20).catch(() => {});
  };

  const handleOpenSettings = async () => {
    if (!native) return;
    await api.openMenubarSettings().catch(() => {});
  };

  const data = payload;
  const isPill = (data?.shape ?? "pill") !== "card";
  const compact = Boolean(data?.compact);
  const showCountdown = Boolean(data && data.autoCollapseSecs > 0 && !pinned);

  return (
    <div className="clip-dock-shell flex h-dvh w-full items-start justify-center overflow-hidden bg-transparent p-2 select-none">
      <div
        key={`ibar-${animKey}`}
        onMouseEnter={() => setHovered(true)}
        onMouseLeave={() => setHovered(false)}
        className={`clip-dock-animate relative flex h-[40px] w-full flex-col overflow-hidden border border-[var(--border-color)] bg-[var(--bg-glass)] text-[var(--text-primary)] [box-shadow:var(--panel-shadow)] backdrop-blur-[32px] backdrop-saturate-[180%] ${
          isPill ? "rounded-full" : "rounded-xl"
        }`}
      >
        <div className="flex min-h-0 flex-1 items-center gap-1 px-2">
          {/* Hidden menu bar items */}
          <div
            className={`no-scrollbar flex min-w-0 flex-1 items-center overflow-x-auto ${
              compact ? "gap-0.5" : "gap-1"
            }`}
          >
            {notice ? (
              <span className="flex min-w-0 items-center gap-2 px-1.5 text-[11px] font-medium text-amber-600 dark:text-amber-300">
                <span className="truncate">{notice.text}</span>
                {notice.needsAccessibility && (
                  <button
                    type="button"
                    onClick={() => void api.openPermissionsPage("accessibility").catch(() => {})}
                    className="shrink-0 cursor-pointer underline hover:opacity-80"
                  >
                    去权限设置
                  </button>
                )}
              </span>
            ) : !data || data.items.length === 0 ? (
              <span className="truncate px-1.5 text-[11px] text-[var(--text-muted)]">
                暂无折叠图标 · 点右侧展开后按 ⌘ 拖到「|」左侧
              </span>
            ) : (
              data.items.map((item) => {
                const cleanTitle = item.title.trim();
                const label =
                  cleanTitle &&
                  cleanTitle !== item.ownerName &&
                  !/^item-\d+$/i.test(cleanTitle)
                    ? `${item.ownerName} — ${cleanTitle}`
                    : item.ownerName;
                return (
                  <button
                    key={item.windowId}
                    type="button"
                    onClick={() => void handleItemClick(item, false)}
                    onContextMenu={(e) => {
                      e.preventDefault();
                      void handleItemClick(item, true);
                    }}
                    title={`${label}${data.accessibility ? "（左/右键转发点击）" : "（需辅助功能权限转发点击）"}`}
                    className={`inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors hover:bg-[var(--bg-hover)] active:bg-[var(--bg-chip)] ${
                      compact ? "min-w-[28px] px-1" : "min-w-[32px] px-1.5"
                    }`}
                  >
                    {item.iconDataUrl ? (
                      <img
                        src={item.iconDataUrl}
                        alt={item.ownerName}
                        draggable={false}
                        className={
                          item.isNativeIcon
                            ? "h-[20px] max-w-[44px] object-contain [filter:drop-shadow(0_0.5px_1.25px_rgba(0,0,0,0.45))] dark:[filter:none]"
                            : "h-[18px] w-[18px] rounded-[4px] object-contain"
                        }
                      />
                    ) : (
                      <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--bg-chip)] text-[10px] font-semibold text-[var(--text-secondary)]">
                        {initialsFor(item.ownerName)}
                      </span>
                    )}
                  </button>
                );
              })
            )}
          </div>

          <span className="mx-0.5 h-3.5 w-px shrink-0 bg-[var(--border-color)]" />

          {/* Compact utility controls */}
          <button
            type="button"
            onClick={() => void handleTogglePin()}
            title={pinned ? "已固定（取消后恢复自动收起）" : "固定副栏不自动收起"}
            aria-label="固定副栏"
            aria-pressed={pinned}
            className={`inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg transition-colors ${
              pinned
                ? "bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
            }`}
          >
            <Pin className={`h-3.5 w-3.5 ${pinned ? "fill-current" : ""}`} />
          </button>

          <button
            type="button"
            onClick={() => void handleExpandReorder()}
            title="临时原位展开顶栏 20 秒（可按住 ⌘ 拖拽调整图标分组）"
            aria-label="临时原位展开排序"
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <ArrowLeftRight className="h-3.5 w-3.5" />
          </button>

          <button
            type="button"
            onClick={() => void handleOpenSettings()}
            title="菜单栏收纳设置与图标看板"
            aria-label="iBar 设置"
            className="inline-flex h-7 w-7 shrink-0 cursor-pointer items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
          >
            <Settings className="h-3.5 w-3.5" />
          </button>
        </div>

        {/* Auto-collapse hairline indicator */}
        {showCountdown && (
          <div className="h-[2px] w-full shrink-0 bg-[var(--border-subtle)]">
            <div
              className="h-full bg-[var(--accent)] transition-[width] duration-75 ease-linear"
              style={{ width: `${(progress * 100).toFixed(1)}%` }}
            />
          </div>
        )}
      </div>
    </div>
  );
}
