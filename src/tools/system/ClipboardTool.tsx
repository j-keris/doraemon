import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Braces,
  Check,
  Copy,
  Eye,
  FolderOpen,
  GitCompareArrows,
  Inbox,
  Languages,
  Palette,
  PanelTopOpen,
  Pencil,
  Pin,
  QrCode,
  RefreshCw,
  Save,
  ScanText,
  Search,
  Star,
  StickyNote,
  Trash2,
  X,
  Zap,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import { Badge, Button, NativeOnlyNotice, PermissionNotice, ToolShell } from "@/components/ui";
import {
  DEVELOPER_TRANSFORMS,
  KIND_BADGE_STYLES,
  estimateItemByteSize,
  formatByteMetric,
  formatCardTimestamp,
  formatItemMetric,
  inferDisplayKind,
  parseColorString,
  previewTextTransform,
  splitFilePaths,
} from "@/lib/clipboardUtils";
import { api, copyImageDataUrl, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { ClipboardItem } from "@/types/tools";

type FilterTab = "all" | "text" | "image" | "file" | "pinned";
type InspectorTab = "preview" | "transform" | "edit";

interface FilterTabConfig {
  id: FilterTab;
  label: string;
  badgeBgLight: string;
  badgeTextLight: string;
  badgeBgDark: string;
  badgeTextDark: string;
}

const FILTER_TABS: readonly FilterTabConfig[] = [
  {
    id: "all",
    label: "全部",
    badgeBgLight: "#417CDD",
    badgeTextLight: "#FFFFFF",
    badgeBgDark: "#417CDD",
    badgeTextDark: "#FFFFFF",
  },
  {
    id: "text",
    label: "文本",
    badgeBgLight: "rgba(16, 185, 129, 0.14)",
    badgeTextLight: "#047857",
    badgeBgDark: "rgba(16, 185, 129, 0.22)",
    badgeTextDark: "#6EE7B7",
  },
  {
    id: "image",
    label: "图片",
    badgeBgLight: "rgba(245, 158, 11, 0.16)",
    badgeTextLight: "#B45309",
    badgeBgDark: "rgba(245, 158, 11, 0.22)",
    badgeTextDark: "#FCD34D",
  },
  {
    id: "file",
    label: "文件",
    badgeBgLight: "rgba(65, 124, 221, 0.14)",
    badgeTextLight: "#2B59A8",
    badgeBgDark: "rgba(65, 124, 221, 0.24)",
    badgeTextDark: "#7CA8F0",
  },
  {
    id: "pinned",
    label: "收藏",
    badgeBgLight: "rgba(217, 119, 6, 0.14)",
    badgeTextLight: "#92400E",
    badgeBgDark: "rgba(245, 158, 11, 0.20)",
    badgeTextDark: "#FBBF24",
  },
];

function makeDemoImageSvgDataUrl(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#417CDD"/><stop offset="100%" stop-color="#4DAAA0"/></linearGradient></defs><rect width="640" height="360" rx="16" fill="url(#g)"/><text x="48" y="164" fill="white" font-family="-apple-system,sans-serif" font-size="30" font-weight="600">Doraemon Preview Capture</text><text x="48" y="210" fill="rgba(255,255,255,0.8)" font-family="monospace" font-size="18">640 × 360 · 浏览器预览示例图片</text></svg>`;
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svg)}`;
}

function createDemoItems(): ClipboardItem[] {
  const now = Date.now();
  return [
    {
      id: "demo-1",
      kind: "code",
      content: `{"name":"doraemon","version":"0.1.0","tools":29,"features":["clipboard","screenshot","ocr"]}`,
      preview: `{"name":"doraemon","version":"0.1.0","tools":29,"features":["clipboard","screenshot","ocr"]}`,
      sourceApp: "VS Code",
      hash: "d1",
      pinned: true,
      charCount: 92,
      byteSize: 92,
      useCount: 3,
      createdAt: now - 35_000,
      updatedAt: now - 35_000,
    },
    {
      id: "demo-2",
      kind: "text",
      content: "Doraemon 是一款基于 Rust + Tauri v2 的轻量级桌面效率工具箱，内置 29 个离线工具。",
      preview: "Doraemon 是一款基于 Rust + Tauri v2 的轻量级桌面效率工具箱，内置 29 个离线工具。",
      sourceApp: "Notes",
      hash: "d2",
      pinned: false,
      charCount: 49,
      byteSize: 112,
      useCount: 1,
      createdAt: now - 4 * 60_000,
      updatedAt: now - 4 * 60_000,
    },
    {
      id: "demo-3",
      kind: "image",
      content: "",
      preview: "示例截图 640×360",
      imageWidth: 640,
      imageHeight: 360,
      sourceApp: "Screenshot",
      hash: "d3",
      pinned: false,
      charCount: 0,
      byteSize: 48_200,
      useCount: 0,
      createdAt: now - 18 * 60_000,
      updatedAt: now - 18 * 60_000,
    },
    {
      id: "demo-4",
      kind: "text",
      content: "1735689600",
      preview: "1735689600",
      sourceApp: "Terminal",
      hash: "d4",
      pinned: false,
      charCount: 10,
      byteSize: 10,
      useCount: 0,
      createdAt: now - 52 * 60_000,
      updatedAt: now - 52 * 60_000,
    },
    {
      id: "demo-5",
      kind: "text",
      content: "#417CDD",
      preview: "#417CDD",
      sourceApp: "Figma",
      hash: "d5",
      pinned: false,
      charCount: 7,
      byteSize: 7,
      useCount: 2,
      createdAt: now - 2 * 3600_000,
      updatedAt: now - 2 * 3600_000,
    },
    {
      id: "demo-6",
      kind: "file",
      content: "/Users/demo/Desktop/release-notes.md\n/Users/demo/Desktop/icon-1024.png",
      preview: "release-notes.md 等 2 个文件",
      sourceApp: "Finder",
      hash: "d6",
      pinned: false,
      charCount: 70,
      byteSize: 70,
      useCount: 0,
      createdAt: now - 5 * 3600_000,
      updatedAt: now - 5 * 3600_000,
    },
  ];
}

export default function ClipboardTool() {
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const toast = useAppStore((s) => s.toast);
  const isDark = useAppStore((s) => s.resolvedTheme === "dark");

  const [items, setItems] = useState<ClipboardItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterTab>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [imageCache, setImageCache] = useState<Record<string, string>>({});
  const [iconCache, setIconCache] = useState<Record<string, string>>({});
  const [imgZoom, setImgZoom] = useState(1);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
  const [selectedTransform, setSelectedTransform] = useState<string>("json-pretty");
  const [draftText, setDraftText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const mountedRef = useRef(true);
  const imageCacheRef = useRef(imageCache);
  imageCacheRef.current = imageCache;
  const iconCacheRef = useRef(iconCache);
  iconCacheRef.current = iconCache;
  const fetchSeqRef = useRef(0);
  const pendingImagesRef = useRef<Set<string>>(new Set());
  const requestedBundlesRef = useRef<Set<string>>(new Set());
  const fetchItemsRef = useRef<() => Promise<void>>(async () => {});
  const demoMode = !isTauri();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const fetchItems = useCallback(async () => {
    if (demoMode) {
      setItems((prev) => (prev.length > 0 ? prev : createDemoItems()));
      setImageCache((prev) =>
        prev["demo-3"] ? prev : { ...prev, "demo-3": makeDemoImageSvgDataUrl() },
      );
      return;
    }
    const seq = ++fetchSeqRef.current;
    setLoading(true);
    try {
      const rows = await api.listClipboard({
        query: query.trim() || undefined,
        kind: filter === "all" || filter === "pinned" ? undefined : filter,
        pinnedOnly: filter === "pinned",
        limit: 200,
      });
      if (seq !== fetchSeqRef.current || !mountedRef.current) return;
      setItems(rows);
    } catch (e) {
      if (seq === fetchSeqRef.current && mountedRef.current) {
        toast(`加载剪贴板历史失败: ${String(e)}`, "error");
      }
    } finally {
      if (seq === fetchSeqRef.current && mountedRef.current) {
        setLoading(false);
      }
    }
  }, [demoMode, filter, query, toast]);

  fetchItemsRef.current = fetchItems;

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchItems();
    }, 80);
    return () => clearTimeout(timer);
  }, [fetchItems]);

  useEffect(() => {
    if (demoMode) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) =>
        listen("doraemon://clipboard-updated", () => {
          if (!disposed) void fetchItemsRef.current();
        }),
      )
      .then((fn) => {
        if (disposed) fn();
        else unlisten = fn;
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [demoMode]);

  const visibleItems = useMemo(() => {
    if (!demoMode) return items;
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === "pinned" && !item.pinned) return false;
      if (filter === "text" && item.kind !== "text" && item.kind !== "code") return false;
      if (filter !== "all" && filter !== "pinned" && filter !== "text" && item.kind !== filter) {
        return false;
      }
      if (!q) return true;
      return (
        item.content.toLowerCase().includes(q) ||
        item.preview.toLowerCase().includes(q) ||
        (item.sourceApp || "").toLowerCase().includes(q)
      );
    });
  }, [demoMode, filter, items, query]);

  useEffect(() => {
    if (visibleItems.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !visibleItems.some((i) => i.id === selectedId)) {
      setSelectedId(visibleItems[0].id);
    }
  }, [selectedId, visibleItems]);

  const selectedItem = useMemo(
    () => visibleItems.find((i) => i.id === selectedId) ?? null,
    [selectedId, visibleItems],
  );

  const isTextCapable = Boolean(
    selectedItem && selectedItem.kind !== "image" && selectedItem.kind !== "file",
  );

  useEffect(() => {
    setImgZoom(1);
    if (selectedItem) {
      setDraftText(selectedItem.content);
      if (selectedItem.kind === "image" || selectedItem.kind === "file") {
        setInspectorTab("preview");
      }
    }
  }, [selectedItem]);

  const ensureImageLoaded = useCallback(
    (id: string) => {
      if (demoMode || imageCacheRef.current[id] || pendingImagesRef.current.has(id)) return;
      pendingImagesRef.current.add(id);
      void api
        .getClipboardImageDataUrl(id)
        .then((url) => {
          if (mountedRef.current && url) {
            setImageCache((prev) => ({ ...prev, [id]: url }));
          }
        })
        .catch(() => {})
        .finally(() => {
          pendingImagesRef.current.delete(id);
        });
    },
    [demoMode],
  );

  useEffect(() => {
    for (const item of visibleItems.slice(0, 24)) {
      if (item.kind === "image") ensureImageLoaded(item.id);
    }
  }, [ensureImageLoaded, visibleItems]);

  useEffect(() => {
    if (selectedItem?.kind === "image") ensureImageLoaded(selectedItem.id);
  }, [ensureImageLoaded, selectedItem]);

  useEffect(() => {
    if (demoMode) return;
    const missing: string[] = [];
    for (const item of visibleItems.slice(0, 64)) {
      const bid = item.sourceBundle?.trim();
      if (!bid || iconCacheRef.current[bid] || requestedBundlesRef.current.has(bid)) continue;
      requestedBundlesRef.current.add(bid);
      missing.push(bid);
    }
    if (missing.length === 0) return;
    let cancelled = false;
    let settled = false;
    const releaseMissing = () => {
      for (const bid of missing) requestedBundlesRef.current.delete(bid);
    };
    void api
      .getClipboardAppIcons(missing)
      .then((fetched) => {
        settled = true;
        if (cancelled) {
          releaseMissing();
          return;
        }
        if (!fetched) return;
        const entries = Object.entries(fetched).filter(([, u]) => Boolean(u));
        if (entries.length === 0) return;
        setIconCache((prev) => {
          const next = { ...prev };
          for (const [bid, u] of entries) next[bid] = u;
          return next;
        });
      })
      .catch(() => {
        settled = true;
        releaseMissing();
      });
    return () => {
      cancelled = true;
      if (!settled) releaseMissing();
    };
  }, [demoMode, visibleItems]);

  const handleCopyItem = useCallback(
    async (item: ClipboardItem, plainText = false) => {
      try {
        if (demoMode) {
          if (item.kind === "image") {
            const url = imageCache[item.id];
            if (url) await copyImageDataUrl(url);
          } else {
            await copyText(item.content);
          }
        } else {
          await api.copyClipboardItem(item.id, plainText);
        }
        setCopiedId(item.id);
        toast(plainText ? "已复制纯文本" : "已复制到剪贴板", "success");
        setTimeout(() => setCopiedId((cur) => (cur === item.id ? null : cur)), 1200);
      } catch (e) {
        toast(`复制失败: ${String(e)}`, "error");
      }
    },
    [demoMode, imageCache, toast],
  );

  const handleTogglePin = useCallback(
    async (item: ClipboardItem) => {
      if (demoMode) {
        setItems((prev) =>
          prev
            .map((x) => (x.id === item.id ? { ...x, pinned: !x.pinned } : x))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
        );
        return;
      }
      try {
        const updated = await api.toggleClipboardPin(item.id);
        setItems((prev) =>
          prev
            .map((x) => (x.id === updated.id ? updated : x))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
        );
      } catch (e) {
        toast(`收藏操作失败: ${String(e)}`, "error");
      }
    },
    [demoMode, toast],
  );

  const handleDelete = useCallback(
    async (item: ClipboardItem) => {
      if (demoMode) {
        setItems((prev) => prev.filter((x) => x.id !== item.id));
        toast("已删除演示记录", "info");
        return;
      }
      try {
        await api.deleteClipboardItem(item.id);
        setItems((prev) => prev.filter((x) => x.id !== item.id));
        toast("已删除记录", "info");
      } catch (e) {
        toast(`删除失败: ${String(e)}`, "error");
      }
    },
    [demoMode, toast],
  );

  const handleSaveEdit = useCallback(
    async (copyAfter = false) => {
      if (!selectedItem || savingEdit) return;
      setSavingEdit(true);
      try {
        if (demoMode) {
          setItems((prev) =>
            prev.map((x) =>
              x.id === selectedItem.id
                ? {
                    ...x,
                    content: draftText,
                    preview: draftText.slice(0, 300),
                    charCount: draftText.length,
                    updatedAt: Date.now(),
                  }
                : x,
            ),
          );
        } else if (draftText !== selectedItem.content) {
          const updated = await api.updateClipboardItemText(selectedItem.id, draftText);
          setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
        }
        if (copyAfter) {
          await copyText(draftText);
          toast("已保存并复制到剪贴板", "success");
        } else {
          toast("已更新文本内容", "success");
        }
      } catch (e) {
        toast(`保存失败: ${e instanceof Error ? e.message : String(e)}`, "error");
      } finally {
        setSavingEdit(false);
      }
    },
    [demoMode, draftText, savingEdit, selectedItem, toast],
  );

  const handlePinImage = async (dataUrl: string) => {
    if (isTauri()) {
      try {
        await api.createPinWindow({ imageDataUrl: dataUrl, title: "剪贴板贴图" });
        toast("已创建悬浮贴图", "success");
      } catch (e) {
        toast(`贴图失败: ${String(e)}`, "error");
      }
    } else {
      sendHandoff({ target: "pin", imageDataUrl: dataUrl });
    }
  };

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      const mod = e.metaKey || e.ctrlKey;
      if (mod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchRef.current?.focus();
        searchRef.current?.select();
        return;
      }
      if (
        target?.tagName === "TEXTAREA" ||
        (target?.tagName === "INPUT" && target !== searchRef.current)
      ) {
        return;
      }
      if (visibleItems.length === 0) return;

      if (mod && !e.altKey && /^[1-9]$/.test(e.key)) {
        const hit = visibleItems[Number(e.key) - 1];
        if (hit) {
          e.preventDefault();
          void handleCopyItem(hit, e.shiftKey);
        }
        return;
      }

      const curIdx = visibleItems.findIndex((x) => x.id === selectedId);
      if (e.key === "ArrowDown") {
        e.preventDefault();
        const next = visibleItems[Math.min(visibleItems.length - 1, curIdx + 1)];
        if (next) {
          setSelectedId(next.id);
          listRef.current
            ?.querySelector<HTMLElement>(`[data-clip-row="${CSS.escape(next.id)}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "ArrowUp") {
        e.preventDefault();
        const prev = visibleItems[Math.max(0, curIdx <= 0 ? 0 : curIdx - 1)];
        if (prev) {
          setSelectedId(prev.id);
          listRef.current
            ?.querySelector<HTMLElement>(`[data-clip-row="${CSS.escape(prev.id)}"]`)
            ?.scrollIntoView({ block: "nearest" });
        }
      } else if (e.key === "Enter" && selectedItem) {
        e.preventDefault();
        void handleCopyItem(selectedItem, e.shiftKey);
      } else if (mod && (e.key.toLowerCase() === "d" || e.key.toLowerCase() === "s") && selectedItem) {
        e.preventDefault();
        void handleTogglePin(selectedItem);
      } else if (
        target !== searchRef.current &&
        mod &&
        (e.key === "Backspace" || e.key === "Delete") &&
        selectedItem
      ) {
        e.preventDefault();
        void handleDelete(selectedItem);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCopyItem, handleDelete, handleTogglePin, selectedId, selectedItem, visibleItems]);

  const selectedImageUrl = selectedItem?.kind === "image" ? imageCache[selectedItem.id] : undefined;
  const detectedColor =
    selectedItem && selectedItem.kind !== "image" && selectedItem.kind !== "file"
      ? parseColorString(selectedItem.content)
      : null;
  const transformResult = useMemo(() => {
    if (!selectedItem || !isTextCapable || inspectorTab !== "transform") return null;
    return previewTextTransform(selectedItem.content, selectedTransform);
  }, [inspectorTab, isTextCapable, selectedItem, selectedTransform]);
  const selectedFilePaths = useMemo(
    () => (selectedItem?.kind === "file" ? splitFilePaths(selectedItem.content) : []),
    [selectedItem],
  );

  return (
    <ToolShell
      title="剪贴板历史"
      description="自动记录文本、链接、颜色、图片与文件 · ↑↓ 切换 · ⌘1-9 速复制 · ↵ 复制"
      fullHeight
      flush
      actions={
        <>
          {demoMode && <Badge tone="amber">演示数据</Badge>}
          {isTauri() && (
            <Button
              size="sm"
              variant="secondary"
              onClick={() =>
                void api
                  .toggleClipboardWindow()
                  .catch((e) => toast(`打开浮窗失败: ${String(e)}`, "error"))
              }
            >
              <PanelTopOpen className="h-3.5 w-3.5" />
              弹出浮窗
            </Button>
          )}
          <Button size="sm" variant="secondary" onClick={() => void fetchItems()}>
            <RefreshCw className={`h-3.5 w-3.5 ${loading ? "animate-spin" : ""}`} />
            刷新
          </Button>
        </>
      }
    >
      <div className="clip-dock-shell flex h-full min-h-0 flex-col bg-[var(--bg-app)]">
        {!isTauri() && (
          <div className="shrink-0 px-4 pt-3 [&>div]:mb-0">
            <NativeOnlyNotice message="浏览器预览模式展示示例剪贴板记录，可直接体验搜索、筛选、开发者转换与就地编辑；桌面端支持后台监听、忽略密码管理器与快捷键浮窗自动粘贴。" />
          </div>
        )}
        <PermissionNotice
          kind="accessibility"
          message="未授予 macOS「辅助功能」权限，剪贴板悬浮窗回车自动粘贴将回退为仅复制。"
          className="mx-4 mt-3 shrink-0"
        />

        {/* Compact single-row filter strip: tinted kind pills + capsule search */}
        <div
          className={`flex h-[40px] shrink-0 items-center justify-between gap-3 border-b px-4 select-none ${
            isDark ? "border-white/[0.08]" : "border-black/[0.08]"
          }`}
        >
          <div className="no-scrollbar flex min-w-0 items-center gap-1.5 overflow-x-auto">
            {FILTER_TABS.map((t) => {
              const active = filter === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  onClick={() => setFilter(t.id)}
                  className={`inline-flex h-[22px] shrink-0 cursor-pointer items-center justify-center rounded-full border-none px-2.5 text-[11px] font-semibold whitespace-nowrap transition-all ${
                    active
                      ? isDark
                        ? "shadow-xs ring-1 ring-white/15"
                        : "shadow-xs ring-1 ring-black/10"
                      : "opacity-85 hover:opacity-100"
                  }`}
                  style={{
                    backgroundColor: active
                      ? isDark
                        ? t.badgeBgDark
                        : t.badgeBgLight
                      : isDark
                        ? "rgba(255, 255, 255, 0.06)"
                        : "rgba(0, 0, 0, 0.045)",
                    color: active
                      ? isDark
                        ? t.badgeTextDark
                        : t.badgeTextLight
                      : isDark
                        ? "rgba(255, 255, 255, 0.66)"
                        : "rgba(0, 0, 0, 0.64)",
                  }}
                >
                  {t.label}
                </button>
              );
            })}
          </div>

          <div
            className={`relative flex h-[26px] w-56 max-w-[260px] shrink-0 items-center rounded-full border px-2.5 transition-colors ${
              isDark
                ? "border-white/[0.10] bg-white/[0.05] focus-within:border-[#417CDD] focus-within:bg-white/[0.09]"
                : "border-black/[0.09] bg-black/[0.04] focus-within:border-[#417CDD] focus-within:bg-[#FDFDF8]"
            }`}
          >
            <Search
              className={`mr-1.5 h-3 w-3 shrink-0 ${
                isDark ? "text-white/45" : "text-black/44"
              }`}
            />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索内容或来源应用 (⌘F)…"
              className={`w-full border-none bg-transparent text-[11.5px] outline-none ${
                isDark
                  ? "text-white/92 placeholder:text-white/38"
                  : "text-black/88 placeholder:text-black/42"
              }`}
            />
            {query && (
              <button
                type="button"
                aria-label="清空搜索"
                onClick={() => {
                  setQuery("");
                  searchRef.current?.focus();
                }}
                className={`flex h-3.5 w-3.5 shrink-0 cursor-pointer items-center justify-center rounded-full border-none ${
                  isDark
                    ? "bg-white/15 text-white/70 hover:bg-white/25"
                    : "bg-black/12 text-black/62 hover:bg-black/20"
                }`}
              >
                <X className="h-2.5 w-2.5" />
              </button>
            )}
          </div>
        </div>

        {/* Full-bleed Devoo master-detail split: left fixed-height ClipCard list, right PreviewPane */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden lg:flex-row">
          {/* Left column: borderless vertical fixed-height ClipCard list */}
          <div
            className={`flex min-h-0 flex-col border-b lg:w-[392px] lg:shrink-0 lg:border-r lg:border-b-0 xl:w-[428px] ${
              isDark ? "border-white/[0.08]" : "border-black/[0.08]"
            }`}
          >
            <div
              ref={listRef}
              className="clip-list-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2.5"
            >
            {visibleItems.length === 0 ? (
              <div className="flex h-full min-h-[240px] flex-col items-center justify-center gap-2 text-center">
                <Inbox
                  className={`h-8 w-8 ${isDark ? "text-white/20" : "text-black/22"}`}
                  strokeWidth={1.5}
                />
                <span className={`text-[12.5px] ${isDark ? "text-white/45" : "text-black/52"}`}>
                  {query || filter !== "all"
                    ? "没有匹配的剪贴板记录"
                    : "暂无剪贴板历史，复制任意内容即可自动归档"}
                </span>
              </div>
            ) : (
              visibleItems.map((item, idx) => {
                const selected = item.id === selectedId;
                const displayKind = inferDisplayKind(item);
                const thumbUrl = displayKind === "image" ? imageCache[item.id] : undefined;
                const itemColor =
                  displayKind === "color" ? parseColorString(item.content || item.preview) : null;
                const iconUrl = item.sourceBundle ? iconCache[item.sourceBundle] : undefined;
                const metricLabel = formatItemMetric(item, displayKind);
                const timeLabel = formatCardTimestamp(item.updatedAt || item.createdAt);

                return (
                  <div
                    key={item.id}
                    data-clip-row={item.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    onClick={() => setSelectedId(item.id)}
                    onDoubleClick={() => void handleCopyItem(item)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") {
                        e.preventDefault();
                        e.stopPropagation();
                        void handleCopyItem(item, e.shiftKey);
                      }
                    }}
                    className={`group flex h-[82px] min-h-[82px] max-h-[82px] shrink-0 cursor-pointer items-start gap-2 overflow-hidden rounded-[14px] border px-2.5 py-2 transition-all duration-120 select-none ${
                      isDark
                        ? selected
                          ? "bg-[#272727] border-white/[0.18] text-white/92 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]"
                          : "bg-[#1F1F1F] border-white/[0.08] hover:border-white/[0.16] hover:bg-[#252525] text-white/88"
                        : selected
                          ? "bg-[#FFFFFF] border-black/[0.16] text-black/90 shadow-[0_2px_8px_-3px_rgba(0,0,0,0.08)]"
                          : "bg-[#FDFDF8] border-black/[0.075] hover:border-black/[0.14] hover:bg-[#FAFAF5] text-black/88 shadow-[0_1px_2px_rgba(0,0,0,0.025)]"
                    }`}
                  >
                    <div className="flex h-[18px] w-5.5 shrink-0 items-center justify-center">
                      {idx < 9 ? (
                        <span
                          className={`font-mono text-[12.5px] leading-none font-bold tracking-tight tabular-nums ${
                            isDark ? "text-[#56B3A8]" : "text-[#4DAAA0]"
                          }`}
                        >
                          {idx + 1}
                        </span>
                      ) : (
                        <span
                          className={`h-1.5 w-1.5 rounded-full ${
                            isDark ? "bg-white/22" : "bg-black/20"
                          }`}
                        />
                      )}
                    </div>

                    <div className="flex h-full min-w-0 flex-1 flex-col gap-1 overflow-hidden">
                      <div className="flex h-[18px] shrink-0 items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          {iconUrl ? (
                            <img
                              src={iconUrl}
                              alt=""
                              draggable={false}
                              className="h-3.5 w-3.5 shrink-0 rounded-[3px] object-contain"
                            />
                          ) : (
                            <span
                              className={`inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[3px] text-[8.5px] font-bold ${
                                isDark
                                  ? "bg-white/10 text-white/70"
                                  : "bg-black/[0.07] text-black/72"
                              }`}
                            >
                              {(item.sourceApp || "App").slice(0, 1).toUpperCase()}
                            </span>
                          )}
                          <span
                            className="inline-flex h-[16px] shrink-0 items-center rounded-full px-1.5 text-[10px] leading-none font-semibold"
                            style={{
                              backgroundColor: isDark
                                ? KIND_BADGE_STYLES[displayKind].bgDark
                                : KIND_BADGE_STYLES[displayKind].bgLight,
                              color: isDark
                                ? KIND_BADGE_STYLES[displayKind].textDark
                                : KIND_BADGE_STYLES[displayKind].textLight,
                            }}
                          >
                            {KIND_BADGE_STYLES[displayKind].label}
                          </span>
                          <span
                            className={`truncate text-[10.5px] leading-none tabular-nums ${
                              isDark ? "text-white/44" : "text-black/46"
                            }`}
                          >
                            {metricLabel} · {timeLabel}
                          </span>
                          {item.pinned && (
                            <Star className="h-2.5 w-2.5 shrink-0 fill-amber-400 text-amber-400" />
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            title="复制"
                            aria-label="复制"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCopyItem(item);
                            }}
                            className={`inline-flex h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-[5px] border-none bg-transparent transition-colors ${
                              copiedId === item.id
                                ? "cindy-status-neutral"
                                : isDark
                                  ? "text-white/45 hover:bg-white/10 hover:text-white"
                                  : "text-black/44 hover:bg-black/[0.06] hover:text-black/88"
                            }`}
                          >
                            {copiedId === item.id ? (
                              <Check className="h-2.5 w-2.5" strokeWidth={2.5} />
                            ) : (
                              <Copy className="h-[10.5px] w-[10.5px]" />
                            )}
                          </button>
                          <button
                            type="button"
                            title={item.pinned ? "取消收藏 (⌘D)" : "收藏 (⌘D)"}
                            aria-label={item.pinned ? "取消收藏" : "收藏"}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleTogglePin(item);
                            }}
                            className={`hidden h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-[5px] border-none bg-transparent transition-colors group-hover:inline-flex group-focus-within:inline-flex ${
                              item.pinned
                                ? isDark
                                  ? "text-amber-400 hover:bg-white/10"
                                  : "text-amber-500 hover:bg-black/[0.06]"
                                : isDark
                                  ? "text-white/45 hover:bg-white/10 hover:text-amber-400"
                                  : "text-black/44 hover:bg-black/[0.06] hover:text-amber-600"
                            }`}
                          >
                            <Star
                              className={`h-[10.5px] w-[10.5px] ${item.pinned ? "fill-amber-400" : ""}`}
                            />
                          </button>
                          <button
                            type="button"
                            title="删除 (⌘⌫)"
                            aria-label="删除"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDelete(item);
                            }}
                            className={`hidden h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-[5px] border-none bg-transparent transition-colors group-hover:inline-flex group-focus-within:inline-flex ${
                              isDark
                                ? "text-white/45 hover:bg-white/10 hover:text-white"
                                : "text-black/44 hover:bg-black/[0.06] hover:text-black/88"
                            }`}
                          >
                            <Trash2 className="h-[10.5px] w-[10.5px]" />
                          </button>
                        </div>
                      </div>

                      <div className="min-h-0 flex-1 overflow-hidden">
                        {displayKind === "image" ? (
                          <div
                            className={`flex h-full items-center justify-center overflow-hidden rounded-md border ${
                              isDark
                                ? "border-white/[0.06] bg-black/25"
                                : "border-black/[0.06] bg-black/[0.03]"
                            }`}
                          >
                            {thumbUrl ? (
                              <img
                                src={thumbUrl}
                                alt="剪贴板图片"
                                className="max-h-full max-w-full object-contain"
                              />
                            ) : (
                              <span
                                className={`text-[10.5px] ${
                                  isDark ? "text-white/40" : "text-black/44"
                                }`}
                              >
                                图片缩略图加载中…
                              </span>
                            )}
                          </div>
                        ) : displayKind === "color" && itemColor ? (
                          <div className="flex h-full items-center gap-2">
                            <span
                              className="h-5 w-5 shrink-0 rounded-[5px] border border-black/10 shadow-xs"
                              style={{ backgroundColor: itemColor.colorCss }}
                            />
                            <span className="truncate font-mono text-[11.5px] font-semibold tabular-nums">
                              {itemColor.colorHex}
                            </span>
                          </div>
                        ) : displayKind === "file" ? (
                          <div className="flex h-full items-center gap-1.5 truncate text-[11.5px]">
                            <FolderOpen
                              className={`h-3.5 w-3.5 shrink-0 ${
                                isDark ? "text-[#C4B5FD]" : "text-[#6D28D9]"
                              }`}
                            />
                            <span className="truncate font-medium">
                              {item.preview || item.content}
                            </span>
                          </div>
                        ) : displayKind === "code" ? (
                          <div
                            className={`flex h-full items-center overflow-hidden rounded-md border px-2 ${
                              isDark
                                ? "border-white/[0.06] bg-[#141414] text-emerald-200"
                                : "border-black/[0.06] bg-[#F2F2ED] text-black/85"
                            }`}
                          >
                            <pre className="m-0 w-full min-w-0 line-clamp-2 overflow-hidden font-mono text-[11px] leading-[1.38] break-words whitespace-pre-wrap">
                              {item.content || item.preview}
                            </pre>
                          </div>
                        ) : (
                          <div
                            className={`line-clamp-2 text-[12px] leading-[1.42] break-words whitespace-pre-wrap ${
                              isDark ? "text-white/85" : "text-black/84"
                            }`}
                          >
                            {item.preview || item.content}
                          </div>
                        )}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
            </div>
          </div>

          {/* Right: Devoo-style 3-tab Detail Inspector */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-2.5">
            <div
              className={`flex min-h-0 flex-1 flex-col overflow-hidden rounded-[14px] border ${
                isDark
                  ? "border-white/[0.10] bg-[#1F1F1F]"
                  : "border-black/[0.08] bg-[#FDFDF8] shadow-[0_1px_2px_rgba(0,0,0,0.025)]"
              }`}
            >
            {!selectedItem ? (
              <div
                className={`flex h-full items-center justify-center p-8 text-[13px] ${
                  isDark ? "text-white/45" : "text-black/48"
                }`}
              >
                选择左侧任意一条剪贴板记录查看详情
              </div>
            ) : (
              <>
                {/* Inspector Header: compact single-row Devoo mode tabs + actions */}
                <div
                  className={`flex h-[36px] shrink-0 items-center justify-between gap-2 border-b px-3 ${
                    isDark ? "border-white/[0.08]" : "border-black/[0.06]"
                  }`}
                >
                  <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
                    <button
                      type="button"
                      onClick={() => setInspectorTab("preview")}
                      className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors ${
                        inspectorTab === "preview"
                          ? isDark
                            ? "border-[#417CDD]/45 bg-[#417CDD]/18 text-[#7CA8F0]"
                            : "border-[#417CDD]/32 bg-[#417CDD]/10 text-[#417CDD]"
                          : isDark
                            ? "border-transparent bg-transparent text-white/58 hover:text-white/88"
                            : "border-transparent bg-transparent text-black/58 hover:text-black/88"
                      }`}
                    >
                      <Eye className="h-3 w-3" />
                      <span>完整预览</span>
                    </button>
                    {isTextCapable && (
                      <>
                        <button
                          type="button"
                          onClick={() => setInspectorTab("transform")}
                          className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors ${
                            inspectorTab === "transform"
                              ? isDark
                                ? "border-emerald-500/45 bg-emerald-500/16 text-emerald-400"
                                : "border-emerald-500/32 bg-emerald-500/10 text-emerald-700"
                              : isDark
                                ? "border-transparent bg-transparent text-white/58 hover:text-white/88"
                                : "border-transparent bg-transparent text-black/58 hover:text-black/88"
                          }`}
                        >
                          <Zap className="h-3 w-3" />
                          <span>开发者转换</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setInspectorTab("edit")}
                          className={`inline-flex h-6.5 shrink-0 cursor-pointer items-center gap-1.5 rounded-full border px-2.5 text-[11.5px] font-medium whitespace-nowrap transition-colors ${
                            inspectorTab === "edit"
                              ? isDark
                                ? "border-amber-500/45 bg-amber-500/16 text-amber-400"
                                : "border-amber-500/32 bg-amber-500/10 text-amber-700"
                              : isDark
                                ? "border-transparent bg-transparent text-white/58 hover:text-white/88"
                                : "border-transparent bg-transparent text-black/58 hover:text-black/88"
                          }`}
                        >
                          <Pencil className="h-3 w-3" />
                          <span>就地编辑</span>
                        </button>
                      </>
                    )}
                  </div>

                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      onClick={() => void handleCopyItem(selectedItem, false)}
                      className="inline-flex h-6.5 cursor-pointer items-center gap-1 rounded-full border-none bg-[#417CDD] px-3 text-[11.5px] font-medium whitespace-nowrap text-white transition-colors hover:bg-[#5289E3]"
                    >
                      <Copy className="h-3 w-3" />
                      <span>复制</span>
                    </button>
                    {selectedItem.kind !== "image" && (
                      <button
                        type="button"
                        title="复制为纯文本 (⇧↵)"
                        onClick={() => void handleCopyItem(selectedItem, true)}
                        className={`inline-flex h-6.5 cursor-pointer items-center rounded-full border px-2.5 text-[11px] whitespace-nowrap transition-colors ${
                          isDark
                            ? "border-white/10 bg-white/[0.04] text-white/78 hover:bg-white/[0.08] hover:text-white"
                            : "border-black/10 bg-black/[0.03] text-black/75 hover:bg-black/[0.06] hover:text-black"
                        }`}
                      >
                        纯文本
                      </button>
                    )}
                    <button
                      type="button"
                      title={selectedItem.pinned ? "取消收藏 (⌘D)" : "收藏 (⌘D)"}
                      aria-label={selectedItem.pinned ? "取消收藏" : "收藏"}
                      aria-pressed={selectedItem.pinned}
                      onClick={() => void handleTogglePin(selectedItem)}
                      className={`inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${
                        selectedItem.pinned
                          ? isDark
                            ? "text-amber-400 hover:bg-white/10"
                            : "text-amber-500 hover:bg-black/[0.06]"
                          : isDark
                            ? "text-white/50 hover:bg-white/10 hover:text-amber-400"
                            : "text-black/48 hover:bg-black/[0.06] hover:text-amber-600"
                      }`}
                    >
                      <Star
                        className={`h-3.5 w-3.5 ${selectedItem.pinned ? "fill-amber-400 text-amber-400" : ""}`}
                      />
                    </button>
                    <button
                      type="button"
                      title="删除记录 (⌘⌫)"
                      aria-label="删除记录"
                      onClick={() => void handleDelete(selectedItem)}
                      className={`inline-flex h-6.5 w-6.5 cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${
                        isDark
                          ? "text-white/48 hover:bg-white/10 hover:text-white/92"
                          : "text-black/46 hover:bg-black/[0.06] hover:text-black/88"
                      }`}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>

                {/* Inspector Body */}
                {inspectorTab === "preview" && (
                  <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-auto p-3.5 select-text">
                    {selectedItem.kind === "image" ? (
                      <div className="flex h-full flex-col gap-3">
                        <div className="flex flex-wrap items-center justify-between gap-2 select-none">
                          <div className="flex items-center gap-1.5">
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() => setImgZoom((z) => Math.max(0.25, +(z - 0.25).toFixed(2)))}
                            >
                              <ZoomOut className="h-3 w-3" />
                            </Button>
                            <span className="w-11 text-center font-mono text-[11px] text-[var(--text-secondary)] tabular-nums">
                              {Math.round(imgZoom * 100)}%
                            </span>
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() => setImgZoom((z) => Math.min(3, +(z + 0.25).toFixed(2)))}
                            >
                              <ZoomIn className="h-3 w-3" />
                            </Button>
                          </div>
                          {selectedImageUrl && (
                            <div className="flex flex-wrap items-center gap-1.5">
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => void handlePinImage(selectedImageUrl)}
                              >
                                <Pin className="h-3 w-3" />
                                贴图
                              </Button>
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() =>
                                  sendHandoff({ target: "screenshot", imageDataUrl: selectedImageUrl })
                                }
                              >
                                标注
                              </Button>
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() =>
                                  sendHandoff({ target: "ocr", imageDataUrl: selectedImageUrl })
                                }
                              >
                                <ScanText className="h-3 w-3" />
                                OCR
                              </Button>
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() =>
                                  sendHandoff({ target: "qrcode", imageDataUrl: selectedImageUrl })
                                }
                              >
                                <QrCode className="h-3 w-3" />
                                扫码
                              </Button>
                            </div>
                          )}
                        </div>
                        <div
                          className={`flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-xl border p-4 ${
                            isDark
                              ? "clip-checkerboard-dark border-white/10"
                              : "clip-checkerboard-light border-black/10"
                          }`}
                        >
                          {selectedImageUrl ? (
                            <img
                              src={selectedImageUrl}
                              alt="剪贴板图片详情"
                              style={{ transform: `scale(${imgZoom})`, transformOrigin: "center" }}
                              className="max-h-full max-w-full rounded shadow-sm transition-transform"
                            />
                          ) : (
                            <span className="text-[12px] text-[var(--text-muted)]">加载原图中…</span>
                          )}
                        </div>
                        <div
                          className={`flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums ${
                            isDark ? "text-white/50" : "text-black/52"
                          }`}
                        >
                          <span>
                            尺寸: {selectedItem.imageWidth ?? "?"} × {selectedItem.imageHeight ?? "?"} px
                          </span>
                          <span>大小: {formatByteMetric(estimateItemByteSize(selectedItem))}</span>
                          <span>来源: {selectedItem.sourceApp || "未知应用"}</span>
                        </div>
                      </div>
                    ) : selectedItem.kind === "file" ? (
                      <div className="flex flex-col gap-1.5">
                        {selectedFilePaths.map((p, i) => (
                          <div
                            key={`${p}-${i}`}
                            className={`rounded-lg px-2.5 py-1.5 font-mono text-[11.5px] break-all ${
                              isDark ? "bg-white/[0.04] text-white/85" : "bg-black/[0.03] text-black/82"
                            }`}
                          >
                            {p}
                          </div>
                        ))}
                      </div>
                    ) : (
                      <>
                        {detectedColor && (
                          <div
                            className={`flex items-center justify-between rounded-xl border p-3 select-none ${
                              isDark
                                ? "border-white/[0.08] bg-[#181818]"
                                : "border-black/[0.08] bg-[#FAFAF5]"
                            }`}
                          >
                            <div className="flex items-center gap-3">
                              <span
                                className="h-9 w-9 rounded-lg border border-black/15 shadow-xs"
                                style={{ backgroundColor: detectedColor.colorCss }}
                              />
                              <div>
                                <div className="font-mono text-[13.5px] font-semibold">
                                  {detectedColor.colorHex}
                                </div>
                                <div
                                  className={`text-[11px] ${
                                    isDark ? "text-white/48" : "text-black/48"
                                  }`}
                                >
                                  {detectedColor.colorCss}
                                </div>
                              </div>
                            </div>
                            <Button
                              size="xs"
                              variant="secondary"
                              onClick={() =>
                                sendHandoff({
                                  target: "color-studio",
                                  colorHex: detectedColor.colorHex,
                                })
                              }
                            >
                              <Palette className="h-3 w-3" />
                              发送到颜色工具
                            </Button>
                          </div>
                        )}
                        <pre
                          className={`m-0 flex-1 font-mono text-[12px] leading-[1.6] break-words whitespace-pre-wrap ${
                            isDark ? "text-white/88" : "text-black/86"
                          }`}
                        >
                          {selectedItem.content}
                        </pre>
                      </>
                    )}
                  </div>
                )}

                {inspectorTab === "transform" && isTextCapable && (
                  <div className="flex min-h-0 flex-1 gap-3 p-3">
                    <div className="flex w-44 shrink-0 flex-wrap content-start gap-1 overflow-y-auto pr-1">
                      {DEVELOPER_TRANSFORMS.map((opt) => {
                        const active = selectedTransform === opt.id;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setSelectedTransform(opt.id)}
                            className={`cursor-pointer rounded-full border px-2.5 py-1 text-[11px] transition-colors ${
                              active
                                ? isDark
                                  ? "border-[#417CDD] bg-[#417CDD]/20 font-medium text-[#7CA8F0]"
                                  : "border-[#417CDD]/45 bg-[#417CDD]/12 font-medium text-[#417CDD]"
                                : isDark
                                  ? "border-white/10 bg-white/[0.03] text-white/65 hover:text-white/90"
                                  : "border-black/8 bg-black/[0.025] text-black/68 hover:text-black/90"
                            }`}
                          >
                            {opt.shortLabel}
                          </button>
                        );
                      })}
                    </div>

                    <div className="flex min-w-0 flex-1 flex-col gap-2">
                      <div
                        className={`min-h-0 flex-1 overflow-auto rounded-xl border p-3 select-text ${
                          isDark
                            ? "border-white/[0.08] bg-[#181818]"
                            : "border-black/[0.08] bg-[#FAFAF5]"
                        }`}
                      >
                        {transformResult?.ok ? (
                          <pre
                            className={`m-0 font-mono text-[11.5px] leading-[1.5] break-words whitespace-pre-wrap ${
                              isDark ? "text-emerald-200/95" : "text-emerald-950"
                            }`}
                          >
                            {transformResult.output}
                          </pre>
                        ) : (
                          <div className={`text-[12px] ${isDark ? "text-rose-400" : "text-rose-600"}`}>
                            {transformResult?.error || "无法转换"}
                          </div>
                        )}
                      </div>
                      <div className="flex shrink-0 items-center justify-end gap-2">
                        <button
                          type="button"
                          disabled={!transformResult?.ok}
                          onClick={() => {
                            if (!transformResult?.ok) return;
                            void copyText(transformResult.output)
                              .then(() => toast("转换结果已复制到剪贴板", "success"))
                              .catch((e) => toast(`复制失败: ${String(e)}`, "error"));
                          }}
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border-none bg-[#417CDD] px-3.5 text-[11.5px] font-medium text-white transition-colors hover:bg-[#5289E3] disabled:cursor-default disabled:opacity-40"
                        >
                          <Copy className="h-3 w-3" />
                          <span>复制转换结果</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {inspectorTab === "edit" && isTextCapable && (
                  <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3">
                    <textarea
                      autoFocus
                      value={draftText}
                      onChange={(e) => setDraftText(e.target.value)}
                      onKeyDown={(e) => {
                        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                        if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                          e.preventDefault();
                          void handleSaveEdit(true);
                        }
                      }}
                      placeholder="输入文本内容"
                      className={`w-full flex-1 resize-none rounded-xl border p-3 font-mono text-[12px] leading-[1.55] outline-none ${
                        isDark
                          ? "border-white/[0.10] bg-[#181818] text-white/92 focus:border-[#417CDD]"
                          : "border-black/[0.10] bg-[#FAFAF5] text-black/88 focus:border-[#417CDD]"
                      }`}
                    />
                    <div className="flex shrink-0 items-center justify-between gap-2">
                      <span className={`text-[11px] ${isDark ? "text-white/40" : "text-black/45"}`}>
                        按 ⌘ + Enter 保存并复制修改后的内容
                      </span>
                      <div className="flex items-center gap-2">
                        <button
                          type="button"
                          disabled={savingEdit}
                          onClick={() => void handleSaveEdit(false)}
                          className={`inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border px-3 text-[11.5px] transition-colors disabled:opacity-40 ${
                            isDark
                              ? "border-white/12 bg-white/[0.05] text-white/85 hover:bg-white/10"
                              : "border-black/10 bg-black/[0.04] text-black/82 hover:bg-black/8"
                          }`}
                        >
                          <Save className="h-3 w-3" />
                          <span>保存修改</span>
                        </button>
                        <button
                          type="button"
                          disabled={savingEdit}
                          onClick={() => void handleSaveEdit(true)}
                          className="inline-flex h-7 cursor-pointer items-center gap-1 rounded-full border-none bg-[#417CDD] px-3.5 text-[11.5px] font-medium text-white transition-colors hover:bg-[#5289E3] disabled:opacity-40"
                        >
                          <Copy className="h-3 w-3" />
                          <span>保存并复制 (⌘↵)</span>
                        </button>
                      </div>
                    </div>
                  </div>
                )}

                {/* Footer: metadata + cross-tool handoffs */}
                {selectedItem.kind !== "image" && (
                  <div
                    className={`flex shrink-0 flex-wrap items-center justify-between gap-2 border-t px-3.5 py-2 ${
                      isDark
                        ? "border-white/[0.08] bg-white/[0.02]"
                        : "border-black/[0.06] bg-black/[0.018]"
                    }`}
                  >
                    <div className="flex flex-wrap items-center gap-1">
                      <span
                        className={`mr-1 text-[11px] ${
                          isDark ? "text-white/42" : "text-black/45"
                        }`}
                      >
                        发送到:
                      </span>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          sendHandoff({ target: "json-tool", text: selectedItem.content })
                        }
                      >
                        <Braces className="h-3 w-3" />
                        JSON 工具
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          sendHandoff({ target: "text-diff", text: selectedItem.content })
                        }
                      >
                        <GitCompareArrows className="h-3 w-3" />
                        文本对比
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          sendHandoff({ target: "translator", text: selectedItem.content })
                        }
                      >
                        <Languages className="h-3 w-3" />
                        翻译
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() =>
                          sendHandoff({ target: "sticky-notes", text: selectedItem.content })
                        }
                      >
                        <StickyNote className="h-3 w-3" />
                        便签
                      </Button>
                    </div>
                    <span
                      className={`font-mono text-[10.5px] tabular-nums ${
                        isDark ? "text-white/42" : "text-black/45"
                      }`}
                    >
                      {selectedItem.sourceApp || "系统剪贴板"} ·{" "}
                      {formatByteMetric(estimateItemByteSize(selectedItem))} ·{" "}
                      {selectedItem.charCount || selectedItem.content.length} 字符 · 已粘贴{" "}
                      {selectedItem.useCount ?? 0} 次
                    </span>
                  </div>
                )}
              </>
            )}
            </div>
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
