import React, { useMemo } from "react";
import { Badge, SectionCard, SegmentedControl, Toggle } from "@/components/ui";
import { detectIsMac, formatShortcutDisplay } from "@/lib/shortcut";
import { useAppStore } from "@/store/useAppStore";

type TriggerStyleValue = "chevron" | "dots" | "slash" | "caret";

const TRIGGER_STYLES: ReadonlyArray<{
  value: TriggerStyleValue;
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

export function IBarSettingsSection() {
  const mb = useAppStore((s) => s.settings.menubar);
  const hiddenBarShortcut = useAppStore((s) => s.settings.shortcuts.hidden_bar);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const isMac = useMemo(() => detectIsMac(), []);

  const patchMenubar = (partial: Partial<typeof mb>) =>
    void updateSettings({ menubar: { ...mb, ...partial } });

  const isSubbar = mb.hiddenBarMode !== "inline";
  const hiddenBarMode: "subbar" | "inline" = mb.hiddenBarMode === "inline" ? "inline" : "subbar";
  const subbarShape: "pill" | "card" = mb.hiddenBarSubbarShape === "card" ? "card" : "pill";
  const triggerStyle: TriggerStyleValue = TRIGGER_STYLES.some(
    (st) => st.value === mb.hiddenBarTriggerStyle,
  )
    ? (mb.hiddenBarTriggerStyle as TriggerStyleValue)
    : "chevron";
  const shortcutLabel = formatShortcutDisplay(
    hiddenBarShortcut || "CmdOrCtrl+Alt+H",
    isMac,
  );

  return (
    <SectionCard title="图标收纳规则（iBar）">
      <div className="divide-y divide-[var(--border-subtle)]">
        {/* Master switch */}
        <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
          <div className="min-w-0">
            <div className="flex items-center gap-2 text-[13px] font-medium text-[var(--text-primary)]">
              <span>启用 iBar 菜单栏图标收纳</span>
              {mb.hiddenBarEnabled && (
                <Badge tone={isSubbar ? "blue" : mb.hiddenBarCollapsed ? "blue" : "neutral"}>
                  {isSubbar ? "第二行副栏" : mb.hiddenBarCollapsed ? "已收起" : "已展开"}
                </Badge>
              )}
            </div>
            <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
              按住{" "}
              <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                ⌘
              </kbd>{" "}
              将任意菜单栏图标拖到顶部「|」左侧即可收纳；支持刘海屏第二行悬浮副栏、悬停展开、自动收起与快捷键{" "}
              <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                {shortcutLabel}
              </kbd>
              。
            </div>
          </div>
          <Toggle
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
            {/* Display mode */}
            <div className="flex flex-wrap items-center justify-between gap-3 py-3.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">展开方式</div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  「第二行悬浮副栏」可彻底避开 MacBook 刘海；「原位展开」零额外系统权限
                </div>
              </div>
              <SegmentedControl
                size="sm"
                ariaLabel="iBar 展开方式"
                value={hiddenBarMode}
                onChange={(next) =>
                  patchMenubar({
                    hiddenBarMode: next,
                    hiddenBarCollapsed: next === "subbar" ? true : mb.hiddenBarCollapsed,
                  })
                }
                options={[
                  { value: "subbar", label: "第二行副栏" },
                  { value: "inline", label: "原位展开" },
                ]}
              />
            </div>

            {/* Subbar shape & spacing (only in subbar mode) */}
            {isSubbar && (
              <div className="grid grid-cols-[repeat(auto-fit,minmax(230px,1fr))] gap-4 py-3.5">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    副栏外观
                  </span>
                  <SegmentedControl
                    size="xs"
                    ariaLabel="副栏外观"
                    value={subbarShape}
                    onChange={(next) => patchMenubar({ hiddenBarSubbarShape: next })}
                    options={[
                      { value: "pill", label: "全圆角胶囊" },
                      { value: "card", label: "微圆角横条" },
                    ]}
                  />
                </div>

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                    副栏图标间距
                  </span>
                  <SegmentedControl
                    size="xs"
                    ariaLabel="副栏图标间距"
                    value={mb.hiddenBarCompactSpacing ? "compact" : "standard"}
                    onChange={(next) =>
                      patchMenubar({ hiddenBarCompactSpacing: next === "compact" })
                    }
                    options={[
                      { value: "standard", label: "标准" },
                      { value: "compact", label: "紧凑" },
                    ]}
                  />
                </div>
              </div>
            )}

            {/* Trigger icon style */}
            <div className="flex flex-wrap items-center justify-between gap-3 py-3.5 first:pt-0 last:pb-0">
              <span className="text-[13px] font-medium text-[var(--text-primary)]">
                触发器图标样式
              </span>
              <SegmentedControl
                size="xs"
                ariaLabel="触发器图标样式"
                value={triggerStyle}
                onChange={(next) => patchMenubar({ hiddenBarTriggerStyle: next })}
                options={TRIGGER_STYLES.map((st) => ({
                  value: st.value,
                  label: st.label,
                  icon: <span className="font-mono text-[11px]">{st.glyph}</span>,
                  title: st.label,
                }))}
              />
            </div>

            {/* Behavior toggles */}
            <div className="grid grid-cols-[repeat(auto-fit,minmax(240px,1fr))] gap-4 py-3.5">
              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    悬停自动展开
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                    鼠标停留在触发图标 0.18s 自动弹出
                  </div>
                </div>
                <Toggle
                  label="悬停自动展开"
                  checked={mb.hiddenBarHoverExpand}
                  onChange={(v) => patchMenubar({ hiddenBarHoverExpand: v })}
                />
              </div>

              <div className="flex items-center justify-between gap-3">
                <div className="min-w-0">
                  <div className="text-[13px] font-medium text-[var(--text-primary)]">
                    展开后自动收起
                  </div>
                  <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                    鼠标移开后自动隐藏（可置顶暂停）
                  </div>
                </div>
                <select
                  value={mb.hiddenBarAutoCollapseSecs}
                  onChange={(e) =>
                    patchMenubar({ hiddenBarAutoCollapseSecs: Number(e.target.value) })
                  }
                  className="h-8 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 text-[12px] text-[var(--text-primary)]"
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
            <div className="flex items-center justify-between gap-4 py-3.5 first:pt-0 last:pb-0">
              <div className="min-w-0">
                <div className="text-[13px] font-medium text-[var(--text-primary)]">
                  启用第三段「永久隐藏」分隔符（||）
                </div>
                <div className="mt-0.5 text-[11.5px] leading-relaxed text-[var(--text-muted)]">
                  拖到「||」左侧的图标平时不会出现在副栏或常规展开中；按住{" "}
                  <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)]">
                    ⌥ Option
                  </kbd>{" "}
                  点击触发器可临时查看全部
                </div>
              </div>
              <Toggle
                label="启用永久隐藏分隔符"
                checked={mb.hiddenBarAlwaysHiddenEnabled}
                onChange={(v) => patchMenubar({ hiddenBarAlwaysHiddenEnabled: v })}
              />
            </div>
          </>
        )}
      </div>
    </SectionCard>
  );
}
