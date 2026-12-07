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
  Star,
  StickyNote,
  Trash2,
  Zap,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  NativeOnlyNotice,
  PermissionNotice,
  SearchInput,
  SegmentedControl,
  ToolShell,
} from "@/components/ui";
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

const FILTER_TABS: readonly { id: FilterTab; label: string }[] = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "image", label: "图片" },
  { id: "file", label: "文件" },
  { id: "pinned", label: "收藏" },
];

function makeDemoImageSvgDataUrl(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#2563EB"/><stop offset="100%" stop-color="#0EA5E9"/></linearGradient></defs><rect width="640" height="360" rx="16" fill="url(#g)"/><text x="48" y="164" fill="white" font-family="-apple-system,sans-serif" font-size="30" font-weight="600">Doraemon Preview Capture</text><text x="48" y="210" fill="rgba(255,255,255,0.8)" font-family="monospace" font-size="18">640 × 360 · 浏览器预览示例图片</text></svg>`;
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
      content: "#2563EB",
      preview: "#2563EB",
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

        {/* Compact single-row filter strip: soft rounded-lg filters + SearchInput */}
        <div className="flex min-h-[46px] shrink-0 flex-wrap items-center justify-between gap-3 border-b border-[var(--border-color)] bg-[var(--bg-surface)]/70 px-4 py-1.5 select-none">
          <div className="no-scrollbar flex min-w-0 items-center gap-1 overflow-x-auto">
            {FILTER_TABS.map((t) => {
              const active = filter === t.id;
              return (
                <button
                  key={t.id}
                  type="button"
                  aria-pressed={active}
                  onClick={() => setFilter(t.id)}
                  className={`inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-lg border px-2.5 text-[12px] font-medium whitespace-nowrap transition-colors ${
                    active
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "border-transparent bg-transparent text-[var(--text-secondary)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {t.label}
                </button>
              );
            })}
          </div>

          <SearchInput
            inputRef={searchRef}
            value={query}
            onChange={setQuery}
            placeholder="搜索内容或来源应用…"
            shortcutHint="⌘F"
            size="sm"
            className="w-60 max-w-[260px] shrink-0"
          />
        </div>

        {/* Master-detail split: left fixed-height ClipCard list, right PreviewPane */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Left column: vertical fixed-height ClipCard list */}
          <div className="flex min-h-0 flex-col border-b border-[var(--border-color)] bg-[var(--bg-app)] md:w-[320px] md:shrink-0 md:border-r md:border-b-0 lg:w-[380px] xl:w-[420px]">
            <div
              ref={listRef}
              className="clip-list-scroll flex min-h-0 flex-1 flex-col gap-1.5 overflow-y-auto p-2.5"
            >
              {visibleItems.length === 0 ? (
                <EmptyState
                  compact
                  icon={<Inbox className="h-5 w-5" />}
                  title={
                    query || filter !== "all"
                      ? "没有匹配的剪贴板记录"
                      : "暂无剪贴板历史"
                  }
                  description={
                    query || filter !== "all"
                      ? "尝试调整筛选标签或搜索关键字"
                      : "复制任意内容即可自动归档到这里"
                  }
                  className="my-auto border-none bg-transparent"
                />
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
                      className={`group flex h-[82px] min-h-[82px] max-h-[82px] shrink-0 cursor-pointer items-start gap-2 overflow-hidden rounded-lg border px-2.5 py-2 transition-colors duration-120 select-none ${
                        selected
                          ? "border-[var(--accent-border)] bg-[var(--bg-selected)] text-[var(--text-primary)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] [box-shadow:var(--card-shadow)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover-soft)]"
                      }`}
                    >
                      <div className="flex h-[18px] w-5.5 shrink-0 items-center justify-center">
                        {idx < 9 ? (
                          <span className="font-mono text-[12px] leading-none font-semibold tracking-tight text-[var(--accent-text)] tabular-nums">
                            {idx + 1}
                          </span>
                        ) : (
                          <span className="h-1.5 w-1.5 rounded-full bg-[var(--border-strong)]" />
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
                                className="h-3.5 w-3.5 shrink-0 rounded-[4px] object-contain"
                              />
                            ) : (
                              <span className="inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded-[4px] bg-[var(--bg-chip)] text-[8.5px] font-bold text-[var(--text-secondary)]">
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
                            <span className="truncate text-[10.5px] leading-none text-[var(--text-muted)] tabular-nums">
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
                              className={`inline-flex h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-[6px] border-none bg-transparent transition-colors ${
                                copiedId === item.id
                                  ? "text-emerald-500"
                                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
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
                              className={`hidden h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-[6px] border-none bg-transparent transition-colors group-hover:inline-flex group-focus-within:inline-flex ${
                                item.pinned
                                  ? "text-amber-500 hover:bg-[var(--bg-hover)] dark:text-amber-400"
                                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-amber-500 dark:hover:text-amber-400"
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
                              className="hidden h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-[6px] border-none bg-transparent text-[var(--text-muted)] transition-colors group-hover:inline-flex group-focus-within:inline-flex hover:bg-rose-500/10 hover:text-rose-500"
                            >
                              <Trash2 className="h-[10.5px] w-[10.5px]" />
                            </button>
                          </div>
                        </div>

                        <div className="min-h-0 flex-1 overflow-hidden">
                          {displayKind === "image" ? (
                            <div className="flex h-full items-center justify-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)]">
                              {thumbUrl ? (
                                <img
                                  src={thumbUrl}
                                  alt="剪贴板图片"
                                  className="max-h-full max-w-full object-contain"
                                />
                              ) : (
                                <span className="text-[10.5px] text-[var(--text-muted)]">
                                  图片缩略图加载中…
                                </span>
                              )}
                            </div>
                          ) : displayKind === "color" && itemColor ? (
                            <div className="flex h-full items-center gap-2">
                              <span
                                className="h-5 w-5 shrink-0 rounded-[5px] border border-[var(--border-color)] shadow-2xs"
                                style={{ backgroundColor: itemColor.colorCss }}
                              />
                              <span className="truncate font-mono text-[11.5px] font-semibold text-[var(--text-primary)] tabular-nums">
                                {itemColor.colorHex}
                              </span>
                            </div>
                          ) : displayKind === "file" ? (
                            <div className="flex h-full items-center gap-1.5 truncate text-[11.5px] text-[var(--text-primary)]">
                              <FolderOpen className="h-3.5 w-3.5 shrink-0 text-violet-600 dark:text-violet-400" />
                              <span className="truncate font-medium">
                                {item.preview || item.content}
                              </span>
                            </div>
                          ) : displayKind === "code" ? (
                            <div className="flex h-full items-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 text-[var(--text-primary)]">
                              <pre className="m-0 w-full min-w-0 line-clamp-2 overflow-hidden font-mono text-[11px] leading-[1.38] break-words whitespace-pre-wrap">
                                {item.content || item.preview}
                              </pre>
                            </div>
                          ) : (
                            <div className="line-clamp-2 text-[12px] leading-[1.42] break-words whitespace-pre-wrap text-[var(--text-secondary)]">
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

          {/* Right: 3-tab Detail Inspector */}
          <div className="flex min-h-0 flex-1 flex-col overflow-hidden p-2.5">
            <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
              {!selectedItem ? (
                <div className="flex h-full items-center justify-center p-8 text-[13px] text-[var(--text-muted)]">
                  选择左侧任意一条剪贴板记录查看详情
                </div>
              ) : (
                <>
                  {/* Inspector Header: segmented mode tabs + actions */}
                  <div className="flex min-h-[42px] shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3 py-1.5">
                    {isTextCapable ? (
                      <SegmentedControl<InspectorTab>
                        size="xs"
                        ariaLabel="详情面板视图"
                        value={inspectorTab}
                        onChange={setInspectorTab}
                        options={[
                          { value: "preview", label: "完整预览", icon: <Eye className="h-3 w-3" /> },
                          { value: "transform", label: "开发者转换", icon: <Zap className="h-3 w-3" /> },
                          { value: "edit", label: "就地编辑", icon: <Pencil className="h-3 w-3" /> },
                        ]}
                      />
                    ) : (
                      <span className="inline-flex items-center gap-1.5 text-[12px] font-medium text-[var(--text-primary)]">
                        <Eye className="h-3.5 w-3.5 text-[var(--accent)]" />
                        <span>完整预览</span>
                      </span>
                    )}

                    <div className="flex shrink-0 items-center gap-1.5">
                      <Button
                        size="xs"
                        variant="primary"
                        onClick={() => void handleCopyItem(selectedItem, false)}
                      >
                        <Copy className="h-3 w-3" />
                        <span>复制</span>
                      </Button>
                      {selectedItem.kind !== "image" && (
                        <Button
                          size="xs"
                          variant="secondary"
                          title="复制为纯文本 (⇧↵)"
                          onClick={() => void handleCopyItem(selectedItem, true)}
                        >
                          纯文本
                        </Button>
                      )}
                      <button
                        type="button"
                        title={selectedItem.pinned ? "取消收藏 (⌘D)" : "收藏 (⌘D)"}
                        aria-label={selectedItem.pinned ? "取消收藏" : "收藏"}
                        aria-pressed={selectedItem.pinned}
                        onClick={() => void handleTogglePin(selectedItem)}
                        className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg transition-colors ${
                          selectedItem.pinned
                            ? "text-amber-500 hover:bg-[var(--bg-hover)] dark:text-amber-400"
                            : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-amber-500 dark:hover:text-amber-400"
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
                        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-lg text-[var(--text-muted)] transition-colors hover:bg-rose-500/10 hover:text-rose-500"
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
                          <div className="bg-checkerboard flex min-h-0 flex-1 items-center justify-center overflow-auto rounded-xl border border-[var(--border-color)] p-4">
                            {selectedImageUrl ? (
                              <img
                                src={selectedImageUrl}
                                alt="剪贴板图片详情"
                                style={{ transform: `scale(${imgZoom})`, transformOrigin: "center" }}
                                className="max-h-full max-w-full rounded-lg shadow-sm transition-transform"
                              />
                            ) : (
                              <span className="text-[12px] text-[var(--text-muted)]">加载原图中…</span>
                            )}
                          </div>
                          <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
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
                              className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11.5px] break-all text-[var(--text-primary)]"
                            >
                              {p}
                            </div>
                          ))}
                        </div>
                      ) : (
                        <>
                          {detectedColor && (
                            <div className="flex items-center justify-between rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 select-none">
                              <div className="flex items-center gap-3">
                                <span
                                  className="h-9 w-9 rounded-lg border border-[var(--border-color)] shadow-xs"
                                  style={{ backgroundColor: detectedColor.colorCss }}
                                />
                                <div>
                                  <div className="font-mono text-[13.5px] font-semibold text-[var(--text-primary)]">
                                    {detectedColor.colorHex}
                                  </div>
                                  <div className="text-[11px] text-[var(--text-muted)]">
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
                          <pre className="m-0 flex-1 font-mono text-[12px] leading-[1.6] break-words whitespace-pre-wrap text-[var(--text-primary)]">
                            {selectedItem.content}
                          </pre>
                        </>
                      )}
                    </div>
                  )}

                  {inspectorTab === "transform" && isTextCapable && (
                    <div className="flex min-h-0 flex-1 gap-3 p-3.5">
                      <div className="flex w-36 shrink-0 flex-wrap content-start gap-1.5 overflow-y-auto pr-1 lg:w-44">
                        {DEVELOPER_TRANSFORMS.map((opt) => {
                          const active = selectedTransform === opt.id;
                          return (
                            <button
                              key={opt.id}
                              type="button"
                              aria-pressed={active}
                              onClick={() => setSelectedTransform(opt.id)}
                              className={`cursor-pointer rounded-lg border px-2.5 py-1 text-[11.5px] transition-colors ${
                                active
                                  ? "border-[var(--accent-border)] bg-[var(--accent-soft)] font-medium text-[var(--accent-text)]"
                                  : "border-[var(--border-color)] bg-[var(--bg-subtle)]/70 text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                              }`}
                            >
                              {opt.shortLabel}
                            </button>
                          );
                        })}
                      </div>

                      <div className="flex min-w-0 flex-1 flex-col gap-2.5">
                        <div className="min-h-0 flex-1 overflow-auto rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 select-text">
                          {transformResult?.ok ? (
                            <pre className="m-0 font-mono text-[11.5px] leading-[1.55] break-words whitespace-pre-wrap text-emerald-700 dark:text-emerald-300">
                              {transformResult.output}
                            </pre>
                          ) : (
                            <div className="text-[12px] text-rose-600 dark:text-rose-400">
                              {transformResult?.error || "无法转换"}
                            </div>
                          )}
                        </div>
                        <div className="flex shrink-0 items-center justify-end gap-2">
                          <Button
                            size="xs"
                            variant="primary"
                            disabled={!transformResult?.ok}
                            onClick={() => {
                              if (!transformResult?.ok) return;
                              void copyText(transformResult.output)
                                .then(() => toast("转换结果已复制到剪贴板", "success"))
                                .catch((e) => toast(`复制失败: ${String(e)}`, "error"));
                            }}
                          >
                            <Copy className="h-3 w-3" />
                            <span>复制转换结果</span>
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {inspectorTab === "edit" && isTextCapable && (
                    <div className="flex min-h-0 flex-1 flex-col gap-2.5 p-3.5">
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
                        className="w-full flex-1 resize-none rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] leading-[1.55] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
                      />
                      <div className="flex shrink-0 items-center justify-between gap-2">
                        <span className="text-[11px] text-[var(--text-muted)]">
                          按 <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px]">⌘↵</kbd> 保存并复制修改后的内容
                        </span>
                        <div className="flex items-center gap-2">
                          <Button
                            size="xs"
                            variant="secondary"
                            disabled={savingEdit}
                            onClick={() => void handleSaveEdit(false)}
                          >
                            <Save className="h-3 w-3" />
                            <span>保存修改</span>
                          </Button>
                          <Button
                            size="xs"
                            variant="primary"
                            disabled={savingEdit}
                            onClick={() => void handleSaveEdit(true)}
                          >
                            <Copy className="h-3 w-3" />
                            <span>保存并复制 (⌘↵)</span>
                          </Button>
                        </div>
                      </div>
                    </div>
                  )}

                  {/* Footer: metadata + cross-tool handoffs */}
                  {selectedItem.kind !== "image" && (
                    <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2">
                      <div className="flex flex-wrap items-center gap-1">
                        <span className="mr-1 text-[11px] text-[var(--text-muted)]">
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
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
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
