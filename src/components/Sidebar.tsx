import { useMemo, useState } from "react";
import {
  ChevronDown,
  ChevronRight,
  Monitor,
  Moon,
  PanelLeftClose,
  PanelLeftOpen,
  Search,
  Settings,
  Sparkles,
  Sun,
} from "lucide-react";
import { ToolIcon } from "@/components/ToolIcon";
import { isTauri } from "@/lib/tauri";
import { CATEGORY_LABELS, CATEGORY_ORDER, TOOL_REGISTRY } from "@/lib/toolRegistry";
import { useAppStore } from "@/store/useAppStore";
import type { AppSettings, ToolCategory } from "@/types/tools";

const THEME_CYCLE: AppSettings["theme"][] = ["system", "light", "dark"];
const THEME_LABELS: Record<AppSettings["theme"], string> = {
  system: "跟随系统",
  light: "浅色模式",
  dark: "深色模式",
};

export function Sidebar() {
  const activeTool = useAppStore((s) => s.activeTool);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const settings = useAppStore((s) => s.settings);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const platformInfo = useAppStore((s) => s.platformInfo);
  const setPaletteOpen = useAppStore((s) => s.setPaletteOpen);
  const collapsed = useAppStore((s) => s.sidebarCollapsed);
  const toggleSidebar = useAppStore((s) => s.toggleSidebar);

  const [collapsedCats, setCollapsedCats] = useState<Partial<Record<ToolCategory, boolean>>>({});

  const isMac =
    platformInfo?.os === "macos" ||
    (typeof navigator !== "undefined" && navigator.platform.toLowerCase().includes("mac"));
  const isMacTauri = isTauri() && isMac;
  const modSymbol = isMac ? "⌘" : "Ctrl+";

  const groupedTools = useMemo(() => {
    const disabled = new Set(settings.disabledTools);
    return CATEGORY_ORDER.map((category) => ({
      category,
      label: CATEGORY_LABELS[category].label,
      items: TOOL_REGISTRY.filter((t) => t.category === category && !disabled.has(t.id)),
    })).filter((g) => g.items.length > 0);
  }, [settings.disabledTools]);

  const toggleCategory = (category: ToolCategory) => {
    setCollapsedCats((prev) => ({ ...prev, [category]: !prev[category] }));
  };

  const cycleTheme = () => {
    const idx = THEME_CYCLE.indexOf(settings.theme);
    const next = THEME_CYCLE[(idx + 1) % THEME_CYCLE.length];
    void updateSettings({ theme: next });
  };

  const ThemeIcon =
    settings.theme === "light" ? Sun : settings.theme === "dark" ? Moon : Monitor;

  return (
    <aside
      aria-label="工具导航"
      className={`flex h-full shrink-0 flex-col border-r border-[var(--border-color)] bg-[var(--bg-sidebar)] select-none transition-[width] duration-200 ease-out ${
        collapsed ? "w-[64px]" : "w-[236px]"
      }`}
    >
      {/* Top drag region with macOS Overlay traffic-light inset */}
      <div
        data-tauri-drag-region
        className={`flex shrink-0 items-center ${
          isMacTauri
            ? collapsed
              ? "h-[38px] justify-center"
              : "h-[40px] justify-between pr-2.5 pl-[78px]"
            : collapsed
              ? "h-[42px] justify-center"
              : "h-[42px] justify-between px-3"
        }`}
      >
        {!collapsed && (
          <div
            data-tauri-drag-region
            className="flex min-w-0 items-center gap-1.5 text-[var(--text-primary)]"
          >
            <span className="inline-flex h-5 w-5 shrink-0 items-center justify-center rounded-md bg-[var(--accent)] text-white shadow-xs">
              <Sparkles className="h-3 w-3" strokeWidth={2.2} />
            </span>
            <span
              data-tauri-drag-region
              className="truncate text-[13px] font-semibold tracking-tight"
            >
              Doraemon
            </span>
          </div>
        )}
        {!collapsed && (
          <button
            type="button"
            onClick={toggleSidebar}
            title="折叠侧边栏"
            aria-label="折叠侧边栏"
            className="inline-flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--text-muted)] transition hover:bg-black/[0.06] hover:text-[var(--text-primary)] dark:hover:bg-white/[0.08]"
          >
            <PanelLeftClose className="h-3.5 w-3.5" />
          </button>
        )}
        {collapsed && !isMacTauri && (
          <span
            title="Doraemon"
            className="inline-flex h-7 w-7 items-center justify-center rounded-lg bg-[var(--accent)] text-white shadow-xs"
          >
            <Sparkles className="h-3.5 w-3.5" strokeWidth={2.2} />
          </span>
        )}
      </div>

      {/* Quick command palette trigger */}
      <div className={`shrink-0 pb-2 ${collapsed ? "px-2" : "px-2.5"}`}>
        {collapsed ? (
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            title={`快速搜索 (${modSymbol}K)`}
            aria-label="快速搜索"
            className="mx-auto flex h-8 w-8 items-center justify-center rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] shadow-[0_1px_1px_rgba(0,0,0,0.03)] transition hover:border-[var(--accent)]/40 hover:text-[var(--text-primary)]"
          >
            <Search className="h-3.5 w-3.5" />
          </button>
        ) : (
          <button
            type="button"
            onClick={() => setPaletteOpen(true)}
            className="flex w-full items-center justify-between gap-2 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)]/90 px-2.5 py-1.5 text-[12px] text-[var(--text-muted)] shadow-[0_1px_2px_rgba(0,0,0,0.03)] transition hover:border-[var(--accent)]/40 hover:bg-[var(--bg-surface)] hover:text-[var(--text-secondary)]"
          >
            <span className="flex items-center gap-2 truncate">
              <Search className="h-3.5 w-3.5 shrink-0 opacity-75" />
              <span className="truncate">搜索工具、剪贴板、算式…</span>
            </span>
            <kbd className="shrink-0 rounded border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px] leading-none text-[var(--text-muted)]">
              {modSymbol}K
            </kbd>
          </button>
        )}
      </div>

      {/* Category groups & tool links */}
      <nav className={`flex-1 overflow-y-auto pb-3 ${collapsed ? "px-1.5" : "px-2"}`}>
        {groupedTools.length === 0 ? (
          !collapsed && (
            <div className="px-2 py-6 text-center text-[11px] text-[var(--text-muted)]">
              所有模块已隐藏，可在偏好设置中重新启用。
            </div>
          )
        ) : (
          <div className="space-y-3">
            {groupedTools.map((group) => {
              const isGroupCollapsed = Boolean(collapsedCats[group.category]);
              return (
                <div key={group.category}>
                  {!collapsed ? (
                    <button
                      type="button"
                      onClick={() => toggleCategory(group.category)}
                      aria-expanded={!isGroupCollapsed}
                      className="mb-1 flex w-full items-center justify-between rounded-md px-2 py-1 text-[11px] font-medium tracking-wide text-[var(--text-muted)] transition hover:text-[var(--text-secondary)]"
                    >
                      <span className="flex items-center gap-1">
                        {isGroupCollapsed ? (
                          <ChevronRight className="h-3 w-3 opacity-70" />
                        ) : (
                          <ChevronDown className="h-3 w-3 opacity-70" />
                        )}
                        <span>{group.label}</span>
                      </span>
                      <span className="font-mono text-[10px] opacity-60">{group.items.length}</span>
                    </button>
                  ) : (
                    <div className="mx-2 my-1.5 h-px bg-[var(--border-color)]/70 first:mt-0" />
                  )}

                  {(!isGroupCollapsed || collapsed) && (
                    <ul className="space-y-0.5">
                      {group.items.map((tool) => {
                        const active = activeTool === tool.id;
                        return (
                          <li key={tool.id}>
                            <button
                              type="button"
                              onClick={() => setActiveTool(tool.id)}
                              title={collapsed ? `${tool.name} — ${tool.description}` : tool.description}
                              aria-current={active ? "page" : undefined}
                              className={`group flex w-full items-center rounded-lg transition-colors ${
                                collapsed
                                  ? "mx-auto h-8 w-8 justify-center"
                                  : "gap-2.5 px-2.5 py-[6px] text-left"
                              } ${
                                active
                                  ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-[var(--border-color)]/80"
                                  : "text-[var(--text-secondary)] hover:bg-black/[0.045] hover:text-[var(--text-primary)] dark:hover:bg-white/[0.06]"
                              }`}
                            >
                              <ToolIcon
                                name={tool.icon}
                                className={`h-[15px] w-[15px] shrink-0 transition-colors ${
                                  active
                                    ? "text-[var(--accent)]"
                                    : "text-[var(--text-muted)] group-hover:text-[var(--text-primary)]"
                                }`}
                              />
                              {!collapsed && (
                                <span className="min-w-0 flex-1 truncate text-[12.5px] leading-[1.3]">
                                  {tool.name}
                                </span>
                              )}
                            </button>
                          </li>
                        );
                      })}
                    </ul>
                  )}
                </div>
              );
            })}
          </div>
        )}
      </nav>

      {/* Bottom utility footer */}
      <div
        className={`shrink-0 border-t border-[var(--border-color)]/80 ${
          collapsed ? "flex flex-col items-center gap-1 p-1.5" : "flex items-center gap-1 p-2"
        }`}
      >
        <button
          type="button"
          onClick={() => setActiveTool("settings")}
          title={`偏好设置 (${modSymbol},)`}
          aria-label="偏好设置"
          aria-current={activeTool === "settings" ? "page" : undefined}
          className={`flex items-center rounded-lg text-[12px] transition-colors ${
            collapsed ? "h-8 w-8 justify-center" : "min-w-0 flex-1 gap-2 px-2.5 py-1.5"
          } ${
            activeTool === "settings"
              ? "bg-[var(--bg-surface)] font-medium text-[var(--text-primary)] shadow-[0_1px_2px_rgba(0,0,0,0.06)] ring-1 ring-[var(--border-color)]/80"
              : "text-[var(--text-secondary)] hover:bg-black/[0.045] hover:text-[var(--text-primary)] dark:hover:bg-white/[0.06]"
          }`}
        >
          <Settings
            className={`h-[15px] w-[15px] shrink-0 ${
              activeTool === "settings" ? "text-[var(--accent)]" : "text-[var(--text-muted)]"
            }`}
          />
          {!collapsed && <span className="truncate">偏好设置</span>}
          {!collapsed && (
            <kbd className="ml-auto font-mono text-[10px] text-[var(--text-muted)] opacity-75">
              {modSymbol},
            </kbd>
          )}
        </button>

        <button
          type="button"
          onClick={cycleTheme}
          title={`切换主题：当前「${THEME_LABELS[settings.theme]}」`}
          aria-label={`切换主题，当前${THEME_LABELS[settings.theme]}`}
          className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-black/[0.05] hover:text-[var(--text-primary)] dark:hover:bg-white/[0.07]"
        >
          <ThemeIcon className="h-[15px] w-[15px]" />
        </button>

        {collapsed && (
          <button
            type="button"
            onClick={toggleSidebar}
            title="展开侧边栏"
            aria-label="展开侧边栏"
            className="inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg text-[var(--text-muted)] transition hover:bg-black/[0.05] hover:text-[var(--text-primary)] dark:hover:bg-white/[0.07]"
          >
            <PanelLeftOpen className="h-[15px] w-[15px]" />
          </button>
        )}
      </div>
    </aside>
  );
}
