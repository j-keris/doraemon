import React, { useCallback, useEffect, useState } from "react";
import { ArrowLeftRight, Loader2, RefreshCw, ShieldAlert } from "lucide-react";
import { Badge, Button, SectionCard } from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { IBarScanSnapshot, IBarStatusItem } from "@/types/tools";

const TRIGGER_STYLES: ReadonlyArray<{
  value: "chevron" | "dots" | "slash" | "caret";
  label: string;
  glyph: string;
}> = [
  { value: "chevron", label: "极简箭头", glyph: "‹ / ›" },
  { value: "dots", label: "三圆点", glyph: "•••" },
  { value: "slash", label: "双斜杠", glyph: "//" },
  { value: "caret", label: "下拉三角", glyph: "▾" },
];

const AUTO_COLLAPSE_OPTIONS: ReadonlyArray<{ value: number; label: string }> = [
  { value: 0, label: "不自动收起" },
  { value: 5, label: "5 秒" },
  { value: 10, label: "10 秒" },
  { value: 15, label: "15 秒" },
  { value: 30, label: "30 秒" },
];

function MiniSwitch({
  checked,
  onChange,
  label,
}: {
  checked: boolean;
  onChange: (next: boolean) => void;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      onClick={() => onChange(!checked)}
      className={`relative inline-flex h-[22px] w-[38px] shrink-0 cursor-pointer items-center rounded-full border border-transparent transition-colors ${
        checked ? "bg-[var(--accent)]" : "bg-black/15 dark:bg-white/18"
      }`}
    >
      <span
        className={`inline-block h-4 w-4 rounded-full bg-white shadow transition-transform ${
          checked ? "translate-x-[18px]" : "translate-x-[2px]"
        }`}
      />
    </button>
  );
}

function ZoneLane({
  title,
  dotClass,
  items,
  highlight = false,
  emptyHint,
}: {
  title: string;
  dotClass: string;
  items: IBarStatusItem[];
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
            <span
              key={item.windowId}
              title={item.title ? `${item.ownerName} — ${item.title}` : item.ownerName}
              className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-primary)]"
            >
              {item.iconDataUrl && (
                <img
                  src={item.iconDataUrl}
                  alt=""
                  draggable={false}
                  className={
                    item.isNativeIcon
                      ? "h-3.5 max-w-[24px] shrink-0 object-contain"
                      : "h-3.5 w-3.5 shrink-0 rounded-[3px] object-contain"
                  }
                />
              )}
              <span className="truncate">{item.ownerName}</span>
            </span>
          ))}
        </div>
      )}
    </div>
  );
}

export function IBarSettingsSection({
  onOpenPermission,
}: {
  onOpenPermission: (kind: "screen_recording" | "accessibility") => void;
}) {
  const native = isTauri();
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const toast = useAppStore((s) => s.toast);

  const mb = settings.menubar;
  const [scan, setScan] = useState<IBarScanSnapshot | null>(null);
  const [scanning, setScanning] = useState(false);

  const patchMenubar = (partial: Partial<typeof mb>) =>
    void updateSettings({ menubar: { ...mb, ...partial } });

  const handleScan = useCallback(
    async (temporaryExpand = true) => {
      if (!native) return;
      setScanning(true);
      try {
        const res = await api.scanIbarItems(true, temporaryExpand);
        setScan(res);
      } catch (e) {
        toast(`扫描菜单栏图标失败: ${String(e)}`, "error");
      } finally {
        setScanning(false);
      }
    },
    [native, toast],
  );

  useEffect(() => {
    if (native && mb.hiddenBarEnabled) {
      void handleScan(false);
    }
  }, [native, mb.hiddenBarEnabled, mb.hiddenBarAlwaysHiddenEnabled, handleScan]);

  const handleExpandReorder = async () => {
    if (!native) return;
    try {
      await api.expandIbarForReorder(20);
      toast("已临时展开顶部菜单栏 20 秒，请按住 ⌘ 拖动图标到「|」或「||」左侧", "info");
    } catch (e) {
      toast(`展开失败: ${String(e)}`, "error");
    }
  };

  const visibleItems = scan?.items.filter((i) => i.zone === "visible") ?? [];
  const hiddenItems = scan?.items.filter((i) => i.zone === "hidden") ?? [];
  const alwaysHiddenItems = scan?.items.filter((i) => i.zone === "always_hidden") ?? [];
  const isSubbar = mb.hiddenBarMode !== "inline";
  const shortcutLabel = settings.shortcuts.hidden_bar || "CmdOrCtrl+Alt+H";

  return (
    <SectionCard
      title="菜单栏图标收纳（iBar）"
      extra={
        native && mb.hiddenBarEnabled ? (
          <div className="flex items-center gap-1.5">
            <Button size="xs" variant="ghost" onClick={() => void handleExpandReorder()}>
              <ArrowLeftRight className="h-3 w-3" />
              展开排序 (20s)
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() =>
                void api.toggleMenubarHiddenIcons().catch((e) => {
                  toast(`切换失败: ${String(e)}`, "error");
                })
              }
            >
              {isSubbar ? "展开 / 收起副栏" : mb.hiddenBarCollapsed ? "立即展开" : "立即收起"}
            </Button>
          </div>
        ) : null
      }
    >
      <div className="space-y-4">
        {/* Master switch */}
        <div className="flex items-center justify-between gap-4">
          <div>
            <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text-primary)]">
              <span>启用 iBar 菜单栏图标收纳</span>
              {mb.hiddenBarEnabled && (
                <Badge tone={isSubbar ? "blue" : mb.hiddenBarCollapsed ? "blue" : "neutral"}>
                  {isSubbar ? "第二行副栏" : mb.hiddenBarCollapsed ? "已收起" : "已展开"}
                </Badge>
              )}
            </div>
            <div className="mt-0.5 text-[11.5px] text-[var(--text-muted)]">
              按住 <kbd className="font-mono">⌘</kbd> 将第三方菜单栏图标拖到顶部「|」左侧即可收纳；支持刘海屏第二行悬浮副栏、悬停展开、自动收起与快捷键{" "}
              <code className="font-mono text-[var(--text-secondary)]">{shortcutLabel}</code>。
            </div>
          </div>
          <MiniSwitch
            label="启用 iBar 菜单栏图标收纳"
            checked={mb.hiddenBarEnabled}
            onChange={(v) =>
              patchMenubar({
                hiddenBarEnabled: v,
                hiddenBarCollapsed: false,
              })
            }
          />
        </div>

        {mb.hiddenBarEnabled && (
          <>
            {/* Permission hints for subbar mode */}
            {native && isSubbar && scan && (!scan.screenRecording || !scan.accessibility) && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-[11.5px] text-amber-800 dark:text-amber-300">
                <span className="flex items-center gap-1.5">
                  <ShieldAlert className="h-4 w-4 shrink-0" />
                  <span>
                    第二行副栏：
                    {!scan.screenRecording && "无「录屏」权限时将用 App 图标兜底；"}
                    {!scan.accessibility && "转发点击原状态栏菜单需要「辅助功能」权限。"}
                  </span>
                </span>
                <div className="flex items-center gap-1.5">
                  {!scan.screenRecording && (
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => onOpenPermission("screen_recording")}
                    >
                      录屏权限
                    </Button>
                  )}
                  {!scan.accessibility && (
                    <Button
                      size="xs"
                      variant="primary"
                      onClick={() => onOpenPermission("accessibility")}
                    >
                      辅助功能
                    </Button>
                  )}
                </div>
              </div>
            )}

            {/* Display mode */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3.5">
              <div>
                <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  展开方式
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  「第二行悬浮副栏」可彻底避开 MacBook 刘海；「原位展开」零额外系统权限
                </div>
              </div>
              <div className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-sidebar)] p-0.5 dark:bg-white/[0.05]">
                {(
                  [
                    { value: "subbar", label: "第二行副栏" },
                    { value: "inline", label: "原位展开" },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.value}
                    type="button"
                    onClick={() =>
                      patchMenubar({
                        hiddenBarMode: opt.value,
                        hiddenBarCollapsed: opt.value === "subbar" ? true : mb.hiddenBarCollapsed,
                      })
                    }
                    className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition ${
                      mb.hiddenBarMode === opt.value
                        ? "bg-[var(--nav-active-bg)] text-[var(--text-primary)] [box-shadow:var(--nav-active-shadow)]"
                        : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>

            {/* Subbar shape & spacing (only in subbar mode) */}
            {isSubbar && (
              <div className="grid gap-3 border-t border-[var(--border-subtle)] pt-3.5 sm:grid-cols-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    副栏外观
                  </span>
                  <div className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-sidebar)] p-0.5 dark:bg-white/[0.05]">
                    {(
                      [
                        { value: "pill", label: "全圆角胶囊" },
                        { value: "card", label: "微圆角横条" },
                      ] as const
                    ).map((opt) => (
                      <button
                        key={opt.value}
                        type="button"
                        onClick={() => patchMenubar({ hiddenBarSubbarShape: opt.value })}
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                          mb.hiddenBarSubbarShape === opt.value
                            ? "bg-[var(--nav-active-bg)] text-[var(--text-primary)] [box-shadow:var(--nav-active-shadow)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>

                <div className="flex items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    副栏图标间距
                  </span>
                  <div className="inline-flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-sidebar)] p-0.5 dark:bg-white/[0.05]">
                    {[
                      { value: false, label: "标准" },
                      { value: true, label: "紧凑" },
                    ].map((opt) => (
                      <button
                        key={String(opt.value)}
                        type="button"
                        onClick={() => patchMenubar({ hiddenBarCompactSpacing: opt.value })}
                        className={`cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                          mb.hiddenBarCompactSpacing === opt.value
                            ? "bg-[var(--nav-active-bg)] text-[var(--text-primary)] [box-shadow:var(--nav-active-shadow)]"
                            : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {opt.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            )}

            {/* Trigger icon style */}
            <div className="flex flex-wrap items-center justify-between gap-3 border-t border-[var(--border-subtle)] pt-3.5">
              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                触发器图标样式
              </span>
              <div className="flex flex-wrap items-center gap-1.5">
                {TRIGGER_STYLES.map((st) => {
                  const active = mb.hiddenBarTriggerStyle === st.value;
                  return (
                    <button
                      key={st.value}
                      type="button"
                      onClick={() => patchMenubar({ hiddenBarTriggerStyle: st.value })}
                      title={st.label}
                      className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] font-medium transition ${
                        active
                          ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                          : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                      }`}
                    >
                      <span className="font-mono">{st.glyph}</span>
                      <span>{st.label}</span>
                    </button>
                  );
                })}
              </div>
            </div>

            {/* Behavior toggles */}
            <div className="grid gap-3 border-t border-[var(--border-subtle)] pt-3.5 sm:grid-cols-2">
              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    悬停自动展开
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    鼠标停留在触发图标 0.18s 自动弹出
                  </div>
                </div>
                <MiniSwitch
                  label="悬停自动展开"
                  checked={mb.hiddenBarHoverExpand}
                  onChange={(v) => patchMenubar({ hiddenBarHoverExpand: v })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div>
                  <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    展开后自动收起
                  </div>
                  <div className="text-[11px] text-[var(--text-muted)]">
                    鼠标移开后自动隐藏（可置顶暂停）
                  </div>
                </div>
                <select
                  value={mb.hiddenBarAutoCollapseSecs}
                  onChange={(e) =>
                    patchMenubar({ hiddenBarAutoCollapseSecs: Number(e.target.value) })
                  }
                  className="rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 py-1 text-[11.5px] text-[var(--text-primary)]"
                >
                  {AUTO_COLLAPSE_OPTIONS.map((opt) => (
                    <option key={opt.value} value={opt.value}>
                      {opt.label}
                    </option>
                  ))}
                </select>
              </div>
            </div>

            {/* 3rd zone: always hidden */}
            <div className="flex items-center justify-between gap-4 border-t border-[var(--border-subtle)] pt-3.5">
              <div>
                <div className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  启用第三段「永久隐藏」分隔符（||）
                </div>
                <div className="text-[11px] text-[var(--text-muted)]">
                  拖到「||」左侧的图标平时不会出现在副栏或常规展开中；按住{" "}
                  <kbd className="font-mono">⌥ Option</kbd> 点击触发器可临时查看全部
                </div>
              </div>
              <MiniSwitch
                label="启用永久隐藏分隔符"
                checked={mb.hiddenBarAlwaysHiddenEnabled}
                onChange={(v) => patchMenubar({ hiddenBarAlwaysHiddenEnabled: v })}
              />
            </div>

            {/* Live 3-zone icon organizer board */}
            {native && (
              <div className="space-y-2.5 border-t border-[var(--border-subtle)] pt-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div>
                    <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                      当前菜单栏图标分区（实时扫描）
                    </div>
                    <div className="text-[11px] text-[var(--text-muted)]">
                      macOS 限制第三方 App 直接改写他人图标位置：请点「展开排序」后在顶栏按住{" "}
                      <kbd className="font-mono">⌘</kbd> 拖到「|」或「||」左侧，再刷新查看。
                    </div>
                  </div>
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={scanning}
                    onClick={() => void handleScan(true)}
                  >
                    {scanning ? (
                      <Loader2 className="h-3 w-3 animate-spin" />
                    ) : (
                      <RefreshCw className="h-3 w-3" />
                    )}
                    刷新图标
                  </Button>
                </div>

                <div
                  className={`grid gap-2.5 ${
                    mb.hiddenBarAlwaysHiddenEnabled ? "md:grid-cols-3" : "md:grid-cols-2"
                  }`}
                >
                  <ZoneLane
                    title="常显区（留在顶栏）"
                    dotClass="bg-emerald-500"
                    items={visibleItems}
                    emptyHint="点击「刷新图标」读取当前顶栏"
                  />
                  <ZoneLane
                    title="折叠隐藏（副栏展开）"
                    dotClass="bg-[#417CDD]"
                    highlight
                    items={hiddenItems}
                    emptyHint="暂无 · 按住 ⌘ 拖图标到「|」左侧"
                  />
                  {mb.hiddenBarAlwaysHiddenEnabled && (
                    <ZoneLane
                      title="永久隐藏（按住 ⌥ 查看）"
                      dotClass="bg-zinc-400"
                      items={alwaysHiddenItems}
                      emptyHint="暂无 · 按住 ⌘ 拖图标到「||」左侧"
                    />
                  )}
                </div>
              </div>
            )}
          </>
        )}
      </div>
    </SectionCard>
  );
}
