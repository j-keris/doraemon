import React, { useCallback, useEffect, useMemo, useState } from "react";
import {
  ArrowLeftRight,
  ArrowRight,
  Loader2,
  PanelTop,
  RefreshCw,
  Search,
  Settings,
  ShieldAlert,
  X,
} from "lucide-react";
import { Badge, Button, EmptyState, NativeOnlyNotice, SectionCard, ToolShell } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import { IBarSettingsSection } from "@/tools/settings/IBarSettingsSection";
import type { IBarScanSnapshot, IBarStatusItem } from "@/types/tools";

function isSelfAppItem(item: IBarStatusItem): boolean {
  return (
    item.bundleId === "com.doraemon.toolbox" ||
    item.ownerName.trim().toLowerCase() === "doraemon"
  );
}

function MenuBarIconChip({
  item,
  canClick,
  onTrigger,
}: {
  item: IBarStatusItem;
  canClick: boolean;
  onTrigger: (item: IBarStatusItem, rightClick: boolean) => void;
}) {
  const isSelf = isSelfAppItem(item);
  const subTitle = item.title && item.title !== item.ownerName ? item.title : "";
  const tooltip = [
    subTitle ? `${item.ownerName} — ${subTitle}` : item.ownerName,
    item.bundleId || undefined,
    `位置 x=${Math.round(item.x)} · 宽 ${Math.round(item.width)}px`,
    canClick ? "左键/右键点击可转发触发原菜单栏图标" : "需「辅助功能」权限才可转发点击",
  ]
    .filter(Boolean)
    .join("\n");

  return (
    <button
      type="button"
      title={tooltip}
      onClick={() => onTrigger(item, false)}
      onContextMenu={(e) => {
        e.preventDefault();
        onTrigger(item, true);
      }}
      className="inline-flex max-w-full cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-left text-[11.5px] font-medium text-[var(--text-primary)] transition hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-hover)] active:scale-[0.98]"
    >
      {item.iconDataUrl ? (
        item.isNativeIcon ? (
          <span className="inline-flex h-5 shrink-0 items-center justify-center rounded-md bg-zinc-500/20 px-1 dark:bg-zinc-400/22">
            <img
              src={item.iconDataUrl}
              alt=""
              draggable={false}
              className="h-3.5 max-w-[32px] object-contain"
            />
          </span>
        ) : (
          <img
            src={item.iconDataUrl}
            alt=""
            draggable={false}
            className="h-4 w-4 shrink-0 rounded-[4px] object-contain"
          />
        )
      ) : (
        <span className="inline-flex h-4 w-4 shrink-0 items-center justify-center rounded-full bg-[var(--cindy-surface-chip)] text-[9.5px] text-[var(--text-muted)]">
          {Array.from(item.ownerName.trim())[0]?.toUpperCase() ?? "•"}
        </span>
      )}
      <span className="truncate">{item.ownerName}</span>
      {subTitle && (
        <span className="max-w-[96px] truncate text-[10.5px] font-normal text-[var(--text-muted)]">
          {subTitle}
        </span>
      )}
      {isSelf && (
        <span className="shrink-0 rounded-full bg-[var(--accent-soft)] px-1.5 py-[1px] text-[9.5px] font-medium text-[var(--accent-text)]">
          本应用
        </span>
      )}
    </button>
  );
}

function ZoneLane({
  title,
  dotClass,
  items,
  canClick,
  onTrigger,
  highlight = false,
  emptyHint,
}: {
  title: string;
  dotClass: string;
  items: IBarStatusItem[];
  canClick: boolean;
  onTrigger: (item: IBarStatusItem, rightClick: boolean) => void;
  highlight?: boolean;
  emptyHint: string;
}) {
  return (
    <div
      className={`rounded-2xl border bg-[var(--bg-subtle)] p-3 ${
        highlight ? "border-[var(--accent)]/40" : "border-[var(--border-subtle)]"
      }`}
    >
      <div className="mb-2 flex items-center justify-between gap-2 text-[11.5px]">
        <span className="flex items-center gap-1.5 font-semibold text-[var(--text-primary)]">
          <span className={`h-2 w-2 rounded-full ${dotClass}`} />
          {title}
        </span>
        <span className="font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
          {items.length}
        </span>
      </div>
      {items.length === 0 ? (
        <p className="py-3 text-[11px] text-[var(--text-muted)]">{emptyHint}</p>
      ) : (
        <div className="flex flex-wrap gap-1.5">
          {items.map((item) => (
            <MenuBarIconChip
              key={item.windowId}
              item={item}
              canClick={canClick}
              onTrigger={onTrigger}
            />
          ))}
        </div>
      )}
    </div>
  );
}

export default function MenubarTool() {
  const native = isTauri();
  const settings = useAppStore((s) => s.settings);
  const platformInfo = useAppStore((s) => s.platformInfo);
  const openPermissions = useAppStore((s) => s.openPermissions);
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const toast = useAppStore((s) => s.toast);

  const mb = settings.menubar;
  const isMac =
    platformInfo?.os === "macos" ||
    (typeof navigator !== "undefined" && navigator.platform.includes("Mac"));
  const isSubbar = mb.hiddenBarMode !== "inline";

  const [scan, setScan] = useState<IBarScanSnapshot | null>(null);
  const [scanning, setScanning] = useState(false);
  const [query, setQuery] = useState("");

  const handleScan = useCallback(
    async (temporaryExpand: boolean, notify = false) => {
      if (!native || !isMac) return;
      setScanning(true);
      try {
        const res = await api.scanIbarItems(true, temporaryExpand);
        setScan(res);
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

  const handleExpandReorder = async () => {
    if (!native) return;
    try {
      await api.expandIbarForReorder(20);
      toast("已临时展开顶部菜单栏 20 秒，请按住 ⌘ 拖动图标到「|」或「||」左侧", "info");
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

  const allItems = scan?.items ?? [];
  const filteredItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    if (!q) return allItems;
    return allItems.filter(
      (i) =>
        i.ownerName.toLowerCase().includes(q) ||
        i.title.toLowerCase().includes(q) ||
        i.bundleId.toLowerCase().includes(q),
    );
  }, [allItems, query]);

  const visibleItems = filteredItems.filter((i) => i.zone === "visible");
  const hiddenItems = filteredItems.filter((i) => i.zone === "hidden");
  const alwaysHiddenItems = filteredItems.filter((i) => i.zone === "always_hidden");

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
      description="读取并管理顶部菜单栏的全部应用图标（含本应用），支持 iBar 分区收纳、悬浮副栏与点击转发"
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
              disabled={scanning}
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
      <div className="mx-auto flex max-w-5xl flex-col gap-4">
        <NativeOnlyNotice message="读取系统顶部菜单栏的所有应用图标与 iBar 分区收纳仅支持 macOS 桌面端（请通过 pnpm tauri dev 运行）。" />

        {native && !isMac ? (
          <EmptyState
            icon={<PanelTop className="h-9 w-9" />}
            title="全系统菜单栏图标管理仅支持 macOS"
            description="Windows / Linux 下可在「偏好设置 → 系统托盘」中管理 Doraemon 本应用的托盘图标显示与点击行为。"
            action={
              <Button variant="secondary" onClick={openAppMenubarPrefs}>
                前往本应用托盘设置
                <ArrowRight className="h-3.5 w-3.5" />
              </Button>
            }
          />
        ) : (
          <>
            {native && isMac && (!screenGranted || !axGranted) && (
              <div className="flex flex-wrap items-center justify-between gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[12px] text-amber-800 dark:text-amber-200">
                <span className="flex min-w-0 items-center gap-2">
                  <ShieldAlert className="h-4 w-4 shrink-0 text-amber-600 dark:text-amber-400" />
                  <span className="leading-snug">
                    {!screenGranted && "未授「屏幕录制」权限，原生菜单栏图标将以 App 图标兜底；"}
                    {!axGranted && "未授「辅助功能」权限，无法转发左/右键点击触发原状态栏菜单。"}
                  </span>
                </span>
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
              </div>
            )}

            {/* Live overview of ALL menu bar icons */}
            <SectionCard
              title={`当前菜单栏全部图标 (${allItems.length})`}
              extra={
                <div className="flex flex-wrap items-center gap-1.5">
                  {mb.hiddenBarEnabled ? (
                    <>
                      <Badge tone="green">常显 {visibleItems.length}</Badge>
                      <Badge tone="blue">折叠 {hiddenItems.length}</Badge>
                      {mb.hiddenBarAlwaysHiddenEnabled && (
                        <Badge tone="neutral">永久隐藏 {alwaysHiddenItems.length}</Badge>
                      )}
                    </>
                  ) : (
                    <Badge tone="neutral">按顶栏从左到右排列</Badge>
                  )}
                </div>
              }
            >
              <div className="space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2.5">
                  <div className="relative min-w-[200px] flex-1 sm:max-w-xs">
                    <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                    <input
                      type="text"
                      value={query}
                      onChange={(e) => setQuery(e.target.value)}
                      placeholder="搜索应用名、标题或 Bundle ID…"
                      className="w-full rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] py-1.5 pr-7 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                    />
                    {query && (
                      <button
                        type="button"
                        onClick={() => setQuery("")}
                        aria-label="清空搜索"
                        className="absolute top-1/2 right-2 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    )}
                  </div>
                  <p className="text-[11.5px] text-[var(--text-muted)]">
                    {mb.hiddenBarEnabled
                      ? "点右上角「展开排序」后在顶栏按住 ⌘ 拖图标到「|」或「||」左侧，再刷新；单击/右键可直接触发原图标。"
                      : "单击或右键任意图标可转发触发原菜单；开启下方 iBar 后可分区隐藏与收纳。"}
                  </p>
                </div>

                {!native ? (
                  <div className="rounded-2xl border border-dashed border-[var(--border-color)] bg-[var(--bg-subtle)] px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
                    桌面端将在此实时读取 macOS 顶部菜单栏的所有应用图标（包含 Doraemon 本应用与其他第三方 / 系统状态图标）。
                  </div>
                ) : scanning && !scan ? (
                  <div className="flex items-center justify-center gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] py-10 text-[12px] text-[var(--text-muted)]">
                    <Loader2 className="h-4 w-4 animate-spin" />
                    正在读取当前菜单栏图标…
                  </div>
                ) : mb.hiddenBarEnabled ? (
                  <div
                    className={`grid gap-2.5 ${
                      mb.hiddenBarAlwaysHiddenEnabled ? "md:grid-cols-3" : "md:grid-cols-2"
                    }`}
                  >
                    <ZoneLane
                      title="常显区（留在顶栏）"
                      dotClass="bg-emerald-500"
                      items={visibleItems}
                      canClick={axGranted}
                      onTrigger={(item, right) => void handleTriggerItem(item, right)}
                      emptyHint={query ? "无匹配图标" : "点击「刷新图标」读取当前顶栏"}
                    />
                    <ZoneLane
                      title="折叠隐藏（副栏展开）"
                      dotClass="bg-[#417CDD]"
                      highlight
                      items={hiddenItems}
                      canClick={axGranted}
                      onTrigger={(item, right) => void handleTriggerItem(item, right)}
                      emptyHint={query ? "无匹配图标" : "暂无 · 按住 ⌘ 拖图标到「|」左侧"}
                    />
                    {mb.hiddenBarAlwaysHiddenEnabled && (
                      <ZoneLane
                        title="永久隐藏（按住 ⌥ 查看）"
                        dotClass="bg-zinc-400"
                        items={alwaysHiddenItems}
                        canClick={axGranted}
                        onTrigger={(item, right) => void handleTriggerItem(item, right)}
                        emptyHint={query ? "无匹配图标" : "暂无 · 按住 ⌘ 拖图标到「||」左侧"}
                      />
                    )}
                  </div>
                ) : filteredItems.length === 0 ? (
                  <div className="rounded-2xl border border-dashed border-[var(--border-color)] bg-[var(--bg-subtle)] px-4 py-8 text-center text-[12px] text-[var(--text-muted)]">
                    {query
                      ? `未找到匹配「${query}」的菜单栏图标`
                      : "暂未读取到菜单栏图标，请点击右上角「刷新图标」重试。"}
                  </div>
                ) : (
                  <div className="flex flex-wrap gap-2 rounded-2xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3.5">
                    {filteredItems.map((item) => (
                      <MenuBarIconChip
                        key={item.windowId}
                        item={item}
                        canClick={axGranted}
                        onTrigger={(target, right) => void handleTriggerItem(target, right)}
                      />
                    ))}
                  </div>
                )}
              </div>
            </SectionCard>

            {/* iBar organizer configuration */}
            <IBarSettingsSection />
          </>
        )}
      </div>
    </ToolShell>
  );
}
