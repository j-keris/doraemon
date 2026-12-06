import React from "react";
import { Badge, SectionCard, Toggle } from "@/components/ui";
import { useAppStore } from "@/store/useAppStore";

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

export function IBarSettingsSection() {
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);

  const mb = settings.menubar;
  const patchMenubar = (partial: Partial<typeof mb>) =>
    void updateSettings({ menubar: { ...mb, ...partial } });

  const isSubbar = mb.hiddenBarMode !== "inline";
  const shortcutLabel = settings.shortcuts.hidden_bar || "CmdOrCtrl+Alt+H";

  return (
    <SectionCard title="图标收纳规则（iBar）">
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
              按住 <kbd className="font-mono">⌘</kbd> 将任意菜单栏图标拖到顶部「|」左侧即可收纳；支持刘海屏第二行悬浮副栏、悬停展开、自动收起与快捷键{" "}
              <code className="font-mono text-[var(--text-secondary)]">{shortcutLabel}</code>。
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
                <Toggle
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
