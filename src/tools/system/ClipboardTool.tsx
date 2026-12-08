import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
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
  CLIP_CARD_HEIGHT,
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
import { api, copyImageDataUrl, copyText, isTauri, toAssetUrl } from "@/lib/tauri";
import { registerTauriListeners } from "@/lib/useTauriEvents";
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

const CARD_GAP = 6;
const ROW_STRIDE = CLIP_CARD_HEIGHT + CARD_GAP;
const VIRTUALIZE_THRESHOLD = 36;
const OVERSCAN_COUNT = 8;
const DEFAULT_LIST_VIEWPORT_HEIGHT = 600;
const MAX_IMAGE_CACHE = 24;
const MAX_FULL_CONTENT_CACHE = 16;
const CARD_PREVIEW_CHAR_LIMIT = 400;

function needsFullContent(item: ClipboardItem): boolean {
  return item.kind !== "image" && (item.charCount > 2048 || item.content.length < item.charCount);
}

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

interface ClipboardListCardProps {
  item: ClipboardItem;
  index: number;
  selected: boolean;
  copied: boolean;
  isDark: boolean;
  thumbUrl?: string | null;
  iconUrl?: string | null;
  onSelect: (id: string) => void;
  onCopy: (item: ClipboardItem, plainText?: boolean) => void;
  onTogglePin: (item: ClipboardItem) => void;
  onDelete: (item: ClipboardItem) => void;
}

const ClipboardListCard = memo<ClipboardListCardProps>(function ClipboardListCard({
  item,
  index,
  selected,
  copied,
  isDark,
  thumbUrl,
  iconUrl,
  onSelect,
  onCopy,
  onTogglePin,
  onDelete,
}) {
  const displayKind = inferDisplayKind(item);
  const itemColor =
    displayKind === "color" ? parseColorString(item.content || item.preview) : null;
  const metricLabel = formatItemMetric(item, displayKind);
  const timeLabel = formatCardTimestamp(item.updatedAt || item.createdAt);
  const cardSnippet = (item.preview || item.content).slice(0, CARD_PREVIEW_CHAR_LIMIT);

  return (
    <div
      data-clip-row={item.id}
      role="button"
      tabIndex={0}
      aria-pressed={selected}
      onClick={() => onSelect(item.id)}
      onDoubleClick={() => onCopy(item)}
      onKeyDown={(e) => {
        if (e.nativeEvent.isComposing || e.keyCode === 229) return;
        if (e.key === "Enter") {
          e.preventDefault();
          e.stopPropagation();
          onCopy(item, e.shiftKey);
        }
      }}
      className={`group flex h-[82px] min-h-[82px] max-h-[82px] shrink-0 cursor-pointer items-start gap-2 overflow-hidden rounded-lg border px-2.5 py-2 transition-colors duration-120 select-none ${
        selected
          ? "border-[var(--accent-border)] bg-[var(--bg-selected)] text-[var(--text-primary)]"
          : "border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-primary)] [box-shadow:var(--card-shadow)] hover:border-[var(--border-strong)] hover:bg-[var(--bg-hover-soft)]"
      }`}
    >
      <div className="flex h-[18px] w-5.5 shrink-0 items-center justify-center">
        {index < 9 ? (
          <span className="font-mono text-[12px] leading-none font-semibold tracking-tight text-[var(--accent-text)] tabular-nums">
            {index + 1}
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
                decoding="async"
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
                onCopy(item);
              }}
              className={`inline-flex h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors ${
                copied
                  ? "text-emerald-500"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
              }`}
            >
              {copied ? (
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
                onTogglePin(item);
              }}
              className={`hidden h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-full border-none bg-transparent transition-colors group-hover:inline-flex group-focus-within:inline-flex ${
                item.pinned
                  ? "text-amber-500 hover:bg-[var(--bg-hover)] dark:text-amber-400"
                  : "text-[var(--text-muted)] hover:bg-[var(--bg-hover)] hover:text-amber-500 dark:hover:text-amber-400"
              }`}
            >
              <Star className={`h-[10.5px] w-[10.5px] ${item.pinned ? "fill-amber-400" : ""}`} />
            </button>
            <button
              type="button"
              title="删除 (⌘⌫)"
              aria-label="删除"
              onClick={(e) => {
                e.stopPropagation();
                onDelete(item);
              }}
              className="hidden h-[18px] w-[18px] cursor-pointer items-center justify-center rounded-full border-none bg-transparent text-[var(--text-muted)] transition-colors group-hover:inline-flex group-focus-within:inline-flex hover:bg-rose-500/10 hover:text-rose-500"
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
                  loading="lazy"
                  decoding="async"
                  draggable={false}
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
              <span className="truncate font-medium">{cardSnippet}</span>
            </div>
          ) : displayKind === "code" ? (
            <div className="flex h-full items-center overflow-hidden rounded-md border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 text-[var(--text-primary)]">
              <pre className="m-0 w-full min-w-0 line-clamp-2 overflow-hidden font-mono text-[11px] leading-[1.38] break-words whitespace-pre-wrap">
                {cardSnippet}
              </pre>
            </div>
          ) : (
            <div className="line-clamp-2 text-[12px] leading-[1.42] break-words whitespace-pre-wrap text-[var(--text-secondary)]">
              {cardSnippet}
            </div>
          )}
        </div>
      </div>
    </div>
  );
});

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
  const [fullContentCache, setFullContentCache] = useState<Record<string, string>>({});
  const [loadingFullId, setLoadingFullId] = useState<string | null>(null);
  const [iconCache, setIconCache] = useState<Record<string, string>>({});
  const [imgZoom, setImgZoom] = useState(1);
  const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
  const [selectedTransform, setSelectedTransform] = useState<string>("json-pretty");
  const [draftText, setDraftText] = useState("");
  const [savingEdit, setSavingEdit] = useState(false);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_LIST_VIEWPORT_HEIGHT);

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);
  const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const mountedRef = useRef(true);
  const imageCacheRef = useRef(imageCache);
  imageCacheRef.current = imageCache;
  const fullContentCacheRef = useRef(fullContentCache);
  fullContentCacheRef.current = fullContentCache;
  const iconCacheRef = useRef(iconCache);
  iconCacheRef.current = iconCache;
  const fetchSeqRef = useRef(0);
  const pendingImagesRef = useRef<Set<string>>(new Set());
  const loadingFullRef = useRef<Set<string>>(new Set());
  const requestedBundlesRef = useRef<Set<string>>(new Set());
  const fetchItemsRef = useRef<() => Promise<void>>(async () => {});
  const onKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {});
  const demoMode = !isTauri();

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      if (scrollRafRef.current !== null) cancelAnimationFrame(scrollRafRef.current);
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
    return registerTauriListeners(async (bind) => {
      await bind("doraemon://clipboard-updated", () => {
        void fetchItemsRef.current();
      });
    });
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

  // Measure left list viewport for windowed virtual scrolling
  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const updateHeight = () => {
      if (el.clientHeight > 0) {
        setViewportHeight((prev) => (prev === el.clientHeight ? prev : el.clientHeight));
      }
    };
    updateHeight();
    if (typeof ResizeObserver === "undefined") return;
    const observer = new ResizeObserver(updateHeight);
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  const isVirtualized = visibleItems.length > VIRTUALIZE_THRESHOLD;

  const virtualRange = useMemo(() => {
    if (!isVirtualized || visibleItems.length === 0) {
      return { start: 0, end: visibleItems.length, topSpacer: 0, bottomSpacer: 0 };
    }
    const firstVisible = Math.max(0, Math.floor(Math.max(0, scrollTop) / ROW_STRIDE));
    const lastVisible = Math.min(
      visibleItems.length - 1,
      Math.floor(Math.max(0, scrollTop + viewportHeight) / ROW_STRIDE),
    );
    const start = Math.max(0, firstVisible - OVERSCAN_COUNT);
    const end = Math.min(visibleItems.length, lastVisible + OVERSCAN_COUNT + 1);
    const topSpacer = start > 0 ? Math.max(0, start * ROW_STRIDE - CARD_GAP) : 0;
    const bottomSpacer =
      end < visibleItems.length
        ? Math.max(0, (visibleItems.length - end) * ROW_STRIDE - CARD_GAP)
        : 0;
    return { start, end, topSpacer, bottomSpacer };
  }, [isVirtualized, scrollTop, viewportHeight, visibleItems.length]);

  const renderedItems = useMemo(
    () => (isVirtualized ? visibleItems.slice(virtualRange.start, virtualRange.end) : visibleItems),
    [isVirtualized, virtualRange.end, virtualRange.start, visibleItems],
  );

  const handleListScroll = useCallback(() => {
    if (!isVirtualized || !listRef.current) return;
    const nextTop = listRef.current.scrollTop;
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const latest = listRef.current?.scrollTop ?? nextTop;
      setScrollTop((prev) => (prev === latest ? prev : latest));
    });
  }, [isVirtualized]);

  const ensureRowVisible = useCallback(
    (index: number) => {
      const container = listRef.current;
      if (!container || index < 0 || index >= visibleItems.length) return;
      const targetTop = index * ROW_STRIDE;
      const targetBottom = targetTop + CLIP_CARD_HEIGHT;
      if (targetTop < container.scrollTop) {
        container.scrollTop = targetTop;
        setScrollTop(targetTop);
      } else if (targetBottom > container.scrollTop + container.clientHeight) {
        const nextTop = Math.max(0, targetBottom - container.clientHeight);
        container.scrollTop = nextTop;
        setScrollTop(nextTop);
      }
    },
    [visibleItems.length],
  );

  useEffect(() => {
    if (visibleItems.length === 0) {
      setSelectedId(null);
      return;
    }
    if (!selectedId || !visibleItems.some((i) => i.id === selectedId)) {
      setSelectedId(visibleItems[0].id);
    }
  }, [selectedId, visibleItems]);

  // Prune fallback image & full-content caches when items disappear
  useEffect(() => {
    const validIds = new Set(items.map((item) => item.id));
    setImageCache((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => validIds.has(id))) return prev;
      const next: Record<string, string> = {};
      for (const id of keys) {
        if (validIds.has(id)) next[id] = prev[id];
      }
      return next;
    });
    setFullContentCache((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => validIds.has(id))) return prev;
      const next: Record<string, string> = {};
      for (const id of keys) {
        if (validIds.has(id)) next[id] = prev[id];
      }
      return next;
    });
  }, [items]);

  const selectedItem = useMemo(
    () => visibleItems.find((i) => i.id === selectedId) ?? null,
    [selectedId, visibleItems],
  );

  const selectedFullContent = useMemo(() => {
    if (!selectedItem) return "";
    return fullContentCache[selectedItem.id] ?? selectedItem.content;
  }, [fullContentCache, selectedItem]);

  const isTextCapable = Boolean(
    selectedItem && selectedItem.kind !== "image" && selectedItem.kind !== "file",
  );

  useEffect(() => {
    setImgZoom(1);
    if (selectedItem) {
      setDraftText(selectedFullContent);
      if (selectedItem.kind === "image" || selectedItem.kind === "file") {
        setInspectorTab("preview");
      }
    }
  }, [selectedFullContent, selectedItem]);

  // Lazy-load full text on demand when selecting a truncated item (>2048 chars)
  useEffect(() => {
    if (demoMode || !selectedItem || !needsFullContent(selectedItem)) {
      setLoadingFullId(null);
      return;
    }
    const id = selectedItem.id;
    if (Object.hasOwn(fullContentCacheRef.current, id)) {
      setLoadingFullId(null);
      return;
    }
    if (loadingFullRef.current.has(id)) {
      setLoadingFullId(id);
      return;
    }
    loadingFullRef.current.add(id);
    setLoadingFullId(id);
    void api
      .getClipboardItem(id)
      .then((full) => {
        if (!mountedRef.current || !full) return;
        setFullContentCache((prev) => {
          const next = { ...prev };
          delete next[id];
          next[id] = full.content;
          const keys = Object.keys(next);
          if (keys.length > MAX_FULL_CONTENT_CACHE) {
            for (const oldKey of keys.slice(0, keys.length - MAX_FULL_CONTENT_CACHE)) {
              delete next[oldKey];
            }
          }
          return next;
        });
      })
      .catch(() => {})
      .finally(() => {
        loadingFullRef.current.delete(id);
        if (mountedRef.current) {
          setLoadingFullId((cur) => (cur === id ? null : cur));
        }
      });
  }, [demoMode, selectedItem]);

  const ensureImageLoaded = useCallback(
    (item: ClipboardItem) => {
      if (
        demoMode ||
        item.imagePath ||
        imageCacheRef.current[item.id] ||
        pendingImagesRef.current.has(item.id)
      ) {
        return;
      }
      const id = item.id;
      pendingImagesRef.current.add(id);
      void api
        .getClipboardImageDataUrl(id)
        .then((url) => {
          if (!mountedRef.current || !url) return;
          setImageCache((prev) => {
            const next = { ...prev };
            delete next[id];
            next[id] = url;
            const keys = Object.keys(next);
            if (keys.length > MAX_IMAGE_CACHE) {
              for (const oldKey of keys.slice(0, keys.length - MAX_IMAGE_CACHE)) {
                delete next[oldKey];
              }
            }
            return next;
          });
        })
        .catch(() => {})
        .finally(() => {
          pendingImagesRef.current.delete(id);
        });
    },
    [demoMode],
  );

  // Only fall back to Base64 IPC when imagePath is missing
  useEffect(() => {
    for (const item of renderedItems) {
      if (item.kind === "image" && !item.imagePath) ensureImageLoaded(item);
    }
  }, [ensureImageLoaded, renderedItems]);

  useEffect(() => {
    if (selectedItem?.kind === "image" && !selectedItem.imagePath) {
      ensureImageLoaded(selectedItem);
    }
  }, [ensureImageLoaded, selectedItem]);

  // Batch-load native macOS source app icons for rendered window with stable per-bundleId dedup
  useEffect(() => {
    if (demoMode) return;
    const missing: string[] = [];
    for (const item of renderedItems) {
      const bid = item.sourceBundle?.trim();
      if (!bid || iconCacheRef.current[bid] || requestedBundlesRef.current.has(bid)) continue;
      requestedBundlesRef.current.add(bid);
      missing.push(bid);
    }
    if (missing.length === 0) return;
    void api
      .getClipboardAppIcons(missing)
      .then((fetched) => {
        if (!mountedRef.current || !fetched) return;
        const entries = Object.entries(fetched).filter(([, u]) => Boolean(u));
        if (entries.length === 0) return;
        setIconCache((prev) => {
          const next = { ...prev };
          for (const [bid, u] of entries) next[bid] = u;
          return next;
        });
      })
      .catch(() => {
        for (const bid of missing) requestedBundlesRef.current.delete(bid);
      });
  }, [demoMode, renderedItems]);

  const resolveItemImageDataUrl = useCallback(
    async (item: ClipboardItem): Promise<string | null> => {
      const cached = imageCacheRef.current[item.id];
      if (cached) return cached;
      if (demoMode) return null;
      try {
        const url = await api.getClipboardImageDataUrl(item.id);
        return url || null;
      } catch (e) {
        toast(`读取原图失败: ${String(e)}`, "error");
        return null;
      }
    },
    [demoMode, toast],
  );

  const handleCopyItem = useCallback(
    async (item: ClipboardItem, plainText = false) => {
      try {
        if (demoMode) {
          if (item.kind === "image") {
            const url = imageCacheRef.current[item.id];
            if (url) await copyImageDataUrl(url);
          } else {
            await copyText(fullContentCacheRef.current[item.id] ?? item.content);
          }
        } else {
          await api.copyClipboardItem(item.id, plainText);
        }
        setCopiedId(item.id);
        toast(plainText ? "已复制纯文本" : "已复制到剪贴板", "success");
        if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
        copiedTimerRef.current = setTimeout(() => {
          copiedTimerRef.current = null;
          setCopiedId((cur) => (cur === item.id ? null : cur));
        }, 1200);
      } catch (e) {
        toast(`复制失败: ${String(e)}`, "error");
      }
    },
    [demoMode, toast],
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
      const cleanupLocalCaches = () => {
        setImageCache((prev) => {
          if (!Object.hasOwn(prev, item.id)) return prev;
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
        setFullContentCache((prev) => {
          if (!Object.hasOwn(prev, item.id)) return prev;
          const next = { ...prev };
          delete next[item.id];
          return next;
        });
      };
      if (demoMode) {
        setItems((prev) => prev.filter((x) => x.id !== item.id));
        cleanupLocalCaches();
        toast("已删除演示记录", "info");
        return;
      }
      try {
        await api.deleteClipboardItem(item.id);
        setItems((prev) => prev.filter((x) => x.id !== item.id));
        cleanupLocalCaches();
        toast("已删除记录", "info");
      } catch (e) {
        toast(`删除失败: ${String(e)}`, "error");
      }
    },
    [demoMode, toast],
  );

  const handleSaveEdit = useCallback(
    async (copyAfter = false) => {
      if (!selectedItem || savingEdit || loadingFullId === selectedItem.id) return;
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
        } else if (draftText !== selectedFullContent) {
          const updated = await api.updateClipboardItemText(selectedItem.id, draftText);
          setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
          setFullContentCache((prev) => ({ ...prev, [updated.id]: draftText }));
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
    [demoMode, draftText, loadingFullId, savingEdit, selectedFullContent, selectedItem, toast],
  );

  const handlePinImage = async (item: ClipboardItem) => {
    const dataUrl = await resolveItemImageDataUrl(item);
    if (!dataUrl) return;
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

  const handleImageHandoff = async (
    item: ClipboardItem,
    target: "screenshot" | "ocr" | "qrcode",
  ) => {
    const dataUrl = await resolveItemImageDataUrl(item);
    if (!dataUrl) return;
    sendHandoff({ target, imageDataUrl: dataUrl });
  };

  onKeyDownRef.current = (e: KeyboardEvent) => {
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
      const nextIdx = Math.min(visibleItems.length - 1, curIdx + 1);
      const next = visibleItems[nextIdx];
      if (next) {
        setSelectedId(next.id);
        ensureRowVisible(nextIdx);
      }
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      const prevIdx = Math.max(0, curIdx <= 0 ? 0 : curIdx - 1);
      const prev = visibleItems[prevIdx];
      if (prev) {
        setSelectedId(prev.id);
        ensureRowVisible(prevIdx);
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

  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyDownRef.current(e);
    window.addEventListener("keydown", listener);
    return () => window.removeEventListener("keydown", listener);
  }, []);

  const selectedImageUrl =
    selectedItem?.kind === "image"
      ? (toAssetUrl(selectedItem.imagePath) ?? imageCache[selectedItem.id])
      : undefined;
  const isLoadingSelectedFull = Boolean(selectedItem && loadingFullId === selectedItem.id);
  const detectedColor =
    selectedItem && selectedItem.kind !== "image" && selectedItem.kind !== "file"
      ? parseColorString(selectedFullContent)
      : null;
  const transformResult = useMemo(() => {
    if (!selectedItem || !isTextCapable || inspectorTab !== "transform") return null;
    return previewTextTransform(selectedFullContent, selectedTransform);
  }, [inspectorTab, isTextCapable, selectedFullContent, selectedItem, selectedTransform]);
  const selectedFilePaths = useMemo(
    () => (selectedItem?.kind === "file" ? splitFilePaths(selectedFullContent) : []),
    [selectedFullContent, selectedItem?.kind],
  );

  const handleSelectRow = useCallback((id: string) => {
    setSelectedId(id);
  }, []);

  const handleCopyRow = useCallback(
    (item: ClipboardItem, plainText?: boolean) => {
      void handleCopyItem(item, plainText);
    },
    [handleCopyItem],
  );

  const handleTogglePinRow = useCallback(
    (item: ClipboardItem) => {
      void handleTogglePin(item);
    },
    [handleTogglePin],
  );

  const handleDeleteRow = useCallback(
    (item: ClipboardItem) => {
      void handleDelete(item);
    },
    [handleDelete],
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

        {/* Compact single-row filter strip: Cindy capsule filters + SearchInput */}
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
                  className={`inline-flex h-7 shrink-0 cursor-pointer items-center justify-center rounded-full border px-3 text-[12px] font-medium whitespace-nowrap transition-colors ${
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

        {/* Master-detail split: left virtualized fixed-height ClipCard list, right PreviewPane */}
        <div className="flex min-h-0 flex-1 flex-col overflow-hidden md:flex-row">
          {/* Left column: vertical fixed-height ClipCard list */}
          <div className="flex min-h-0 flex-col border-b border-[var(--border-color)] bg-[var(--bg-app)] md:w-[320px] md:shrink-0 md:border-r md:border-b-0 lg:w-[380px] xl:w-[420px]">
            <div
              ref={listRef}
              onScroll={handleListScroll}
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
                <>
                  {virtualRange.topSpacer > 0 && (
                    <div
                      aria-hidden="true"
                      style={{ height: virtualRange.topSpacer, flexShrink: 0 }}
                    />
                  )}
                  {renderedItems.map((item, localIdx) => {
                    const absoluteIdx = virtualRange.start + localIdx;
                    const thumbUrl =
                      item.kind === "image"
                        ? (toAssetUrl(item.imagePath) ?? imageCache[item.id] ?? null)
                        : null;
                    const iconUrl = item.sourceBundle
                      ? (iconCache[item.sourceBundle] ?? null)
                      : null;
                    return (
                      <ClipboardListCard
                        key={item.id}
                        item={item}
                        index={absoluteIdx}
                        selected={item.id === selectedId}
                        copied={copiedId === item.id}
                        isDark={isDark}
                        thumbUrl={thumbUrl}
                        iconUrl={iconUrl}
                        onSelect={handleSelectRow}
                        onCopy={handleCopyRow}
                        onTogglePin={handleTogglePinRow}
                        onDelete={handleDeleteRow}
                      />
                    );
                  })}
                  {virtualRange.bottomSpacer > 0 && (
                    <div
                      aria-hidden="true"
                      style={{ height: virtualRange.bottomSpacer, flexShrink: 0 }}
                    />
                  )}
                </>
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
                        className={`inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full transition-colors ${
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
                        className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-rose-500/10 hover:text-rose-500"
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
                                  onClick={() => void handlePinImage(selectedItem)}
                                >
                                  <Pin className="h-3 w-3" />
                                  贴图
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => void handleImageHandoff(selectedItem, "screenshot")}
                                >
                                  标注
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => void handleImageHandoff(selectedItem, "ocr")}
                                >
                                  <ScanText className="h-3 w-3" />
                                  OCR
                                </Button>
                                <Button
                                  size="xs"
                                  variant="secondary"
                                  onClick={() => void handleImageHandoff(selectedItem, "qrcode")}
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
                                loading="lazy"
                                decoding="async"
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
                            {isLoadingSelectedFull ? "正在加载完整内容…" : selectedFullContent}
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
                              className={`cursor-pointer rounded-full border px-3 py-1 text-[11.5px] transition-colors ${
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
                          {isLoadingSelectedFull ? (
                            <div className="text-[12px] text-[var(--text-muted)]">正在加载完整内容…</div>
                          ) : transformResult?.ok ? (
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
                            disabled={!transformResult?.ok || isLoadingSelectedFull}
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
                        disabled={isLoadingSelectedFull}
                        onChange={(e) => setDraftText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                          if ((e.metaKey || e.ctrlKey) && e.key === "Enter") {
                            e.preventDefault();
                            void handleSaveEdit(true);
                          }
                        }}
                        placeholder={isLoadingSelectedFull ? "正在加载完整内容…" : "输入文本内容"}
                        className="w-full flex-1 resize-none rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] leading-[1.55] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none disabled:opacity-60"
                      />
                      <div className="flex shrink-0 items-center justify-between gap-2">
                        <span className="text-[11px] text-[var(--text-muted)]">
                          按 <kbd className="rounded-[6px] border border-[var(--border-color)] bg-[var(--bg-subtle)] px-1.5 py-0.5 font-mono text-[10px]">⌘↵</kbd> 保存并复制修改后的内容
                        </span>
                        <div className="flex items-center gap-2">
                          <Button
                            size="xs"
                            variant="secondary"
                            disabled={savingEdit || isLoadingSelectedFull}
                            onClick={() => void handleSaveEdit(false)}
                          >
                            <Save className="h-3 w-3" />
                            <span>保存修改</span>
                          </Button>
                          <Button
                            size="xs"
                            variant="primary"
                            disabled={savingEdit || isLoadingSelectedFull}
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
                          disabled={isLoadingSelectedFull}
                          onClick={() =>
                            sendHandoff({ target: "json-tool", text: selectedFullContent })
                          }
                        >
                          <Braces className="h-3 w-3" />
                          JSON 工具
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={isLoadingSelectedFull}
                          onClick={() =>
                            sendHandoff({ target: "text-diff", text: selectedFullContent })
                          }
                        >
                          <GitCompareArrows className="h-3 w-3" />
                          文本对比
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={isLoadingSelectedFull}
                          onClick={() =>
                            sendHandoff({ target: "translator", text: selectedFullContent })
                          }
                        >
                          <Languages className="h-3 w-3" />
                          翻译
                        </Button>
                        <Button
                          size="xs"
                          variant="ghost"
                          disabled={isLoadingSelectedFull}
                          onClick={() =>
                            sendHandoff({ target: "sticky-notes", text: selectedFullContent })
                          }
                        >
                          <StickyNote className="h-3 w-3" />
                          便签
                        </Button>
                      </div>
                      <span className="font-mono text-[10.5px] text-[var(--text-muted)] tabular-nums">
                        {selectedItem.sourceApp || "系统剪贴板"} ·{" "}
                        {formatByteMetric(estimateItemByteSize(selectedItem))} ·{" "}
                        {selectedItem.charCount || selectedFullContent.length} 字符 · 已粘贴{" "}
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
