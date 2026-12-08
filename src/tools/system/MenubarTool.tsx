import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  ArrowRight,
  Loader2,
  PanelTop,
  RefreshCw,
  Settings,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  NativeOnlyNotice,
  SearchInput,
  SectionCard,
  SegmentedControl,
  Toggle,
  ToolShell,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import { IBarSettingsSection } from "@/tools/settings/IBarSettingsSection";
import type { IBarScanSnapshot, IBarStatusItem } from "@/types/tools";

type ZoneFilter = "all" | "visible" | "hidden";

// Keep row order fixed across show/hide toggles, refreshes, and tab switches within the session.
const MAX_SAVED_ROW_ORDER = 256;
const savedRowOrder: number[] = [];

function applyStableRowOrder(
  snapshot: IBarScanSnapshot,
  prevItems?: IBarStatusItem[],
  movedItem?: { windowId: number; pid: number },
): IBarScanSnapshot {
  const present = new Set(snapshot.items.map((i) => i.windowId));
  let replacedNewId: number | null = null;
  if (movedItem && !present.has(movedItem.windowId)) {
    const oldIdx = savedRowOrder.indexOf(movedItem.windowId);
    if (oldIdx !== -1) {
      const known = new Set(savedRowOrder);
      const candidates = snapshot.items.filter(
        (i) => i.pid === movedItem.pid && !known.has(i.windowId),
      );
      if (candidates.length === 1) {
        replacedNewId = candidates[0].windowId;
        savedRowOrder[oldIdx] = replacedNewId;
      }
    }
  }
  const prevById = new Map<number, IBarStatusItem>();
  for (const prev of prevItems ?? []) {
    if (prev.iconDataUrl) prevById.set(prev.windowId, prev);
  }
  const rank = new Map<number, number>();
  savedRowOrder.forEach((id, idx) => rank.set(id, idx));
  const merged = snapshot.items.map((item) => {
    if (!rank.has(item.windowId)) {
      rank.set(item.windowId, savedRowOrder.length);
      savedRowOrder.push(item.windowId);
    }
    if (item.iconDataUrl) return item;
    const cached =
      prevById.get(item.windowId) ??
      (movedItem && item.windowId === replacedNewId ? prevById.get(movedItem.windowId) : undefined);
    return cached
      ? { ...item, iconDataUrl: cached.iconDataUrl, isNativeIcon: cached.isNativeIcon }
      : item;
  });
  if (savedRowOrder.length > MAX_SAVED_ROW_ORDER) {
    let writeIdx = 0;
    for (let i = 0; i < savedRowOrder.length; i += 1) {
      if (present.has(savedRowOrder[i])) {
        savedRowOrder[writeIdx] = savedRowOrder[i];
        writeIdx += 1;
      }
    }
    savedRowOrder.length = writeIdx;
    if (savedRowOrder.length > MAX_SAVED_ROW_ORDER) {
      savedRowOrder.splice(0, savedRowOrder.length - MAX_SAVED_ROW_ORDER);
    }
  }
  const items = merged.sort(
    (a, b) => (rank.get(a.windowId) ?? 0) - (rank.get(b.windowId) ?? 0),
  );
  return { ...snapshot, items };
}

function isSelfAppItem(item: IBarStatusItem): boolean {
  return (
    item.bundleId === "com.doraemon.toolbox" ||
    item.ownerName.trim().toLowerCase() === "doraemon"
  );
}

export default function MenubarTool() {
  const native = isTauri();
  const mb = useAppStore((s) => s.settings.menubar);
  const platformInfo = useAppStore((s) => s.platformInfo);
  const openPermissions = useAppStore((s) => s.openPermissions);
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const toast = useAppStore((s) => s.toast);

  const isMac =
    platformInfo?.os === "macos" ||
    (typeof navigator !== "undefined" && navigator.platform.includes("Mac"));
  const isSubbar = mb.hiddenBarMode !== "inline";

  const [scan, setScan] = useState<IBarScanSnapshot | null>(null);
  const [scanning, setScanning] = useState(false);
  const [movingId, setMovingId] = useState<number | null>(null);
  const [query, setQuery] = useState("");
  const [zoneFilter, setZoneFilter] = useState<ZoneFilter>("all");

  const handleScan = useCallback(
    async (temporaryExpand: boolean, notify = false) => {
      if (!native || !isMac) return;
      setScanning(true);
      try {
        const res = await api.scanIbarItems(true, temporaryExpand);
        setScan((prev) => applyStableRowOrder(res, prev?.items));
        if (notify) {
          toast(`已刷新，共读取到 ${res.items.length} 个菜单栏图标`, "info");
        }
      } catch (e) {
        toast(`读取菜单栏图标失败: ${String(e)}`, "error");
      } finally {
        setScanning(false);
      }
    },
    [native, isMac, toast],
  );

  // Always scan all top menu bar icons on mount / mode change, even when iBar organizer is off.
  useEffect(() => {
    if (native && isMac) {
      void handleScan(false);
    }
  }, [native, isMac, mb.hiddenBarEnabled, mb.hiddenBarAlwaysHiddenEnabled, handleScan]);

  useEffect(() => {
    if (!mb.hiddenBarEnabled && zoneFilter !== "all") {
      setZoneFilter("all");
    }
  }, [mb.hiddenBarEnabled, zoneFilter]);

  const handleExpandReorder = async () => {
    if (!native) return;
    try {
      await api.expandIbarForReorder(20);
      toast("已临时展开顶部菜单栏 20 秒，请按住 ⌘ 拖动图标调整顺序", "info");
    } catch (e) {
      toast(`展开失败: ${String(e)}`, "error");
    }
  };

  const handleTriggerItem = async (item: IBarStatusItem, rightClick: boolean) => {
    if (!native) return;
    try {
      const ok = await api.clickIbarItem(item.windowId, rightClick);
      if (!ok) {
        toast("转发点击需要 macOS「辅助功能」权限，请先在系统权限中开启", "info");
      }
    } catch (e) {
      toast(`触发「${item.ownerName}」图标失败: ${String(e)}`, "error");
    }
  };

  const handleToggleVisible = async (item: IBarStatusItem, nextVisible: boolean) => {
    if (!native || movingId !== null) return;
    setMovingId(item.windowId);
    try {
      const next = await api.setIbarItemVisible(item.windowId, nextVisible, item.pid);
      setScan((prev) =>
        applyStableRowOrder(next, prev?.items, { windowId: item.windowId, pid: item.pid }),
      );
      toast(
        nextVisible
          ? `「${item.ownerName}」已移至常显区`
          : `「${item.ownerName}」已移入折叠区`,
        "info",
      );
    } catch (e) {
      toast(String(e), "error");
      void handleScan(mb.hiddenBarEnabled, false);
    } finally {
      setMovingId(null);
    }
  };

  const allItems = scan?.items ?? [];
  const visibleCount = useMemo(
    () => allItems.filter((i) => i.zone === "visible").length,
    [allItems],
  );
  const collapsedCount = allItems.length - visibleCount;

  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return allItems.filter((i) => {
      if (mb.hiddenBarEnabled) {
        if (zoneFilter === "visible" && i.zone !== "visible") return false;
        if (zoneFilter === "hidden" && i.zone === "visible") return false;
      }
      if (!q) return true;
      return (
        i.ownerName.toLowerCase().includes(q) ||
        i.title.toLowerCase().includes(q) ||
        i.bundleId.toLowerCase().includes(q)
      );
    });
  }, [allItems, mb.hiddenBarEnabled, query, zoneFilter]);

  const screenGranted = scan
    ? scan.screenRecording
    : platformInfo?.permissions.screenRecording !== "denied";
  const axGranted = scan
    ? scan.accessibility
    : platformInfo?.permissions.accessibility !== "denied";

  const openAppMenubarPrefs = () => sendHandoff({ target: "settings", text: "menubar" });

  return (
    <ToolShell
      title="菜单栏管理"
      description="直接通过开关控制顶部菜单栏图标的常显与折叠，支持悬浮副栏与点击转发"
      maxWidth="lg"
      actions={
        <>
          <Button size="sm" variant="ghost" onClick={openAppMenubarPrefs}>
            <Settings className="h-3.5 w-3.5" />
            本应用图标设置
          </Button>
          {native && isMac && mb.hiddenBarEnabled && (
            <>
              <Button size="sm" variant="ghost" onClick={() => void handleExpandReorder()}>
                <ArrowLeftRight className="h-3.5 w-3.5" />
                展开排序 (20s)
              </Button>
              <Button
                size="sm"
                variant="secondary"
                onClick={() =>
                  void api.toggleMenubarHiddenIcons().catch((e) => {
                    toast(`切换失败: ${String(e)}`, "error");
                  })
                }
              >
                {isSubbar ? "展开 / 收起副栏" : mb.hiddenBarCollapsed ? "立即展开" : "立即收起"}
              </Button>
            </>
          )}
          {native && isMac && (
            <Button
              size="sm"
              variant="primary"
              disabled={scanning || movingId !== null}
              onClick={() => void handleScan(mb.hiddenBarEnabled, true)}
            >
              {scanning ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <RefreshCw className="h-3.5 w-3.5" />
              )}
              刷新图标
            </Button>
          )}
        </>
      }
    >
      <div className="flex flex-col gap-4">
        {!native && (
          <div className="[&>div]:mb-0">
            <NativeOnlyNotice message="读取系统顶部菜单栏的所有应用图标与 iBar 分区收纳仅支持 macOS 桌面端（请通过 pnpm tauri dev 运行）。" />
          </div>
        )}

        {native && !isMac ? (
          <EmptyState
            icon={<PanelTop className="h-5 w-5" />}
            title="全系统菜单栏图标管理仅支持 macOS"
            description="Windows / Linux 下可在「偏好设置 → 系统托盘」中管理 Doraemon 本应用的托盘图标显示与点击行为。"
            action={
              <Button size="sm" variant="secondary" onClick={openAppMenubarPrefs}>
                前往本应用托盘设置
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            }
          />
        ) : (
          <>
            {native && isMac && (!screenGranted || !axGranted) && (
              <AlertBanner
                tone="warning"
                action={
                  <div className="flex shrink-0 items-center gap-1.5">
                    {!screenGranted && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => openPermissions("screen_recording")}
                      >
                        前往录屏权限
                        <ArrowRight className="h-3 w-3" />
                      </Button>
                    )}
                    {!axGranted && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => openPermissions("accessibility")}
                      >
                        前往辅助功能
                        <ArrowRight className="h-3 w-3" />
                      </Button>
                    )}
                  </div>
                }
              >
                {!screenGranted && "未授「屏幕录制」权限，原生菜单栏图标将以 App 图标兜底；"}
                {!axGranted && "未授「辅助功能」权限，macOS 26/27 无法扫描菜单栏图标，也无法切换展示开关或转发左/右键点击。"}
              </AlertBanner>
            )}

            {/* Top compact single-row toolbar: status summary + zone SegmentedControl + SearchInput */}
            <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-4 py-2.5 [box-shadow:var(--card-shadow)]">
              <div className="flex flex-wrap items-center gap-2.5">
                <div className="flex items-center gap-1.5 text-[12px]">
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[var(--text-secondary)]">
                    <span>全部</span>
                    <strong className="font-mono font-semibold text-[var(--text-primary)] tabular-nums">
                      {allItems.length}
                    </strong>
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[var(--text-secondary)]">
                    <span>常显</span>
                    <strong className="font-mono font-semibold text-emerald-600 tabular-nums dark:text-emerald-400">
                      {mb.hiddenBarEnabled ? visibleCount : allItems.length}
                    </strong>
                  </span>
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[var(--text-secondary)]">
                    <span>折叠</span>
                    <strong className="font-mono font-semibold text-[var(--accent-text)] tabular-nums">
                      {mb.hiddenBarEnabled ? collapsedCount : 0}
                    </strong>
                  </span>
                </div>

                {mb.hiddenBarEnabled ? (
                  <SegmentedControl<ZoneFilter>
                    size="sm"
                    ariaLabel="按菜单栏区域筛选"
                    value={zoneFilter}
                    onChange={setZoneFilter}
                    options={[
                      { value: "all", label: "全部" },
                      { value: "visible", label: "常显" },
                      { value: "hidden", label: "折叠" },
                    ]}
                  />
                ) : (
                  <Badge tone="neutral">未开启收纳</Badge>
                )}
              </div>

              <SearchInput
                value={query}
                onChange={setQuery}
                placeholder="搜索应用名或图标名称…"
                size="sm"
                className="w-full sm:w-64"
              />
            </div>

            {/* Middle full-width menubar icons list */}
            <SectionCard
              title={`菜单栏图标列表 (${filteredItems.length}/${allItems.length})`}
              description={
                mb.hiddenBarEnabled
                  ? "开启 = 留在顶栏常显，关闭 = 自动移入折叠区（系统固定图标如时钟不支持移动）；点击左侧可触发原菜单。"
                  : "开启下方「iBar 图标收纳」后即可通过右侧开关控制常显 / 折叠；点击左侧可转发触发原菜单。"
              }
            >
              {!native ? (
                <EmptyState
                  compact
                  icon={<PanelTop className="h-5 w-5" />}
                  title="桌面端实时管理菜单栏图标"
                  description="桌面端将在此实时读取 macOS 顶部菜单栏的所有应用图标，并通过开关切换常显或折叠。"
                />
              ) : scanning && !scan ? (
                <div className="flex items-center justify-center gap-2 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-10 text-[12px] text-[var(--text-muted)]">
                  <Loader2 className="h-4 w-4 animate-spin" />
                  正在读取当前菜单栏图标…
                </div>
              ) : filteredItems.length === 0 ? (
                <EmptyState
                  compact
                  title={
                    query
                      ? `未找到匹配「${query}」的菜单栏图标`
                      : zoneFilter === "hidden"
                        ? "折叠区暂无图标"
                        : zoneFilter === "visible"
                          ? "常显区暂无图标"
                          : "暂未读取到菜单栏图标"
                  }
                  description={
                    query
                      ? "尝试更换搜索关键字"
                      : zoneFilter === "hidden"
                        ? "关闭任意图标右侧开关即可收纳"
                        : zoneFilter === "visible"
                          ? "开启图标开关可将图标移回常显区"
                          : "请点击右上角「刷新图标」重试"
                  }
                />
              ) : (
                <div className="divide-y divide-[var(--border-subtle)] overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/65">
                  {filteredItems.map((item) => {
                    const isSelf = isSelfAppItem(item);
                    const isVisible = mb.hiddenBarEnabled ? item.zone === "visible" : true;
                    const isMoving = movingId === item.windowId;
                    const rawTitle = item.title.trim();
                    const subTitle =
                      rawTitle && rawTitle !== item.ownerName && !/^item-\d+$/i.test(rawTitle)
                        ? rawTitle
                        : "";
                    const toggleDisabled =
                      !mb.hiddenBarEnabled || !axGranted || movingId !== null;
                    const toggleTitle = !mb.hiddenBarEnabled
                      ? "请先开启下方 iBar 图标收纳"
                      : !axGranted
                        ? "需要「辅助功能」权限"
                        : isVisible
                          ? "关闭后移入折叠区"
                          : "开启后移回顶栏常显";

                    return (
                      <div
                        key={item.windowId}
                        className="flex items-center justify-between gap-3 px-4 py-2.5 transition-colors hover:bg-[var(--bg-hover)]"
                      >
                        <button
                          type="button"
                          onClick={() => void handleTriggerItem(item, false)}
                          onContextMenu={(e) => {
                            e.preventDefault();
                            void handleTriggerItem(item, true);
                          }}
                          title={
                            axGranted
                              ? "左键/右键点击可转发触发原菜单栏图标"
                              : "需「辅助功能」权限才可转发点击"
                          }
                          className="flex min-w-0 flex-1 cursor-pointer items-center gap-3 text-left"
                        >
                          {item.iconDataUrl ? (
                            item.isNativeIcon ? (
                              <span className="inline-flex h-7 w-10 shrink-0 items-center justify-center rounded-lg px-1">
                                <img
                                  src={item.iconDataUrl}
                                  alt=""
                                  draggable={false}
                                  className="h-[18px] max-w-[36px] object-contain [filter:drop-shadow(0_0.5px_1.25px_rgba(0,0,0,0.45))] dark:[filter:none]"
                                />
                              </span>
                            ) : (
                              <span className="inline-flex h-7 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-surface)]">
                                <img
                                  src={item.iconDataUrl}
                                  alt=""
                                  draggable={false}
                                  className="h-5 w-5 rounded-[5px] object-contain"
                                />
                              </span>
                            )
                          ) : (
                            <span className="inline-flex h-7 w-10 shrink-0 items-center justify-center rounded-lg bg-[var(--bg-chip)] text-[11px] font-semibold text-[var(--text-muted)]">
                              {Array.from(item.ownerName.trim())[0]?.toUpperCase() ?? "•"}
                            </span>
                          )}
                          <div className="min-w-0 flex-1">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                                {item.ownerName}
                              </span>
                              {subTitle && (
                                <span className="truncate text-[11.5px] text-[var(--text-muted)]">
                                  · {subTitle}
                                </span>
                              )}
                              {isSelf && (
                                <Badge tone="blue" className="shrink-0 px-1.5 py-0 text-[9.5px]">
                                  本应用
                                </Badge>
                              )}
                            </div>
                          </div>
                        </button>

                        <div className="flex shrink-0 items-center gap-2.5" title={toggleTitle}>
                          {isMoving ? (
                            <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--text-muted)]" />
                          ) : (
                            mb.hiddenBarEnabled && (
                              <Badge
                                tone={
                                  item.zone === "visible"
                                    ? "green"
                                    : item.zone === "always_hidden"
                                      ? "neutral"
                                      : "blue"
                                }
                              >
                                {item.zone === "visible"
                                  ? "常显"
                                  : item.zone === "always_hidden"
                                    ? "永久隐藏"
                                    : "折叠"}
                              </Badge>
                            )
                          )}
                          <Toggle
                            size="sm"
                            label={`${item.ownerName} 在顶栏展示`}
                            checked={isVisible}
                            disabled={toggleDisabled}
                            onChange={(next) => void handleToggleVisible(item, next)}
                          />
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </SectionCard>

            {/* Bottom full-width iBar organizer configuration */}
            <IBarSettingsSection />
          </>
        )}
      </div>
    </ToolShell>
  );
}
