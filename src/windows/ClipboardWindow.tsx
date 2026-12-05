import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardList,
  Copy,
  Maximize2,
  Pin,
  PinOff,
  Search,
  Trash2,
  X,
} from "lucide-react";
import { Badge, ToastHost, formatRelativeTime } from "@/components/ui";
import { api, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { ClipboardItem } from "@/types/tools";

type FilterTab = "all" | "text" | "code" | "image" | "file" | "pinned";

const FILTER_TABS: Array<{ id: FilterTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "code", label: "代码" },
  { id: "image", label: "图片" },
  { id: "file", label: "文件" },
  { id: "pinned", label: "置顶" },
];

const KIND_META: Record<string, { label: string; tone: "neutral" | "blue" | "green" | "amber" }> = {
  code: { label: "代码", tone: "blue" },
  image: { label: "图片", tone: "green" },
  file: { label: "文件", tone: "amber" },
  text: { label: "文本", tone: "neutral" },
};

const HEX_RE = /^#(?:[0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/;

const DEMO_ITEMS: ClipboardItem[] = [
  {
    id: "demo-1",
    kind: "code",
    content: '{"name":"doraemon","version":"0.1.0","shortcut":"cmd/ctrl+Shift+V"}',
    preview: '{"name":"doraemon","version":"0.1.0","shortcut":"cmd/ctrl+Shift+V"}',
    sourceApp: "VS Code",
    hash: "demo-1",
    pinned: true,
    charCount: 67,
    createdAt: Date.now() - 45_000,
    updatedAt: Date.now() - 45_000,
  },
  {
    id: "demo-2",
    kind: "text",
    content: "Doraemon 独立剪贴板浮窗：支持 ⌘1-9 速复制、⇧↵ 纯文本复制与失焦自动隐藏。",
    preview: "Doraemon 独立剪贴板浮窗：支持 ⌘1-9 速复制、⇧↵ 纯文本复制与失焦自动隐藏。",
    sourceApp: "Notes",
    hash: "demo-2",
    pinned: false,
    charCount: 42,
    createdAt: Date.now() - 5 * 60_000,
    updatedAt: Date.now() - 5 * 60_000,
  },
  {
    id: "demo-3",
    kind: "text",
    content: "#417CDD",
    preview: "#417CDD",
    sourceApp: "Figma",
    hash: "demo-3",
    pinned: false,
    charCount: 7,
    createdAt: Date.now() - 18 * 60_000,
    updatedAt: Date.now() - 18 * 60_000,
  },
  {
    id: "demo-4",
    kind: "file",
    content: "/Users/juanpk/www/doraemon/src-tauri/tauri.conf.json",
    preview: "/Users/juanpk/www/doraemon/src-tauri/tauri.conf.json",
    sourceApp: "Finder",
    hash: "demo-4",
    pinned: false,
    charCount: 52,
    createdAt: Date.now() - 42 * 60_000,
    updatedAt: Date.now() - 42 * 60_000,
  },
];

function detectHex(raw: string): string | null {
  const t = raw.trim();
  return HEX_RE.test(t) ? t.toUpperCase() : null;
}

export default function ClipboardWindow() {
  const toast = useAppStore((s) => s.toast);
  const shortcutHint = useAppStore((s) => s.settings.shortcuts.clipboard) || "CmdOrCtrl+Shift+V";
  const native = isTauri();

  const [items, setItems] = useState<ClipboardItem[]>(native ? [] : DEMO_ITEMS);
  const [query, setQuery] = useState("");
  const [tab, setTab] = useState<FilterTab>("all");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const loadingThumbsRef = useRef<Set<string>>(new Set());
  const readyAtRef = useRef<number>(Date.now());

  const hideWindow = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide();
    } catch {
      await api.closeWindowByLabel("clipboard").catch(() => {});
    }
  }, []);

  const fetchItems = useCallback(async () => {
    if (!isTauri()) return;
    try {
      const rows = await api.listClipboard({
        query: query.trim() || undefined,
        kind: tab !== "all" && tab !== "pinned" ? tab : undefined,
        pinnedOnly: tab === "pinned",
        limit: 80,
      });
      setItems(rows);
      setSelectedIndex((prev) => (rows.length === 0 ? 0 : Math.min(prev, rows.length - 1)));
    } catch (e) {
      toast(`读取剪贴板失败: ${String(e)}`, "error");
    }
  }, [query, tab, toast]);

  const fetchRef = useRef(fetchItems);
  useEffect(() => {
    fetchRef.current = fetchItems;
  }, [fetchItems]);

  useEffect(() => {
    if (!native) return;
    const timer = window.setTimeout(() => void fetchItems(), query ? 80 : 0);
    return () => window.clearTimeout(timer);
  }, [native, query, tab, fetchItems]);

  const visibleItems = useMemo(() => {
    if (native) return items;
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (tab === "pinned" && !item.pinned) return false;
      if (tab !== "all" && tab !== "pinned" && item.kind !== tab) return false;
      if (!q) return true;
      return (
        item.content.toLowerCase().includes(q) ||
        (item.sourceApp ?? "").toLowerCase().includes(q)
      );
    });
  }, [native, items, query, tab]);

  useEffect(() => {
    setSelectedIndex((prev) =>
      visibleItems.length === 0 ? 0 : Math.min(prev, visibleItems.length - 1),
    );
  }, [visibleItems.length]);

  // Auto-scroll highlighted card into view
  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const el = container.querySelector<HTMLElement>(`[data-clip-idx="${selectedIndex}"]`);
    el?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  // Lazy-load image thumbnails in native mode
  useEffect(() => {
    if (!native) return;
    let cancelled = false;
    for (const item of visibleItems.slice(0, 24)) {
      if (item.kind !== "image" || thumbs[item.id] || loadingThumbsRef.current.has(item.id)) {
        continue;
      }
      loadingThumbsRef.current.add(item.id);
      void api
        .getClipboardImageDataUrl(item.id)
        .then((url) => {
          if (!cancelled && url) {
            setThumbs((prev) => ({ ...prev, [item.id]: url }));
          }
        })
        .catch(() => {})
        .finally(() => {
          loadingThumbsRef.current.delete(item.id);
        });
    }
    return () => {
      cancelled = true;
    };
  }, [native, visibleItems, thumbs]);

  // Focus & Tauri events (disposed-guarded to prevent StrictMode listener leaks)
  useEffect(() => {
    searchRef.current?.focus();
    readyAtRef.current = Date.now();

    const onFocus = () => {
      readyAtRef.current = Date.now();
      searchRef.current?.focus();
    };
    const onBlur = () => {
      if (Date.now() - readyAtRef.current < 160) return;
      void hideWindow();
    };
    window.addEventListener("focus", onFocus);
    window.addEventListener("blur", onBlur);

    let disposed = false;
    const unlisteners: Array<() => void> = [];
    if (isTauri()) {
      void (async () => {
        const { listen } = await import("@tauri-apps/api/event");
        const u1 = await listen("doraemon://clipboard-updated", () => {
          if (!disposed) void fetchRef.current();
        });
        if (disposed) u1();
        else unlisteners.push(u1);

        const u2 = await listen("doraemon://clipboard-window-opened", () => {
          if (disposed) return;
          readyAtRef.current = Date.now();
          setSelectedIndex(0);
          void fetchRef.current();
          window.requestAnimationFrame(() => {
            searchRef.current?.focus();
            searchRef.current?.select();
          });
        });
        if (disposed) u2();
        else unlisteners.push(u2);
      })();
    }

    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      window.removeEventListener("blur", onBlur);
      for (const fn of unlisteners) fn();
    };
  }, [hideWindow]);

  const handleCopyItem = useCallback(
    async (item: ClipboardItem, plainText = false) => {
      try {
        if (isTauri()) {
          await api.copyClipboardItem(item.id, plainText);
          await hideWindow();
        } else {
          await copyText(item.content);
          toast(plainText ? "已复制纯文本" : "已复制到剪贴板", "success");
        }
      } catch (e) {
        toast(`复制失败: ${String(e)}`, "error");
      }
    },
    [hideWindow, toast],
  );

  const handleTogglePin = useCallback(
    async (item: ClipboardItem) => {
      if (!isTauri()) {
        setItems((prev) =>
          prev
            .map((r) => (r.id === item.id ? { ...r, pinned: !r.pinned } : r))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
        );
        return;
      }
      try {
        await api.toggleClipboardPin(item.id);
        await fetchRef.current();
      } catch (e) {
        toast(`置顶失败: ${String(e)}`, "error");
      }
    },
    [toast],
  );

  const handleDelete = useCallback(
    async (item: ClipboardItem) => {
      if (!isTauri()) {
        setItems((prev) => prev.filter((r) => r.id !== item.id));
        return;
      }
      try {
        await api.deleteClipboardItem(item.id);
        await fetchRef.current();
      } catch (e) {
        toast(`删除失败: ${String(e)}`, "error");
      }
    },
    [toast],
  );

  const openFullView = useCallback(async () => {
    if (!isTauri()) return;
    await api.showMainWindow("clipboard").catch(() => {});
    await hideWindow();
  }, [hideWindow]);

  const handleDragMouseDown = useCallback((e: React.MouseEvent<HTMLElement>) => {
    if (!isTauri() || e.button !== 0 || e.detail !== 1) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, textarea, select, a")) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow().startDragging().catch(() => {}),
    );
  }, []);

  // Global keyboard shortcuts inside the popup window
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;

      if (e.key === "Escape") {
        e.preventDefault();
        if (query) {
          setQuery("");
          setSelectedIndex(0);
        } else {
          void hideWindow();
        }
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key >= "1" && e.key <= "9") {
        const idx = Number(e.key) - 1;
        const target = visibleItems[idx];
        if (target) {
          e.preventDefault();
          void handleCopyItem(target, e.shiftKey);
        }
        return;
      }
      if (e.key === "ArrowDown") {
        e.preventDefault();
        setSelectedIndex((prev) =>
          visibleItems.length === 0 ? 0 : Math.min(prev + 1, visibleItems.length - 1),
        );
        return;
      }
      if (e.key === "ArrowUp") {
        e.preventDefault();
        setSelectedIndex((prev) => Math.max(0, prev - 1));
        return;
      }
      const active = visibleItems[selectedIndex];
      if (!active) return;

      if (e.key === "Enter") {
        e.preventDefault();
        void handleCopyItem(active, e.shiftKey);
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "d") {
        e.preventDefault();
        void handleTogglePin(active);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [query, visibleItems, selectedIndex, hideWindow, handleCopyItem, handleTogglePin]);

  const displayShortcut = shortcutHint
    .replaceAll("CmdOrCtrl", "⌘")
    .replaceAll("Cmd", "⌘")
    .replaceAll("Shift", "⇧")
    .replaceAll("Alt", "⌥")
    .replaceAll("Ctrl", "⌃")
    .replaceAll("+", "");

  return (
    <div className="flex h-screen w-screen flex-col bg-transparent p-2.5 select-none">
      <div className="flex h-full min-h-0 w-full flex-col overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-app)] shadow-[0_18px_48px_rgba(0,0,0,0.22)] dark:shadow-[0_20px_56px_rgba(0,0,0,0.62)]">
        {/* Draggable header */}
        <div
          onMouseDown={handleDragMouseDown}
          className="flex shrink-0 cursor-default items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5"
        >
          <div className="flex items-center gap-2">
            <span className="flex h-6 w-6 items-center justify-center rounded-lg bg-[var(--cta-bg)] text-[var(--cta-fg)]">
              <ClipboardList className="h-3.5 w-3.5" />
            </span>
            <span className="text-[13px] font-semibold tracking-[-0.01em] text-[var(--text-primary)]">
              剪贴板
            </span>
            <span className="rounded-full bg-[var(--cindy-surface-chip)] px-2 py-0.5 font-mono text-[10.5px] text-[var(--text-muted)]">
              {visibleItems.length}
            </span>
            {!native && <Badge tone="amber">演示</Badge>}
          </div>
          <div className="flex items-center gap-1">
            {native && (
              <button
                type="button"
                onClick={() => void openFullView()}
                title="在主窗口中打开完整视图"
                className="inline-flex cursor-pointer items-center gap-1 rounded-full px-2 py-1 text-[11px] text-[var(--text-secondary)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
              >
                <Maximize2 className="h-3 w-3" />
                <span>完整视图</span>
              </button>
            )}
            <button
              type="button"
              onClick={() => void hideWindow()}
              title="隐藏 (Esc)"
              className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>

        {/* Search & filter pills */}
        <div className="shrink-0 space-y-2 border-b border-[var(--border-subtle)] px-3.5 py-2.5">
          <div className="relative flex items-center">
            <Search className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => {
                setQuery(e.target.value);
                setSelectedIndex(0);
              }}
              placeholder="搜索剪贴板历史或来源应用…"
              className="h-8 w-full rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] pr-8 pl-8.5 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            {query && (
              <button
                type="button"
                onClick={() => {
                  setQuery("");
                  setSelectedIndex(0);
                  searchRef.current?.focus();
                }}
                className="absolute right-2.5 flex h-4.5 w-4.5 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
          <div className="flex items-center gap-1 overflow-x-auto pb-0.5">
            {FILTER_TABS.map((t) => {
              const active = tab === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => {
                    setTab(t.id);
                    setSelectedIndex(0);
                  }}
                  className={`shrink-0 cursor-pointer rounded-full px-2.5 py-1 text-[11px] font-medium transition ${
                    active
                      ? "bg-[var(--cta-bg)] text-[var(--cta-fg)]"
                      : "bg-[var(--cindy-surface-chip)] text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>
        </div>

        {/* Item cards */}
        <div ref={listRef} className="min-h-0 flex-1 space-y-1.5 overflow-y-auto px-3 py-2.5">
          {visibleItems.length === 0 ? (
            <div className="flex h-full flex-col items-center justify-center text-center text-[12.5px] text-[var(--text-muted)]">
              <ClipboardList className="mb-2 h-6 w-6 opacity-40" />
              <p>{query ? "未找到匹配的剪贴板记录" : "暂无剪贴板记录"}</p>
            </div>
          ) : (
            visibleItems.map((item, idx) => {
              const selected = idx === selectedIndex;
              const kind = KIND_META[item.kind] ?? KIND_META.text;
              const hex = item.kind !== "image" ? detectHex(item.content) : null;
              const thumb = thumbs[item.id];
              return (
                <div
                  key={item.id}
                  data-clip-idx={idx}
                  onMouseEnter={() => setSelectedIndex(idx)}
                  onClick={() => setSelectedIndex(idx)}
                  onDoubleClick={() => void handleCopyItem(item, false)}
                  className={`group rounded-xl border px-3 py-2 transition ${
                    selected
                      ? "border-[var(--cindy-border-strong)] bg-[var(--cindy-surface-selected)]"
                      : "border-[var(--border-color)] bg-[var(--bg-surface)] hover:border-[var(--cindy-border-strong)]"
                  }`}
                >
                  <div className="mb-1 flex items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      {idx < 9 && (
                        <span className="w-3.5 shrink-0 font-mono text-[10.5px] font-semibold text-teal-600 dark:text-teal-400">
                          {idx + 1}
                        </span>
                      )}
                      <Badge tone={kind.tone} className="px-1.5 py-0 text-[10px]">
                        {kind.label}
                      </Badge>
                      {item.sourceApp && (
                        <span className="truncate text-[10.5px] text-[var(--text-secondary)]">
                          {item.sourceApp}
                        </span>
                      )}
                      <span className="shrink-0 text-[10px] text-[var(--text-muted)]">
                        {formatRelativeTime(item.updatedAt)}
                      </span>
                      {item.pinned && (
                        <Pin className="h-3 w-3 shrink-0 fill-amber-500 text-amber-500" />
                      )}
                    </div>
                    <div
                      className={`flex shrink-0 items-center gap-0.5 transition ${
                        selected ? "opacity-100" : "opacity-0 group-hover:opacity-100"
                      }`}
                    >
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleCopyItem(item, false);
                        }}
                        title="复制 (↵)"
                        className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                      >
                        <Copy className="h-3 w-3" />
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleTogglePin(item);
                        }}
                        title={item.pinned ? "取消置顶 (⌘D)" : "置顶 (⌘D)"}
                        className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-amber-500"
                      >
                        {item.pinned ? (
                          <PinOff className="h-3 w-3" />
                        ) : (
                          <Pin className="h-3 w-3" />
                        )}
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDelete(item);
                        }}
                        title="删除"
                        className="flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-secondary)] hover:bg-[var(--bg-surface)] hover:text-rose-500"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  </div>

                  {item.kind === "image" ? (
                    <div className="flex items-center gap-2.5">
                      <div className="bg-checkerboard flex h-14 w-24 shrink-0 items-center justify-center overflow-hidden rounded-lg border border-[var(--border-subtle)]">
                        {thumb ? (
                          <img
                            src={thumb}
                            alt="剪贴板图片"
                            className="h-full w-full object-contain"
                          />
                        ) : (
                          <span className="text-[10px] text-[var(--text-muted)]">图片</span>
                        )}
                      </div>
                      <span className="font-mono text-[11px] text-[var(--text-muted)]">
                        {item.imageWidth && item.imageHeight
                          ? `${item.imageWidth} × ${item.imageHeight} px`
                          : "PNG 图片"}
                      </span>
                    </div>
                  ) : hex ? (
                    <div className="flex items-center gap-2 py-0.5">
                      <span
                        className="h-4 w-4 shrink-0 rounded-md border border-black/10 dark:border-white/15"
                        style={{ backgroundColor: hex }}
                      />
                      <span className="font-mono text-[12px] font-medium text-[var(--text-primary)]">
                        {hex}
                      </span>
                    </div>
                  ) : (
                    <p
                      className={`line-clamp-2 break-all text-[12px] leading-relaxed text-[var(--text-primary)] ${
                        item.kind === "code" || item.kind === "file"
                          ? "rounded-lg bg-[var(--cindy-surface-hover-soft)] px-2 py-1 font-mono text-[11.5px]"
                          : ""
                      }`}
                    >
                      {item.preview || item.content}
                    </p>
                  )}
                </div>
              );
            })
          )}
        </div>

        {/* Footer hints */}
        <div className="flex shrink-0 items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-sidebar)]/60 px-3.5 py-2 text-[10.5px] text-[var(--text-muted)]">
          <span className="truncate">
            ↵ / 双击复制 · ⇧↵ 纯文本 · ⌘1-9 速贴 · ⌘D 置顶
          </span>
          <span className="shrink-0 font-mono">{displayShortcut}</span>
        </div>
      </div>
      <ToastHost />
    </div>
  );
}
