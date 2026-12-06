import React, {
  memo,
  useCallback,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type DragEvent,
  type KeyboardEvent as ReactKeyboardEvent,
  type MouseEvent as ReactMouseEvent,
} from "react";
import {
  AlertTriangle,
  Check,
  Copy,
  Eye,
  FolderOpen,
  Inbox,
  ListOrdered,
  Maximize2,
  Pencil,
  Pin,
  Save,
  Search,
  Send,
  Settings,
  Star,
  Trash2,
  X,
  Zap,
} from "lucide-react";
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
import { api, copyImageDataUrl, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type {
  ClipboardItem,
  ClipboardPasteResult,
  ClipboardWindowOpenedPayload,
} from "@/types/tools";

type FilterKindOption = "all" | "text" | "image" | "file" | "favorite";
type DrawerTabMode = "preview" | "transform" | "edit";
type ToastLevel = "info" | "success" | "warning" | "error";

interface ClipboardToast {
  id: number;
  level: ToastLevel;
  text: string;
}

interface KindTabItem {
  key: FilterKindOption;
  label: string;
  badgeBgLight: string;
  badgeTextLight: string;
  badgeBgDark: string;
  badgeTextDark: string;
}

const KIND_TABS: readonly KindTabItem[] = [
  {
    key: "all",
    label: "全部",
    badgeBgLight: "#417CDD",
    badgeTextLight: "#FFFFFF",
    badgeBgDark: "#417CDD",
    badgeTextDark: "#FFFFFF",
  },
  {
    key: "text",
    label: "文本",
    badgeBgLight: "rgba(16, 185, 129, 0.14)",
    badgeTextLight: "#047857",
    badgeBgDark: "rgba(16, 185, 129, 0.22)",
    badgeTextDark: "#6EE7B7",
  },
  {
    key: "image",
    label: "图片",
    badgeBgLight: "rgba(245, 158, 11, 0.16)",
    badgeTextLight: "#B45309",
    badgeBgDark: "rgba(245, 158, 11, 0.22)",
    badgeTextDark: "#FCD34D",
  },
  {
    key: "file",
    label: "文件",
    badgeBgLight: "rgba(65, 124, 221, 0.14)",
    badgeTextLight: "#2B59A8",
    badgeBgDark: "rgba(65, 124, 221, 0.24)",
    badgeTextDark: "#7CA8F0",
  },
  {
    key: "favorite",
    label: "收藏",
    badgeBgLight: "rgba(217, 119, 6, 0.14)",
    badgeTextLight: "#92400E",
    badgeBgDark: "rgba(245, 158, 11, 0.20)",
    badgeTextDark: "#FBBF24",
  },
];

const VIRTUALIZE_THRESHOLD = 50;
const CARD_GAP = 6;
const OVERSCAN_COUNT = 8;
const DEFAULT_VIEWPORT_HEIGHT = 640;
const MAX_THUMB_CACHE = 80;

const CLIP_MONO_CLASS = "font-mono tabular-nums";

const DEMO_ITEMS: ClipboardItem[] = [
  {
    id: "demo-1",
    kind: "code",
    content: '{"name":"doraemon","version":"0.1.0","shortcut":"CmdOrCtrl+Shift+V"}',
    preview: '{"name":"doraemon","version":"0.1.0","shortcut":"CmdOrCtrl+Shift+V"}',
    sourceApp: "VS Code",
    sourceBundle: "com.microsoft.VSCode",
    hash: "demo-1",
    pinned: true,
    charCount: 68,
    byteSize: 68,
    useCount: 3,
    createdAt: Date.now() - 45_000,
    updatedAt: Date.now() - 45_000,
  },
  {
    id: "demo-2",
    kind: "text",
    content: "Doraemon 快捷剪贴板浮窗：支持 ⌘1-9 速贴、Space 展开预览转换/编辑、⌘K 连续粘贴队列与固定常驻。",
    preview: "Doraemon 快捷剪贴板浮窗：支持 ⌘1-9 速贴、Space 展开预览转换/编辑、⌘K 连续粘贴队列与固定常驻。",
    sourceApp: "Notes",
    sourceBundle: "com.apple.Notes",
    hash: "demo-2",
    pinned: false,
    charCount: 54,
    byteSize: 132,
    useCount: 1,
    createdAt: Date.now() - 5 * 60_000,
    updatedAt: Date.now() - 5 * 60_000,
  },
  {
    id: "demo-3",
    kind: "text",
    content: "#417CDD",
    preview: "#417CDD",
    sourceApp: "Figma",
    sourceBundle: "com.figma.Desktop",
    hash: "demo-3",
    pinned: false,
    charCount: 7,
    byteSize: 7,
    useCount: 0,
    createdAt: Date.now() - 18 * 60_000,
    updatedAt: Date.now() - 18 * 60_000,
  },
  {
    id: "demo-4",
    kind: "file",
    content: "/Users/juanpk/www/doraemon/src-tauri/tauri.conf.json",
    preview: "/Users/juanpk/www/doraemon/src-tauri/tauri.conf.json",
    sourceApp: "Finder",
    sourceBundle: "com.apple.finder",
    hash: "demo-4",
    pinned: false,
    charCount: 52,
    byteSize: 52,
    useCount: 0,
    createdAt: Date.now() - 42 * 60_000,
    updatedAt: Date.now() - 42 * 60_000,
  },
];

function estimateClipCardHeight(_item: ClipboardItem): number {
  return CLIP_CARD_HEIGHT;
}

function findIndexForOffset(offsets: readonly number[], targetOffset: number): number {
  let low = 0;
  let high = Math.max(0, offsets.length - 2);
  while (low < high) {
    const mid = (low + high + 1) >> 1;
    if (offsets[mid] <= targetOffset) low = mid;
    else high = mid - 1;
  }
  return low;
}

function useClipboardVirtualList(items: ClipboardItem[], drawerOpen: boolean) {
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportHeight, setViewportHeight] = useState(DEFAULT_VIEWPORT_HEIGHT);
  const [measuredHeights, setMeasuredHeights] = useState<Map<string, number>>(() => new Map());
  const stripRef = useRef<HTMLDivElement>(null);
  const scrollRafRef = useRef<number | null>(null);

  const isVirtualized = items.length > VIRTUALIZE_THRESHOLD;

  const layout = useMemo(() => {
    const offsets = new Array<number>(items.length + 1);
    offsets[0] = 0;
    for (let i = 0; i < items.length; i += 1) {
      const item = items[i];
      const h = measuredHeights.get(item.id) ?? estimateClipCardHeight(item);
      offsets[i + 1] = offsets[i] + h + CARD_GAP;
    }
    const totalHeight = items.length > 0 ? Math.max(0, offsets[items.length] - CARD_GAP) : 0;
    return { offsets, totalHeight };
  }, [items, measuredHeights]);

  const visibleRange = useMemo(() => {
    if (!isVirtualized || items.length === 0) {
      return { start: 0, end: items.length, topSpacer: 0, bottomSpacer: 0 };
    }
    const { offsets, totalHeight } = layout;
    const firstVisible = findIndexForOffset(offsets, Math.max(0, scrollTop));
    const lastVisible = findIndexForOffset(offsets, Math.max(0, scrollTop + viewportHeight));
    const start = Math.max(0, firstVisible - OVERSCAN_COUNT);
    const end = Math.min(items.length, lastVisible + OVERSCAN_COUNT + 1);
    const topSpacer = start > 0 ? Math.max(0, offsets[start] - CARD_GAP) : 0;
    const bottomSpacer = end < items.length ? Math.max(0, totalHeight - offsets[end]) : 0;
    return { start, end, topSpacer, bottomSpacer };
  }, [isVirtualized, items.length, layout, scrollTop, viewportHeight]);

  useEffect(() => {
    const el = stripRef.current;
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
  }, [drawerOpen]);

  useLayoutEffect(() => {
    if (!isVirtualized || drawerOpen || !stripRef.current) return;
    const cards = stripRef.current.querySelectorAll<HTMLElement>("[data-clip-id]");
    const updates: Array<[string, number]> = [];
    cards.forEach((card) => {
      const id = card.dataset.clipId;
      if (!id) return;
      const measured = Math.round(card.offsetHeight);
      if (measured > 0) updates.push([id, measured]);
    });
    if (updates.length === 0) return;
    setMeasuredHeights((prev) => {
      let changed = false;
      for (const [id, measured] of updates) {
        const existing = prev.get(id);
        if (existing === undefined || Math.abs(existing - measured) > 1) {
          changed = true;
          break;
        }
      }
      if (!changed) return prev;
      const next = new Map(prev);
      for (const [id, measured] of updates) next.set(id, measured);
      return next;
    });
  }, [drawerOpen, isVirtualized, items, visibleRange.end, visibleRange.start]);

  useEffect(() => {
    setMeasuredHeights((prev) => {
      if (items.length === 0) return prev.size === 0 ? prev : new Map();
      if (prev.size <= Math.max(500, items.length * 2)) return prev;
      const validIds = new Set(items.map((item) => item.id));
      const next = new Map<string, number>();
      prev.forEach((height, id) => {
        if (validIds.has(id)) next.set(id, height);
      });
      return next;
    });
  }, [items]);

  useEffect(() => {
    return () => {
      if (scrollRafRef.current !== null && typeof cancelAnimationFrame === "function") {
        cancelAnimationFrame(scrollRafRef.current);
      }
    };
  }, []);

  const resetScroll = useCallback(() => {
    setScrollTop(0);
    if (stripRef.current) stripRef.current.scrollTop = 0;
  }, []);

  const ensureIndexVisible = useCallback(
    (index: number) => {
      const container = stripRef.current;
      if (!container || index < 0 || index >= layout.offsets.length - 1) return;
      const targetTop = layout.offsets[index];
      const targetBottom = layout.offsets[index + 1] - CARD_GAP;
      if (targetTop < container.scrollTop) {
        container.scrollTop = targetTop;
        setScrollTop(targetTop);
      } else if (targetBottom > container.scrollTop + container.clientHeight) {
        const nextTop = Math.max(0, targetBottom - container.clientHeight);
        container.scrollTop = nextTop;
        setScrollTop(nextTop);
      }
    },
    [layout.offsets],
  );

  const handleListScroll = useCallback(() => {
    if (!isVirtualized || !stripRef.current) return;
    const nextScrollTop = stripRef.current.scrollTop;
    if (typeof requestAnimationFrame !== "function") {
      setScrollTop(nextScrollTop);
      return;
    }
    if (scrollRafRef.current !== null) return;
    scrollRafRef.current = requestAnimationFrame(() => {
      scrollRafRef.current = null;
      const latestTop = stripRef.current?.scrollTop ?? nextScrollTop;
      setScrollTop((prev) => (prev === latestTop ? prev : latestTop));
    });
  }, [isVirtualized]);

  const visibleItems = isVirtualized ? items.slice(visibleRange.start, visibleRange.end) : items;

  return {
    stripRef,
    visibleRange,
    visibleItems,
    resetScroll,
    ensureIndexVisible,
    handleListScroll,
  };
}

interface ClipCardProps {
  item: ClipboardItem;
  shortcutSlot: number | null;
  selected: boolean;
  stackOrder: number;
  isDark: boolean;
  sourceIconDataUrl?: string | null;
  thumbDataUrl?: string | null;
  onSelect: (item: ClipboardItem) => void;
  onPaste: (item: ClipboardItem) => void;
  onCopyOnly: (item: ClipboardItem) => void;
  onToggleFavorite: (item: ClipboardItem) => void;
  onOpenPreview: (item: ClipboardItem) => void;
  onDelete: (item: ClipboardItem) => void;
}

const ClipCard = memo<ClipCardProps>(
  ({
    item,
    shortcutSlot,
    selected,
    stackOrder,
    isDark,
    sourceIconDataUrl,
    thumbDataUrl,
    onSelect,
    onPaste,
    onCopyOnly,
    onToggleFavorite,
    onOpenPreview,
    onDelete,
  }) => {
    const [copiedFeedback, setCopiedFeedback] = useState(false);
    const copiedTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);

    useEffect(() => {
      return () => {
        if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      };
    }, []);

    const displayKind = inferDisplayKind(item);
    const kindBadge = KIND_BADGE_STYLES[displayKind];
    const parsedColor = displayKind === "color" ? parseColorString(item.content || item.preview) : null;
    const metricLabel = formatItemMetric(item, displayKind);
    const timeLabel = formatCardTimestamp(item.updatedAt || item.createdAt);
    const deferRendering = shortcutSlot === null;

    const handleDragStart = (e: DragEvent<HTMLDivElement>) => {
      if (item.kind === "image") {
        e.preventDefault();
        return;
      }
      e.dataTransfer.setData("text/plain", item.content || item.preview || "");
      e.dataTransfer.effectAllowed = "copy";
    };

    const handleCopyClick = (e: ReactMouseEvent) => {
      e.stopPropagation();
      onCopyOnly(item);
      setCopiedFeedback(true);
      if (copiedTimerRef.current !== null) clearTimeout(copiedTimerRef.current);
      copiedTimerRef.current = setTimeout(() => {
        copiedTimerRef.current = null;
        setCopiedFeedback(false);
      }, 1200);
    };

    const handleKeyDown = (e: ReactKeyboardEvent<HTMLDivElement>) => {
      if (e.target !== e.currentTarget) return;
      if (e.key === "Enter" || e.key === " ") {
        e.preventDefault();
        onSelect(item);
      }
    };

    return (
      <div
        data-clip-id={item.id}
        role="button"
        tabIndex={0}
        aria-pressed={selected}
        draggable={item.kind !== "image"}
        onDragStart={handleDragStart}
        onClick={() => onSelect(item)}
        onKeyDown={handleKeyDown}
        onDoubleClick={() => onPaste(item)}
        className={`group relative flex h-[82px] min-h-[82px] max-h-[82px] shrink-0 items-start gap-2 w-full overflow-hidden rounded-[14px] px-2.5 py-2 cursor-pointer transition-all duration-120 border select-none focus-visible:outline-2 focus-visible:outline-[#417CDD] ${
          deferRendering ? "[content-visibility:auto] [contain-intrinsic-size:auto_none_auto_82px]" : ""
        } ${
          isDark
            ? selected
              ? "bg-[#272727] border-white/[0.18] text-white/92 shadow-[inset_0_1px_0_rgba(255,255,255,0.05)]"
              : "bg-[#1F1F1F] border-white/[0.08] hover:border-white/[0.16] hover:bg-[#252525] text-white/88"
            : selected
              ? "bg-[#FFFFFF] border-black/[0.16] text-black/90 shadow-[0_2px_8px_-3px_rgba(0,0,0,0.08)]"
              : "bg-[#FDFDF8] border-black/[0.075] hover:border-black/[0.14] hover:bg-[#FAFAF5] text-black/88 shadow-[0_1px_2px_rgba(0,0,0,0.025)]"
        }`}
      >
        {/* Left shortcut slot (⌘1-⌘9) or paste stack order */}
        <div className="w-5.5 h-[18px] shrink-0 flex items-center justify-center">
          {stackOrder > 0 ? (
            <span className="min-w-[17px] h-[17px] px-1 rounded-full text-[9.5px] font-bold bg-emerald-500 text-white flex items-center justify-center font-mono">
              #{stackOrder}
            </span>
          ) : shortcutSlot !== null ? (
            <span
              className={`text-[12.5px] font-bold font-mono leading-none tracking-tight tabular-nums ${
                isDark ? "text-[#56B3A8]" : "text-[#4DAAA0]"
              }`}
            >
              {shortcutSlot}
            </span>
          ) : (
            <span
              className={`w-1.5 h-1.5 rounded-full ${
                isDark ? "bg-white/22" : "bg-black/20"
              }`}
            />
          )}
        </div>

        {/* Right content column */}
        <div className="flex-1 min-w-0 h-full flex flex-col gap-1 overflow-hidden">
          {/* Compact header row */}
          <div className="flex h-[18px] shrink-0 items-center justify-between gap-1.5">
            <div className="flex items-center gap-1.5 min-w-0">
              {sourceIconDataUrl ? (
                <img
                  src={sourceIconDataUrl}
                  alt=""
                  draggable={false}
                  className="w-3.5 h-3.5 rounded-[3px] shrink-0 object-contain"
                />
              ) : (
                <span
                  className={`w-3.5 h-3.5 rounded-[3px] inline-flex items-center justify-center text-[8.5px] font-bold shrink-0 ${
                    isDark ? "bg-white/10 text-white/70" : "bg-black/[0.07] text-black/72"
                  }`}
                >
                  {(item.sourceApp || "App").slice(0, 1).toUpperCase()}
                </span>
              )}

              <span
                className="inline-flex h-[16px] shrink-0 items-center rounded-full px-1.5 text-[10px] leading-none font-semibold"
                style={{
                  backgroundColor: isDark ? kindBadge.bgDark : kindBadge.bgLight,
                  color: isDark ? kindBadge.textDark : kindBadge.textLight,
                }}
              >
                {kindBadge.label}
              </span>

              <span
                className={`text-[10.5px] leading-none truncate tabular-nums ${isDark ? "text-white/44" : "text-black/46"}`}
              >
                {metricLabel} · {timeLabel}
              </span>

              {item.pinned && (
                <Star
                  className="h-2.5 w-2.5 shrink-0 fill-amber-400 text-amber-400"
                  aria-label="已收藏"
                />
              )}
            </div>

            {/* Action buttons: copy always visible; favorite / preview / delete on hover/focus */}
            <div className="flex items-center gap-0.5 shrink-0">
              <button
                type="button"
                onClick={handleCopyClick}
                title="仅复制 (⌘C)"
                aria-label="仅复制"
                className={`w-[18px] h-[18px] rounded-[5px] inline-flex items-center justify-center cursor-pointer border-none bg-transparent transition-colors focus-visible:outline-2 focus-visible:outline-[#417CDD] ${
                  copiedFeedback
                    ? "cindy-status-neutral"
                    : isDark
                      ? "text-white/45 hover:text-white hover:bg-white/10"
                      : "text-black/44 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                {copiedFeedback ? (
                  <Check className="h-2.5 w-2.5" strokeWidth={2.5} />
                ) : (
                  <Copy className="h-[10.5px] w-[10.5px]" />
                )}
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleFavorite(item);
                }}
                title={item.pinned ? "取消收藏 (⌘D)" : "收藏 (⌘D)"}
                aria-label={item.pinned ? "取消收藏" : "收藏"}
                aria-pressed={item.pinned}
                className={`w-[18px] h-[18px] rounded-[5px] hidden group-hover:inline-flex group-focus-within:inline-flex items-center justify-center cursor-pointer border-none bg-transparent transition-colors focus-visible:outline-2 focus-visible:outline-[#417CDD] ${
                  item.pinned
                    ? isDark
                      ? "text-amber-400 hover:bg-white/10"
                      : "text-amber-500 hover:bg-black/[0.06]"
                    : isDark
                      ? "text-white/45 hover:text-amber-400 hover:bg-white/10"
                      : "text-black/44 hover:text-amber-600 hover:bg-black/[0.06]"
                }`}
              >
                <Star className={`h-[10.5px] w-[10.5px] ${item.pinned ? "fill-amber-400" : ""}`} />
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onOpenPreview(item);
                }}
                title="大窗预览 / 转换 / 编辑 (Space)"
                aria-label="大窗预览"
                className={`w-[18px] h-[18px] rounded-[5px] hidden group-hover:inline-flex group-focus-within:inline-flex items-center justify-center cursor-pointer border-none bg-transparent transition-colors focus-visible:outline-2 focus-visible:outline-[#417CDD] ${
                  isDark
                    ? "text-white/45 hover:text-white hover:bg-white/10"
                    : "text-black/44 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                <Maximize2 className="h-[10.5px] w-[10.5px]" />
              </button>

              <button
                type="button"
                onClick={(e) => {
                  e.stopPropagation();
                  onDelete(item);
                }}
                title="删除记录 (⌘⌫)"
                aria-label="删除记录"
                className={`w-[18px] h-[18px] rounded-[5px] hidden group-hover:inline-flex group-focus-within:inline-flex items-center justify-center cursor-pointer border-none bg-transparent transition-colors focus-visible:outline-2 focus-visible:outline-[#417CDD] ${
                  isDark
                    ? "text-white/45 hover:text-white hover:bg-white/10"
                    : "text-black/44 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                <Trash2 className="h-[10.5px] w-[10.5px]" />
              </button>
            </div>
          </div>

          {/* Fixed-height preview body */}
          <div className="flex-1 min-h-0 w-full overflow-hidden">
            {displayKind === "image" ? (
              <div
                className={`h-full rounded-md overflow-hidden flex items-center justify-center border ${
                  isDark ? "bg-black/25 border-white/[0.06]" : "bg-black/[0.03] border-black/[0.06]"
                }`}
              >
                {thumbDataUrl ? (
                  <img
                    src={thumbDataUrl}
                    alt={item.preview || "图片预览"}
                    draggable={false}
                    className="max-h-full max-w-full object-contain"
                  />
                ) : (
                  <span
                    className={`text-[10.5px] ${isDark ? "text-white/40" : "text-black/44"}`}
                  >
                    图片缩略图加载中…
                  </span>
                )}
              </div>
            ) : displayKind === "color" && parsedColor ? (
              <div className="flex h-full items-center gap-2">
                <div
                  className="w-5 h-5 rounded-[5px] border border-black/10 shadow-xs shrink-0"
                  style={{ backgroundColor: parsedColor.colorCss }}
                />
                <span
                  className={`${CLIP_MONO_CLASS} text-[11.5px] font-semibold truncate ${
                    isDark ? "text-white/90" : "text-black/85"
                  }`}
                >
                  {parsedColor.colorHex}
                </span>
              </div>
            ) : displayKind === "file" ? (
              <div className="flex h-full items-center gap-1.5 text-[11.5px] truncate">
                <FolderOpen
                  className={`shrink-0 h-3.5 w-3.5 ${isDark ? "text-[#C4B5FD]" : "text-[#6D28D9]"}`}
                />
                <span
                  className={`truncate font-medium ${isDark ? "text-white/85" : "text-black/82"}`}
                >
                  {item.preview || item.content}
                </span>
              </div>
            ) : displayKind === "code" ? (
              <div
                className={`flex h-full items-center overflow-hidden rounded-md border px-2 ${
                  isDark
                    ? "bg-[#141414] border-white/[0.06] text-emerald-200"
                    : "bg-[#F2F2ED] border-black/[0.06] text-black/85"
                }`}
              >
                <pre
                  className={`${CLIP_MONO_CLASS} m-0 w-full min-w-0 text-[11px] leading-[1.38] whitespace-pre-wrap break-words line-clamp-2 overflow-hidden`}
                >
                  {item.content || item.preview}
                </pre>
              </div>
            ) : (
              <div
                className={`text-[12px] leading-[1.42] whitespace-pre-wrap break-words line-clamp-2 ${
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
  },
);

ClipCard.displayName = "ClipCard";

interface PreviewPaneProps {
  isDark: boolean;
  item: ClipboardItem;
  imageDataUrl?: string | null;
  initialTab: DrawerTabMode;
  onClose: () => void;
  onCopyTransformed: (output: string) => Promise<void>;
  onPasteTransformed: (output: string) => Promise<void>;
  onSaveEdit: (newText: string) => Promise<void>;
  onPasteEdited: (newText: string) => Promise<void>;
}

const PreviewPane: React.FC<PreviewPaneProps> = ({
  isDark,
  item,
  imageDataUrl,
  initialTab,
  onClose,
  onCopyTransformed,
  onPasteTransformed,
  onSaveEdit,
  onPasteEdited,
}) => {
  const isTextCapable = item.kind !== "image" && item.kind !== "file";
  const [tab, setTab] = useState<DrawerTabMode>(isTextCapable ? initialTab : "preview");
  const [selectedTransform, setSelectedTransform] = useState<string>("json-pretty");
  const [draftText, setDraftText] = useState<string>(item.content);
  const [saving, setSaving] = useState(false);

  useEffect(() => {
    setDraftText(item.content);
    if (!isTextCapable) setTab("preview");
  }, [item.id, item.content, isTextCapable]);

  const fullText = item.content || item.preview || "";
  const byteMetric = formatByteMetric(estimateItemByteSize(item));
  const parsedColor = isTextCapable ? parseColorString(fullText) : null;
  const filePaths = useMemo(
    () => (item.kind === "file" ? splitFilePaths(item.content || item.preview) : []),
    [item.content, item.kind, item.preview],
  );

  const transformResult = useMemo(() => {
    if (tab !== "transform") return null;
    return previewTextTransform(fullText, selectedTransform);
  }, [fullText, selectedTransform, tab]);

  return (
    <div
      className={`mx-3 my-2 rounded-2xl border overflow-hidden flex flex-col flex-1 min-h-0 ${
        isDark
          ? "bg-[#1F1F1F] border-white/[0.10]"
          : "bg-[#FDFDF8] border-black/[0.08] shadow-2xs"
      }`}
    >
      {/* Mode switch bar */}
      <div
        className={`flex h-[36px] items-center justify-between gap-2 px-3 border-b shrink-0 ${
          isDark ? "border-white/[0.08]" : "border-black/[0.06]"
        }`}
      >
        <div className="flex items-center gap-1.5">
          <button
            type="button"
            onClick={() => setTab("preview")}
            className={`inline-flex items-center gap-1.5 h-6.5 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer border transition-colors ${
              tab === "preview"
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
                onClick={() => setTab("transform")}
                className={`inline-flex items-center gap-1.5 h-6.5 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer border transition-colors ${
                  tab === "transform"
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
                onClick={() => setTab("edit")}
                className={`inline-flex items-center gap-1.5 h-6.5 px-2.5 rounded-full text-[11.5px] font-medium cursor-pointer border transition-colors ${
                  tab === "edit"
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

        <div className="flex items-center gap-2.5 min-w-0">
          <span
            className={`${CLIP_MONO_CLASS} truncate text-[11px] ${
              isDark ? "text-white/42" : "text-black/45"
            }`}
          >
            {item.sourceApp || "系统剪贴板"} · {byteMetric} · 已粘贴 {item.useCount ?? 0} 次
          </span>
          <button
            type="button"
            onClick={onClose}
            title="收起预览 (Space / Esc)"
            aria-label="收起预览"
            className={`w-6 h-6 shrink-0 rounded-full inline-flex items-center justify-center cursor-pointer border-none transition-colors ${
              isDark
                ? "bg-white/8 text-white/65 hover:bg-white/15 hover:text-white"
                : "bg-black/6 text-black/60 hover:bg-black/12 hover:text-black"
            }`}
          >
            <X className="h-3 w-3" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="flex-1 min-h-0 overflow-hidden flex">
        {tab === "preview" && (
          <div className="flex-1 p-3 overflow-auto select-text flex flex-col gap-2.5">
            {item.kind === "image" ? (
              <div className="h-full flex items-center justify-center gap-4">
                <div
                  className={`h-full max-w-[70%] rounded-xl overflow-hidden flex items-center justify-center p-1 border ${
                    isDark
                      ? "clip-checkerboard-dark border-white/10"
                      : "clip-checkerboard-light border-black/10"
                  }`}
                >
                  {imageDataUrl ? (
                    <img
                      src={imageDataUrl}
                      alt="剪贴板图片"
                      className="max-h-full max-w-full object-contain"
                    />
                  ) : (
                    <span className={`px-6 text-[12px] ${isDark ? "text-white/45" : "text-black/45"}`}>
                      正在加载原图…
                    </span>
                  )}
                </div>
                <div
                  className={`${CLIP_MONO_CLASS} text-[12px] flex flex-col gap-1 shrink-0 ${
                    isDark ? "text-white/70" : "text-black/72"
                  }`}
                >
                  <div>
                    尺寸: {item.imageWidth || "?"} × {item.imageHeight || "?"} px
                  </div>
                  <div>大小: {byteMetric}</div>
                  <div>来源: {item.sourceApp || "未知应用"}</div>
                </div>
              </div>
            ) : item.kind === "file" ? (
              <div className="flex flex-col gap-1">
                {filePaths.map((p, i) => (
                  <div
                    key={`${p}-${i}`}
                    className={`${CLIP_MONO_CLASS} text-[11.5px] px-2.5 py-1 rounded-lg break-all ${
                      isDark ? "bg-white/[0.04] text-white/85" : "bg-black/[0.03] text-black/82"
                    }`}
                  >
                    {p}
                  </div>
                ))}
              </div>
            ) : (
              <>
                {parsedColor && (
                  <div
                    className={`flex items-center gap-2.5 rounded-xl border px-3 py-2 ${
                      isDark
                        ? "bg-[#181818] border-white/[0.08]"
                        : "bg-[#FAFAF5] border-black/[0.08]"
                    }`}
                  >
                    <span
                      className="h-7 w-7 rounded-lg border border-black/15 shrink-0"
                      style={{ backgroundColor: parsedColor.colorCss }}
                    />
                    <div className={`${CLIP_MONO_CLASS} text-[12px]`}>
                      <div className="font-semibold">{parsedColor.colorHex}</div>
                      <div className={`text-[10.5px] ${isDark ? "text-white/48" : "text-black/48"}`}>
                        {parsedColor.colorCss}
                      </div>
                    </div>
                  </div>
                )}
                <pre
                  className={`${CLIP_MONO_CLASS} m-0 text-[12px] leading-[1.55] whitespace-pre-wrap break-words ${
                    isDark ? "text-white/88" : "text-black/86"
                  }`}
                >
                  {fullText}
                </pre>
              </>
            )}
          </div>
        )}

        {tab === "transform" && (
          <div className="flex-1 min-h-0 flex gap-3 p-2.5">
            <div className="w-44 shrink-0 overflow-y-auto flex flex-wrap content-start gap-1 pr-1">
              {DEVELOPER_TRANSFORMS.map((opt) => {
                const active = selectedTransform === opt.id;
                return (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setSelectedTransform(opt.id)}
                    className={`px-2.5 py-1 rounded-full text-[11px] cursor-pointer border transition-colors ${
                      active
                        ? isDark
                          ? "border-[#417CDD] bg-[#417CDD]/20 text-[#7CA8F0] font-medium"
                          : "border-[#417CDD]/45 bg-[#417CDD]/12 text-[#417CDD] font-medium"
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

            <div className="flex-1 min-w-0 flex flex-col gap-2">
              <div
                className={`flex-1 min-h-0 rounded-xl p-2.5 overflow-auto border select-text ${
                  isDark ? "bg-[#181818] border-white/[0.08]" : "bg-[#FAFAF5] border-black/[0.08]"
                }`}
              >
                {transformResult?.ok ? (
                  <pre
                    className={`${CLIP_MONO_CLASS} m-0 text-[11.5px] leading-[1.5] whitespace-pre-wrap break-words ${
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

              <div className="flex items-center justify-end gap-2 shrink-0">
                <button
                  type="button"
                  disabled={!transformResult?.ok}
                  onClick={() => {
                    if (!transformResult?.ok) return;
                    void onCopyTransformed(transformResult.output);
                  }}
                  className={`inline-flex items-center gap-1 h-7 px-3 rounded-full text-[11.5px] cursor-pointer border transition-colors disabled:opacity-40 disabled:cursor-default ${
                    isDark
                      ? "border-white/12 bg-white/[0.05] text-white/82 hover:bg-white/10"
                      : "border-black/10 bg-black/[0.04] text-black/80 hover:bg-black/8"
                  }`}
                >
                  <Copy className="h-3 w-3" />
                  <span>仅复制结果</span>
                </button>
                <button
                  type="button"
                  disabled={!transformResult?.ok}
                  onClick={() => {
                    if (!transformResult?.ok) return;
                    void onPasteTransformed(transformResult.output);
                  }}
                  className="inline-flex items-center gap-1 h-7 px-3.5 rounded-full text-[11.5px] font-medium cursor-pointer border-none bg-[#417CDD] text-white hover:bg-[#5289E3] disabled:opacity-40 disabled:cursor-default transition-colors"
                >
                  <Send className="h-3 w-3" />
                  <span>转换并粘贴</span>
                </button>
              </div>
            </div>
          </div>
        )}

        {tab === "edit" && (
          <div className="flex-1 min-h-0 flex flex-col gap-2 p-2.5">
            <textarea
              autoFocus
              value={draftText}
              placeholder="输入文本内容"
              onChange={(e) => setDraftText(e.target.value)}
              onKeyDown={(e) => {
                if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                if ((e.metaKey || e.ctrlKey) && e.key === "Enter" && !saving) {
                  e.preventDefault();
                  setSaving(true);
                  void onPasteEdited(draftText).finally(() => setSaving(false));
                }
              }}
              className={`${CLIP_MONO_CLASS} flex-1 w-full resize-none rounded-xl p-2.5 text-[12px] leading-[1.5] outline-none border ${
                isDark
                  ? "bg-[#181818] border-white/[0.10] focus:border-[#417CDD] text-white/92"
                  : "bg-[#FAFAF5] border-black/[0.10] focus:border-[#417CDD] text-black/88"
              }`}
            />
            <div className="flex items-center justify-between gap-2 shrink-0">
              <span className={`text-[11px] truncate ${isDark ? "text-white/40" : "text-black/45"}`}>
                提示: 按 ⌘ + Enter 可直接将修改后的内容粘贴到目标应用
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  disabled={saving}
                  onClick={() => {
                    setSaving(true);
                    void onSaveEdit(draftText).finally(() => setSaving(false));
                  }}
                  className={`inline-flex items-center gap-1 h-7 px-3 rounded-full text-[11.5px] cursor-pointer border transition-colors disabled:opacity-40 ${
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
                  disabled={saving}
                  onClick={() => {
                    setSaving(true);
                    void onPasteEdited(draftText).finally(() => setSaving(false));
                  }}
                  className="inline-flex items-center gap-1 h-7 px-3.5 rounded-full text-[11.5px] font-medium cursor-pointer border-none bg-[#417CDD] text-white hover:bg-[#5289E3] disabled:opacity-40 transition-colors"
                >
                  <Send className="h-3 w-3" />
                  <span>编辑后粘贴 (⌘↵)</span>
                </button>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
};

export default function ClipboardWindow() {
  const isDark = useAppStore((s) => s.resolvedTheme === "dark");
  const native = isTauri();

  const [items, setItems] = useState<ClipboardItem[]>(native ? [] : DEMO_ITEMS);
  const [loading, setLoading] = useState<boolean>(native);
  const [keyword, setKeyword] = useState("");
  const [filterKind, setFilterKind] = useState<FilterKindOption>("all");
  const [selectedItemId, setSelectedItemId] = useState<string | null>(null);
  const [drawerOpen, setDrawerOpen] = useState(false);
  const [drawerTab, setDrawerTab] = useState<DrawerTabMode>("preview");
  const [pasteStackMode, setPasteStackMode] = useState(false);
  const [pasteStackIds, setPasteStackIds] = useState<string[]>([]);
  const [plainTextOnly, setPlainTextOnly] = useState(false);
  const [isPinned, setIsPinned] = useState(false);
  const [accessibilityTrusted, setAccessibilityTrusted] = useState(true);
  const [openAnimKey, setOpenAnimKey] = useState(0);
  const [thumbs, setThumbs] = useState<Record<string, string>>({});
  const [icons, setIcons] = useState<Record<string, string>>({});
  const [toast, setToast] = useState<ClipboardToast | null>(null);

  const panelRef = useRef<HTMLDivElement>(null);
  const searchInputRef = useRef<HTMLInputElement>(null);
  const mountedRef = useRef(true);
  const thumbsRef = useRef(thumbs);
  thumbsRef.current = thumbs;
  const iconsRef = useRef(icons);
  iconsRef.current = icons;
  const loadingThumbsRef = useRef<Set<string>>(new Set());
  const requestedBundlesRef = useRef<Set<string>>(new Set());
  const stackPasteInFlightRef = useRef(false);
  const toastTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const toastSeqRef = useRef(0);
  const querySeqRef = useRef(0);

  const dismissToast = useCallback(() => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    setToast(null);
  }, []);

  const showToast = useCallback((level: ToastLevel, text: string) => {
    if (toastTimerRef.current) {
      clearTimeout(toastTimerRef.current);
      toastTimerRef.current = null;
    }
    const id = ++toastSeqRef.current;
    setToast({ id, level, text });
    const durationMs = level === "error" || level === "warning" ? 3800 : 2400;
    toastTimerRef.current = setTimeout(() => {
      toastTimerRef.current = null;
      setToast((prev) => (prev?.id === id ? null : prev));
    }, durationMs);
  }, []);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (toastTimerRef.current) clearTimeout(toastTimerRef.current);
    };
  }, []);

  useEffect(() => {
    if (openAnimKey === 0) return;
    const el = panelRef.current;
    if (!el) return;
    el.classList.remove("clip-dock-animate");
    void el.offsetWidth;
    el.classList.add("clip-dock-animate");
  }, [openAnimKey]);

  const hidePanel = useCallback(async (restoreFocus = true) => {
    if (!isTauri()) return;
    try {
      await api.hideClipboardWindow(restoreFocus);
    } catch {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().hide().catch(() => {});
    }
  }, []);

  const fetchItems = useCallback(
    async (opts?: { keyword?: string; kind?: FilterKindOption }) => {
      if (!isTauri()) return;
      const q = (opts?.keyword ?? keyword).trim();
      const fk = opts?.kind ?? filterKind;
      const seq = ++querySeqRef.current;
      try {
        const rows = await api.listClipboard({
          query: q || undefined,
          kind: fk === "all" || fk === "favorite" ? undefined : fk,
          pinnedOnly: fk === "favorite",
          limit: 500,
        });
        if (seq !== querySeqRef.current) return;
        setItems(rows);
      } catch (err: unknown) {
        if (seq === querySeqRef.current) {
          showToast("error", `读取剪贴板失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        if (seq === querySeqRef.current) setLoading(false);
      }
    },
    [filterKind, keyword, showToast],
  );

  const fetchRef = useRef(fetchItems);
  fetchRef.current = fetchItems;

  useEffect(() => {
    if (!native) return;
    const timer = window.setTimeout(() => void fetchItems(), keyword ? 65 : 0);
    return () => window.clearTimeout(timer);
  }, [native, keyword, filterKind, fetchItems]);

  // Initial paste permission probe
  useEffect(() => {
    if (!native) return;
    let active = true;
    void api
      .checkClipboardPastePermission({ prompt: false })
      .then((trusted) => {
        if (active) setAccessibilityTrusted(Boolean(trusted));
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [native]);

  const filteredItems = useMemo(() => {
    if (native) return items;
    const q = keyword.trim().toLowerCase();
    return items.filter((item) => {
      if (filterKind === "favorite" && !item.pinned) return false;
      if (filterKind === "text" && item.kind !== "text" && item.kind !== "code") return false;
      if (filterKind === "image" && item.kind !== "image") return false;
      if (filterKind === "file" && item.kind !== "file") return false;
      if (!q) return true;
      return (
        item.content.toLowerCase().includes(q) ||
        item.preview.toLowerCase().includes(q) ||
        (item.sourceApp ?? "").toLowerCase().includes(q)
      );
    });
  }, [filterKind, items, keyword, native]);

  const { stripRef, visibleRange, visibleItems, resetScroll, ensureIndexVisible, handleListScroll } =
    useClipboardVirtualList(filteredItems, drawerOpen);

  const selectedIndex = useMemo(
    () => (selectedItemId ? filteredItems.findIndex((i) => i.id === selectedItemId) : -1),
    [filteredItems, selectedItemId],
  );
  const selectedItem = selectedIndex >= 0 ? (filteredItems[selectedIndex] ?? null) : null;

  // Close drawer cleanly if selected item disappeared
  useEffect(() => {
    if (drawerOpen && !selectedItem) {
      setDrawerOpen(false);
      if (native) void api.setClipboardWindowExpanded(false).catch(() => {});
    }
  }, [drawerOpen, native, selectedItem]);

  // Reset selection & scroll when filters change (matches devoo ClipboardPanel)
  useEffect(() => {
    setSelectedItemId(null);
    resetScroll();
  }, [keyword, filterKind, resetScroll]);

  // Keep selected card in view
  useEffect(() => {
    if (!selectedItem || !stripRef.current) return;
    const el = stripRef.current.querySelector<HTMLElement>(
      `[data-clip-id="${CSS.escape(selectedItem.id)}"]`,
    );
    if (el) {
      el.scrollIntoView({ behavior: "smooth", block: "nearest" });
      return;
    }
    ensureIndexVisible(selectedIndex);
  }, [ensureIndexVisible, selectedIndex, selectedItem, stripRef]);

  // Prune thumbnail cache entries whose items were deleted or are no longer loaded
  useEffect(() => {
    const validIds = new Set(items.map((item) => item.id));
    setThumbs((prev) => {
      const keys = Object.keys(prev);
      if (keys.every((id) => validIds.has(id))) return prev;
      const next: Record<string, string> = {};
      for (const id of keys) {
        if (validIds.has(id)) next[id] = prev[id];
      }
      return next;
    });
  }, [items]);

  // Lazy-load thumbnails for visible image entries + selected preview image
  useEffect(() => {
    if (!native) return;
    const candidates = selectedItem?.kind === "image" ? [selectedItem, ...visibleItems] : visibleItems;
    for (const item of candidates.slice(0, 32)) {
      if (
        item.kind !== "image" ||
        thumbsRef.current[item.id] ||
        loadingThumbsRef.current.has(item.id)
      ) {
        continue;
      }
      loadingThumbsRef.current.add(item.id);
      void api
        .getClipboardImageDataUrl(item.id)
        .then((url) => {
          if (!mountedRef.current || !url) return;
          setThumbs((prev) => {
            const next = { ...prev };
            delete next[item.id];
            next[item.id] = url;
            const keys = Object.keys(next);
            if (keys.length > MAX_THUMB_CACHE) {
              for (const oldKey of keys.slice(0, keys.length - MAX_THUMB_CACHE)) {
                delete next[oldKey];
              }
            }
            return next;
          });
        })
        .catch(() => {})
        .finally(() => {
          loadingThumbsRef.current.delete(item.id);
        });
    }
  }, [native, selectedItem, visibleItems]);

  // Batch-load native macOS source app icons for visible cards
  useEffect(() => {
    if (!native) return;
    const missing: string[] = [];
    for (const item of visibleItems) {
      const bid = item.sourceBundle?.trim();
      if (!bid || iconsRef.current[bid] || requestedBundlesRef.current.has(bid)) continue;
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
        const entries = Object.entries(fetched).filter(([, url]) => Boolean(url));
        if (entries.length === 0) return;
        setIcons((prev) => {
          const next = { ...prev };
          for (const [bid, url] of entries) next[bid] = url;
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
  }, [native, visibleItems]);

  const toggleDrawer = useCallback(
    (nextOpen: boolean, tab: DrawerTabMode = "preview") => {
      setDrawerTab(tab);
      setDrawerOpen(nextOpen);
      if (isTauri()) {
        void api.setClipboardWindowExpanded(nextOpen).catch(() => {});
      }
    },
    [],
  );

  // Tauri window lifecycle & clipboard watcher events (blur auto-hide is owned by Rust system.rs)
  useEffect(() => {
    searchInputRef.current?.focus();
    const onFocus = () => {
      if (!drawerOpenRef.current) searchInputRef.current?.focus();
    };
    window.addEventListener("focus", onFocus);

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

        const u2 = await listen<ClipboardWindowOpenedPayload | number>(
          "doraemon://clipboard-window-opened",
          (event) => {
            if (disposed) return;
            const payload = event.payload;
            if (payload && typeof payload === "object") {
              if (typeof payload.accessibilityTrusted === "boolean") {
                setAccessibilityTrusted(payload.accessibilityTrusted);
              }
              if (typeof payload.pinned === "boolean") {
                setIsPinned(payload.pinned);
              }
            }
            setKeyword("");
            setSelectedItemId(null);
            setDrawerOpen(false);
            dismissToast();
            resetScroll();
            setOpenAnimKey((k) => k + 1);
            void api.setClipboardWindowExpanded(false).catch(() => {});
            void fetchRef.current({ keyword: "" });
            window.requestAnimationFrame(() => {
              searchInputRef.current?.focus();
            });
          },
        );
        if (disposed) u2();
        else unlisteners.push(u2);
      })();
    }

    return () => {
      disposed = true;
      window.removeEventListener("focus", onFocus);
      for (const fn of unlisteners) fn();
    };
  }, [dismissToast, resetScroll]);

  const handlePasteResultFeedback = useCallback(
    (res: ClipboardPasteResult) => {
      if (!res?.success) {
        showToast("error", res?.error || "粘贴失败");
        return;
      }
      if (!res.pasted && res.reason === "accessibility-denied") {
        setAccessibilityTrusted(false);
        showToast(
          "info",
          "已复制，自动粘贴权限尚未生效；若已授权，请完全退出并重新启动 Doraemon",
        );
      } else if (!res.pasted && res.reason === "manual-paste-required") {
        showToast("success", "已复制到系统剪贴板");
      } else if (!res.pasted) {
        showToast(
          "warning",
          res.reason === "no-target-app"
            ? "已复制，但未识别到目标应用。请先聚焦输入框，再用快捷键唤起剪贴板"
            : "已复制，但未能自动粘贴。请回到输入框手动粘贴，或重新唤起面板重试",
        );
      }
    },
    [showToast],
  );

  const handlePasteItem = useCallback(
    async (item: ClipboardItem, mode: "normal" | "plain" = "normal") => {
      const wantPlain = plainTextOnly || mode === "plain";
      try {
        if (isTauri()) {
          const res = await api.pasteClipboardItem({ id: item.id, plainText: wantPlain });
          handlePasteResultFeedback(res);
        } else {
          if (item.kind === "image" && thumbsRef.current[item.id]) {
            await copyImageDataUrl(thumbsRef.current[item.id]);
          } else {
            await copyText(item.content);
          }
          showToast("success", wantPlain ? "已复制纯文本（演示模式）" : "已复制（演示模式）");
        }
      } catch (err: unknown) {
        showToast("error", err instanceof Error ? err.message : "粘贴失败");
      }
    },
    [handlePasteResultFeedback, plainTextOnly, showToast],
  );

  const handleCopyOnly = useCallback(
    async (item: ClipboardItem) => {
      try {
        if (isTauri()) {
          await api.copyClipboardItem(item.id, plainTextOnly);
        } else {
          await copyText(item.content);
        }
        showToast("success", "已复制到系统剪贴板");
      } catch (err: unknown) {
        showToast("error", err instanceof Error ? err.message : "复制失败");
      }
    },
    [plainTextOnly, showToast],
  );

  const pasteStackModeRef = useRef(pasteStackMode);
  const drawerOpenRef = useRef(drawerOpen);
  const selectedItemIdRef = useRef<string | null>(selectedItem?.id ?? null);
  const pasteStackIdsRef = useRef(pasteStackIds);
  const onKeyDownRef = useRef<(e: KeyboardEvent) => void>(() => {});

  useLayoutEffect(() => {
    pasteStackModeRef.current = pasteStackMode;
    drawerOpenRef.current = drawerOpen;
    selectedItemIdRef.current = selectedItem?.id ?? null;
    pasteStackIdsRef.current = pasteStackIds;
  });

  const removeFromPasteStack = useCallback((id: string) => {
    const prev = pasteStackIdsRef.current;
    if (!prev.includes(id)) return;
    const next = prev.filter((x) => x !== id);
    pasteStackIdsRef.current = next;
    setPasteStackIds(next);
    if (next.length === 0 && isTauri()) {
      void api.setClipboardPasteStackActive(false).catch(() => {});
    }
  }, []);

  const handleToggleStackItem = useCallback((id: string) => {
    const prev = pasteStackIdsRef.current;
    const next = prev.includes(id) ? prev.filter((x) => x !== id) : [...prev, id];
    pasteStackIdsRef.current = next;
    setPasteStackIds(next);
    if (isTauri()) {
      void api.setClipboardPasteStackActive(next.length > 0).catch(() => {});
    }
  }, []);

  const handlePasteNextInStack = useCallback(async () => {
    const currentStack = pasteStackIdsRef.current;
    if (currentStack.length === 0 || stackPasteInFlightRef.current) return;
    const [headId, ...rest] = currentStack;
    const hasRemaining = rest.length > 0;
    stackPasteInFlightRef.current = true;
    try {
      if (!isTauri()) {
        const target = items.find((i) => i.id === headId);
        if (target) await copyText(target.content);
        setPasteStackIds(rest);
        pasteStackIdsRef.current = rest;
        if (!hasRemaining) setPasteStackMode(false);
        showToast(
          "info",
          hasRemaining ? `已复制队首，队列剩余 ${rest.length} 条` : "队列粘贴完成",
        );
        return;
      }
      const res = await api.pasteClipboardItem({
        id: headId,
        plainText: plainTextOnly,
        keepPanelOpen: hasRemaining,
      });
      handlePasteResultFeedback(res);
      if (!res?.success || !res?.pasted) {
        void api.setClipboardPasteStackActive(true).catch(() => {});
        return;
      }
      setPasteStackIds((prev) =>
        prev[0] === headId ? prev.slice(1) : prev.filter((id) => id !== headId),
      );
      if (!hasRemaining) {
        setPasteStackMode(false);
        void api.setClipboardPasteStackActive(false).catch(() => {});
      } else {
        void api.setClipboardPasteStackActive(true).catch(() => {});
        showToast("info", `已粘贴，队列剩余 ${rest.length} 条，可继续粘贴`);
      }
    } catch (err: unknown) {
      if (isTauri()) void api.setClipboardPasteStackActive(true).catch(() => {});
      showToast("error", err instanceof Error ? err.message : "队列粘贴失败");
    } finally {
      stackPasteInFlightRef.current = false;
    }
  }, [handlePasteResultFeedback, items, plainTextOnly, showToast]);

  const handleTogglePasteStackMode = useCallback(() => {
    setPasteStackMode((v) => {
      const next = !v;
      if (!next && isTauri()) {
        void api.setClipboardPasteStackActive(false).catch(() => {});
      }
      return next;
    });
  }, []);

  const handleClearPasteStack = useCallback(() => {
    pasteStackIdsRef.current = [];
    setPasteStackIds([]);
    setPasteStackMode(false);
    if (isTauri()) void api.setClipboardPasteStackActive(false).catch(() => {});
  }, []);

  const handleTogglePin = useCallback(async () => {
    const next = !isPinned;
    setIsPinned(next);
    if (isTauri()) {
      await api.setClipboardWindowPinned(next).catch(() => {});
    }
  }, [isPinned]);

  const handleOpenSettings = useCallback(async () => {
    if (!isTauri()) return;
    await api.showMainWindow("settings").catch(() => {});
    await hidePanel(false);
  }, [hidePanel]);

  const handleOpenFullView = useCallback(async () => {
    if (!isTauri()) return;
    await api.showMainWindow("clipboard").catch(() => {});
    await hidePanel(false);
  }, [hidePanel]);

  const handleRequestAccessibility = useCallback(async () => {
    if (!isTauri()) return;
    try {
      await api.openPermissionsPage("accessibility");
      await hidePanel(false);
    } catch (err: unknown) {
      showToast(
        "warning",
        err instanceof Error ? err.message : "无法打开系统权限设置页",
      );
    }
  }, [hidePanel, showToast]);

  const handleToggleFavorite = useCallback(
    (item: ClipboardItem) => {
      if (!isTauri()) {
        setItems((prev) =>
          prev
            .map((r) => (r.id === item.id ? { ...r, pinned: !r.pinned } : r))
            .sort((a, b) => Number(b.pinned) - Number(a.pinned) || b.updatedAt - a.updatedAt),
        );
        return;
      }
      void api
        .toggleClipboardPin(item.id)
        .then(() => fetchRef.current())
        .catch((err: unknown) => {
          showToast("error", err instanceof Error ? err.message : "收藏操作失败");
        });
    },
    [showToast],
  );

  const handleDeleteCard = useCallback(
    (item: ClipboardItem) => {
      removeFromPasteStack(item.id);
      if (!isTauri()) {
        setItems((prev) => prev.filter((r) => r.id !== item.id));
        return;
      }
      void api
        .deleteClipboardItem(item.id)
        .then(() => fetchRef.current())
        .catch((err: unknown) => {
          showToast("error", err instanceof Error ? err.message : "删除失败");
        });
    },
    [removeFromPasteStack, showToast],
  );

  const handleSelectCard = useCallback(
    (item: ClipboardItem) => {
      setSelectedItemId(item.id);
      if (pasteStackModeRef.current) {
        handleToggleStackItem(item.id);
      }
    },
    [handleToggleStackItem],
  );

  const handlePasteCard = useCallback(
    (item: ClipboardItem) => {
      if (pasteStackModeRef.current) return;
      void handlePasteItem(item, "normal");
    },
    [handlePasteItem],
  );

  const handleOpenPreview = useCallback(
    (item: ClipboardItem) => {
      setSelectedItemId(item.id);
      if (drawerOpenRef.current && selectedItemIdRef.current === item.id) {
        toggleDrawer(false);
      } else {
        toggleDrawer(true, "preview");
      }
    },
    [toggleDrawer],
  );

  const handleDragMouseDown = useCallback((e: ReactMouseEvent<HTMLElement>) => {
    if (!isTauri() || e.button !== 0 || e.detail !== 1) return;
    const target = e.target as HTMLElement | null;
    if (target?.closest("button, input, textarea, select, a")) return;
    void import("@tauri-apps/api/window").then(({ getCurrentWindow }) =>
      getCurrentWindow().startDragging().catch(() => {}),
    );
  }, []);

  // Global keyboard interactions inside popup (capture phase, matches devoo ClipboardPanel)
  useLayoutEffect(() => {
    onKeyDownRef.current = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      const target = e.target as HTMLElement | null;
      const isTextArea = target?.tagName === "TEXTAREA";
      const isInput = target?.tagName === "INPUT";
      const isSearchBox = target === searchInputRef.current;

      if (isTextArea || (isInput && !isSearchBox)) {
        if (e.key === "Escape") {
          e.preventDefault();
          toggleDrawer(false);
        }
        return;
      }

      const isMod = e.metaKey || e.ctrlKey;

      if (isMod && e.key.toLowerCase() === "f") {
        e.preventDefault();
        searchInputRef.current?.focus();
        searchInputRef.current?.select();
        return;
      }

      if (isMod && !e.altKey && /^[1-9]$/.test(e.key)) {
        const idx = Number(e.key) - 1;
        const targetItem = filteredItems[idx];
        if (targetItem) {
          e.preventDefault();
          void handlePasteItem(targetItem, plainTextOnly || e.shiftKey ? "plain" : "normal");
        }
        return;
      }

      if (isMod && e.key.toLowerCase() === "k") {
        e.preventDefault();
        handleTogglePasteStackMode();
        return;
      }

      if (e.key === "Escape") {
        e.preventDefault();
        if (drawerOpen) {
          toggleDrawer(false);
        } else if (keyword) {
          setKeyword("");
        } else {
          void hidePanel(true);
        }
        return;
      }

      if (filteredItems.length === 0) return;

      if (
        e.key === "ArrowDown" ||
        (!isSearchBox && e.key === "ArrowRight") ||
        (e.key === "Tab" && !e.shiftKey)
      ) {
        e.preventDefault();
        const nextIndex = Math.min(filteredItems.length - 1, selectedIndex + 1);
        const nextItem = filteredItems[nextIndex];
        if (nextItem) setSelectedItemId(nextItem.id);
        return;
      }

      if (
        e.key === "ArrowUp" ||
        (!isSearchBox && e.key === "ArrowLeft") ||
        (e.key === "Tab" && e.shiftKey)
      ) {
        e.preventDefault();
        const prevIndex = Math.max(0, selectedIndex <= 0 ? 0 : selectedIndex - 1);
        const prevItem = filteredItems[prevIndex];
        if (prevItem) setSelectedItemId(prevItem.id);
        return;
      }

      if (e.key === "Enter" && pasteStackMode && pasteStackIds.length > 0 && !e.shiftKey) {
        e.preventDefault();
        void handlePasteNextInStack();
        return;
      }

      if (!selectedItem) return;

      if (e.code === "Space" && (e.altKey || keyword.length === 0)) {
        e.preventDefault();
        toggleDrawer(!drawerOpen, "preview");
        return;
      }

      if (e.key === "Enter") {
        e.preventDefault();
        void handlePasteItem(selectedItem, plainTextOnly || e.shiftKey ? "plain" : "normal");
        return;
      }

      if (isMod && e.key.toLowerCase() === "c") {
        const sel = window.getSelection()?.toString();
        const inputHasSelection =
          isSearchBox &&
          searchInputRef.current &&
          searchInputRef.current.selectionStart !== searchInputRef.current.selectionEnd;
        if (!sel && !inputHasSelection) {
          e.preventDefault();
          void handleCopyOnly(selectedItem);
        }
        return;
      }

      if (isMod && (e.key.toLowerCase() === "s" || e.key.toLowerCase() === "d")) {
        e.preventDefault();
        handleToggleFavorite(selectedItem);
        return;
      }

      if (!isSearchBox && isMod && (e.key === "Backspace" || e.key === "Delete")) {
        e.preventDefault();
        handleDeleteCard(selectedItem);
      }
    };
  });

  useEffect(() => {
    const listener = (e: KeyboardEvent) => onKeyDownRef.current(e);
    window.addEventListener("keydown", listener, true);
    return () => window.removeEventListener("keydown", listener, true);
  }, []);

  const pasteStackOrderMap = useMemo(() => {
    const map = new Map<string, number>();
    pasteStackIds.forEach((id, idx) => map.set(id, idx + 1));
    return map;
  }, [pasteStackIds]);

  return (
    <div className="clip-dock-shell box-border w-full h-dvh min-h-0 select-none px-3 pt-2.5 pb-3.5 flex flex-col bg-transparent overflow-hidden">
      <div
        ref={panelRef}
        className={`clip-dock-animate relative flex-1 min-h-0 w-full flex flex-col rounded-[20px] overflow-hidden isolate backdrop-blur-[32px] backdrop-saturate-[160%] border border-solid ${
          isDark
            ? "bg-[rgba(24,24,24,0.96)] border-white/10 shadow-[inset_0_1px_0_rgba(255,255,255,0.08),0_12px_28px_-8px_rgba(0,0,0,0.58),0_3px_10px_rgba(0,0,0,0.34)]"
            : "bg-[#F2F2ED] border-black/[0.08] shadow-[inset_0_1px_0_rgba(255,255,255,0.7),0_10px_24px_-8px_rgba(0,0,0,0.18),0_2px_8px_rgba(0,0,0,0.06)]"
        }`}
      >
        {/* Top FilterBar matching devoo/src/features/clipboard/FilterBar.tsx */}
        <div
          className={`flex flex-col gap-1.5 px-3 pt-2 pb-1.5 border-b shrink-0 select-none ${
            isDark ? "border-white/[0.08]" : "border-black/[0.08]"
          }`}
        >
          {/* Row 1: macOS traffic lights + drag region + [T] / Paste Stack / Settings / Pin */}
          <div
            onMouseDown={handleDragMouseDown}
            className="flex items-center justify-between gap-2 h-6 cursor-default"
          >
            <div className="flex items-center gap-2 pl-0.5 shrink-0">
              <button
                type="button"
                onClick={() => void hidePanel(true)}
                title="关闭 (Esc)"
                aria-label="关闭"
                className="w-3 h-3 rounded-full bg-[#FF5F56] hover:brightness-85 active:brightness-75 border-none p-0 cursor-pointer shadow-xs transition-all"
              />
              <button
                type="button"
                onClick={() => void hidePanel(true)}
                title="收起"
                aria-label="收起"
                className="w-3 h-3 rounded-full bg-[#FFBD2E] hover:brightness-85 active:brightness-75 border-none p-0 cursor-pointer shadow-xs transition-all"
              />
              {native ? (
                <button
                  type="button"
                  onClick={() => void handleOpenFullView()}
                  title="在主窗口中打开完整视图"
                  aria-label="在主窗口中打开完整视图"
                  className="w-3 h-3 rounded-full bg-[#27C93F] opacity-45 hover:opacity-100 hover:brightness-90 active:brightness-75 border-none p-0 cursor-pointer shadow-xs transition-all"
                />
              ) : (
                <span className="w-3 h-3 rounded-full bg-[#27C93F] opacity-40 inline-block shadow-xs" />
              )}
            </div>

            <div className="flex-1 h-full min-w-0" />

            <div className="flex items-center gap-1 shrink-0">
              <button
                type="button"
                onClick={() => setPlainTextOnly((v) => !v)}
                title={plainTextOnly ? "纯文本模式已开启 (所有粘贴均去除样式)" : "切换纯文本粘贴模式"}
                aria-label="切换纯文本粘贴模式"
                aria-pressed={plainTextOnly}
                className={`w-6.5 h-6.5 rounded-full inline-flex items-center justify-center text-[12px] font-bold cursor-pointer transition-colors border ${
                  plainTextOnly
                    ? "bg-[#417CDD] text-white border-[#417CDD] shadow-xs"
                    : isDark
                      ? "bg-transparent border-transparent text-white/55 hover:text-white/90 hover:bg-white/[0.08]"
                      : "bg-transparent border-transparent text-black/55 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                T
              </button>

              <button
                type="button"
                onClick={handleTogglePasteStackMode}
                title="连续粘贴队列 (⌘K)：按顺序点选多张卡片，依次粘贴"
                aria-label="连续粘贴队列"
                aria-pressed={pasteStackMode}
                className={`relative w-6.5 h-6.5 rounded-full inline-flex items-center justify-center cursor-pointer transition-colors border ${
                  pasteStackMode || pasteStackIds.length > 0
                    ? isDark
                      ? "border-emerald-500/45 bg-emerald-500/18 text-emerald-400"
                      : "border-emerald-500/35 bg-emerald-500/12 text-emerald-700"
                    : isDark
                      ? "bg-transparent border-transparent text-white/55 hover:text-white/90 hover:bg-white/[0.08]"
                      : "bg-transparent border-transparent text-black/55 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                <ListOrdered className="h-[13px] w-[13px]" />
                {pasteStackIds.length > 0 && (
                  <span className="absolute -top-1 -right-1 min-w-[15px] h-[15px] px-0.5 rounded-full text-[9px] font-bold bg-emerald-500 text-white flex items-center justify-center font-mono leading-none">
                    {pasteStackIds.length}
                  </span>
                )}
              </button>

              <button
                type="button"
                onClick={() => void handleOpenSettings()}
                title="Doraemon 剪贴板设置"
                aria-label="剪贴板设置"
                className={`w-6.5 h-6.5 rounded-full inline-flex items-center justify-center cursor-pointer transition-colors border border-transparent ${
                  isDark
                    ? "text-white/55 hover:text-white/90 hover:bg-white/[0.08]"
                    : "text-black/55 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                <Settings className="h-[13px] w-[13px]" />
              </button>

              <button
                type="button"
                onClick={() => void handleTogglePin()}
                title={isPinned ? "已固定在屏幕上 (失焦不自动隐藏)" : "固定窗口 (失焦保持常驻)"}
                aria-label="固定窗口"
                aria-pressed={isPinned}
                className={`w-6.5 h-6.5 rounded-full inline-flex items-center justify-center cursor-pointer transition-colors border ${
                  isPinned
                    ? "bg-[#417CDD] text-white border-[#417CDD] shadow-xs"
                    : isDark
                      ? "bg-transparent border-transparent text-white/55 hover:text-white/90 hover:bg-white/[0.08]"
                      : "bg-transparent border-transparent text-black/55 hover:text-black/88 hover:bg-black/[0.06]"
                }`}
              >
                <Pin className={`h-[12.5px] w-[12.5px] ${isPinned ? "fill-current" : ""}`} />
              </button>
            </div>
          </div>

          {/* Row 2: Colored pill category tabs + right capsule search box */}
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1 overflow-x-auto no-scrollbar flex-1 min-w-0">
              {KIND_TABS.map((tab) => {
                const active = filterKind === tab.key;
                return (
                  <button
                    key={tab.key}
                    type="button"
                    onClick={() => setFilterKind(tab.key)}
                    className={`inline-flex items-center justify-center h-[22px] px-2 rounded-full text-[11px] font-semibold whitespace-nowrap cursor-pointer transition-all border-none shrink-0 ${
                      active
                        ? isDark
                          ? "shadow-xs ring-1 ring-white/15"
                          : "shadow-xs ring-1 ring-black/10"
                        : "opacity-85 hover:opacity-100"
                    }`}
                    style={{
                      backgroundColor: active
                        ? isDark
                          ? tab.badgeBgDark
                          : tab.badgeBgLight
                        : isDark
                          ? "rgba(255, 255, 255, 0.06)"
                          : "rgba(0, 0, 0, 0.045)",
                      color: active
                        ? isDark
                          ? tab.badgeTextDark
                          : tab.badgeTextLight
                        : isDark
                          ? "rgba(255, 255, 255, 0.66)"
                          : "rgba(0, 0, 0, 0.64)",
                    }}
                  >
                    {tab.label}
                  </button>
                );
              })}
            </div>

            <div
              className={`relative flex items-center h-6 w-32 focus-within:w-38 shrink-0 rounded-full border px-2 transition-[width,border-color,background-color] duration-150 ${
                isDark
                  ? "bg-white/[0.05] border-white/[0.10] focus-within:border-[#417CDD] focus-within:bg-white/[0.09]"
                  : "bg-black/[0.04] border-black/[0.09] focus-within:border-[#417CDD] focus-within:bg-[#FDFDF8]"
              }`}
            >
              <Search
                className={`h-[11px] w-[11px] mr-1 shrink-0 ${
                  isDark ? "text-white/45" : "text-black/44"
                }`}
              />
              <input
                ref={searchInputRef}
                type="text"
                value={keyword}
                onChange={(e) => setKeyword(e.target.value)}
                placeholder="搜索"
                className={`w-full bg-transparent border-none outline-none text-[11.5px] ${
                  isDark
                    ? "text-white/92 placeholder:text-white/38"
                    : "text-black/88 placeholder:text-black/42"
                }`}
              />
              {keyword && (
                <button
                  type="button"
                  aria-label="清空搜索"
                  onClick={() => {
                    setKeyword("");
                    searchInputRef.current?.focus();
                  }}
                  className={`flex items-center justify-center w-3.5 h-3.5 rounded-full cursor-pointer border-none shrink-0 ${
                    isDark
                      ? "bg-white/15 text-white/70 hover:bg-white/25"
                      : "bg-black/12 text-black/62 hover:bg-black/20"
                  }`}
                >
                  <X className="h-2 w-2" strokeWidth={2.6} />
                </button>
              )}
            </div>
          </div>

          {/* Accessibility / paste permission banner */}
          {native && !accessibilityTrusted && (
            <div
              className={`flex items-center justify-between px-2.5 py-1 rounded-lg border text-[11px] ${
                isDark
                  ? "bg-amber-500/12 border-amber-500/28 text-amber-300"
                  : "bg-amber-500/10 border-amber-500/25 text-amber-700"
              }`}
            >
              <div className="flex items-center gap-1.5 truncate">
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span
                  title="若已开启辅助功能权限，请完全退出并重新启动 Doraemon"
                  className="truncate"
                >
                  自动粘贴权限尚未生效；已授权可重启应用
                </span>
              </div>
              <button
                type="button"
                onClick={() => void handleRequestAccessibility()}
                className="text-[10.5px] font-medium text-current hover:underline border-none bg-transparent cursor-pointer shrink-0 ml-2"
              >
                前往权限设置
              </button>
            </div>
          )}

          {/* Paste stack active banner */}
          {pasteStackMode && pasteStackIds.length > 0 && (
            <div
              className={`flex items-center justify-between px-2.5 py-1 rounded-lg border text-[11px] ${
                isDark
                  ? "bg-emerald-500/12 border-emerald-500/28 text-emerald-300"
                  : "bg-emerald-500/10 border-emerald-500/24 text-emerald-700"
              }`}
            >
              <span className="truncate">
                连续粘贴队列已选 <b className="font-mono">{pasteStackIds.length}</b> 项 (回车粘贴队首)
              </span>
              <div className="flex items-center gap-2 shrink-0">
                <button
                  type="button"
                  onClick={() => void handlePasteNextInStack()}
                  className="text-[10.5px] font-medium text-current hover:underline border-none bg-transparent cursor-pointer"
                >
                  粘贴下一个
                </button>
                <button
                  type="button"
                  onClick={handleClearPasteStack}
                  className={`text-[10.5px] font-medium hover:underline border-none bg-transparent cursor-pointer ${
                    isDark ? "text-rose-400" : "text-rose-600"
                  }`}
                >
                  清空
                </button>
              </div>
            </div>
          )}
        </div>

        {/* Expanded PreviewPane drawer OR vertical card list */}
        {drawerOpen && selectedItem ? (
          <PreviewPane
            isDark={isDark}
            item={selectedItem}
            imageDataUrl={thumbs[selectedItem.id]}
            initialTab={drawerTab}
            onClose={() => toggleDrawer(false)}
            onCopyTransformed={async (output) => {
              try {
                await copyText(output);
                showToast("success", "转换结果已复制到剪贴板");
              } catch (err: unknown) {
                showToast("error", err instanceof Error ? err.message : "复制失败");
              }
            }}
            onPasteTransformed={async (output) => {
              try {
                if (isTauri()) {
                  const res = await api.pasteClipboardItem({
                    id: selectedItem.id,
                    overrideText: output,
                  });
                  handlePasteResultFeedback(res);
                } else {
                  await copyText(output);
                  showToast("success", "转换结果已复制（演示模式）");
                }
              } catch (err: unknown) {
                showToast("error", err instanceof Error ? err.message : "转换并粘贴失败");
              }
            }}
            onSaveEdit={async (newText) => {
              try {
                if (isTauri()) {
                  const updated = await api.updateClipboardItemText(selectedItem.id, newText);
                  setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
                } else {
                  setItems((prev) =>
                    prev.map((x) =>
                      x.id === selectedItem.id
                        ? {
                            ...x,
                            content: newText,
                            preview: newText.slice(0, 300),
                            charCount: newText.length,
                            updatedAt: Date.now(),
                          }
                        : x,
                    ),
                  );
                }
                showToast("success", "已更新文本内容");
              } catch (err: unknown) {
                showToast("error", err instanceof Error ? err.message : "保存修改失败");
              }
            }}
            onPasteEdited={async (newText) => {
              try {
                if (isTauri()) {
                  if (newText !== selectedItem.content) {
                    const updated = await api.updateClipboardItemText(selectedItem.id, newText);
                    setItems((prev) => prev.map((x) => (x.id === updated.id ? updated : x)));
                  }
                  const res = await api.pasteClipboardItem({
                    id: selectedItem.id,
                    overrideText: newText,
                  });
                  handlePasteResultFeedback(res);
                } else {
                  await copyText(newText);
                  showToast("success", "已更新并复制（演示模式）");
                }
              } catch (err: unknown) {
                showToast("error", err instanceof Error ? err.message : "编辑后粘贴失败");
              }
            }}
          />
        ) : (
          <div
            ref={stripRef}
            onScroll={handleListScroll}
            className="clip-list-scroll flex-1 min-h-0 flex flex-col gap-1.5 p-2 overflow-y-auto overflow-x-hidden"
          >
            {filteredItems.length === 0 ? (
              <div className="w-full h-full min-h-[260px] flex flex-col items-center justify-center gap-2">
                <Inbox
                  className={`h-8 w-8 ${isDark ? "text-white/20" : "text-black/22"}`}
                  strokeWidth={1.5}
                />
                <span className={`text-[12.5px] ${isDark ? "text-white/45" : "text-black/52"}`}>
                  {loading
                    ? "正在加载剪贴板历史…"
                    : keyword || filterKind !== "all"
                      ? "没有匹配的剪贴板记录"
                      : "暂无剪贴板历史，复制任意内容即可自动归档"}
                </span>
              </div>
            ) : (
              <>
                {visibleRange.topSpacer > 0 && (
                  <div
                    aria-hidden="true"
                    style={{ height: visibleRange.topSpacer, flexShrink: 0 }}
                  />
                )}
                {visibleItems.map((item, localIdx) => {
                  const absoluteIdx = visibleRange.start + localIdx;
                  const resolvedIcon = item.sourceBundle ? (icons[item.sourceBundle] ?? null) : null;
                  return (
                    <ClipCard
                      key={item.id}
                      item={item}
                      shortcutSlot={absoluteIdx < 9 ? absoluteIdx + 1 : null}
                      selected={item.id === selectedItem?.id}
                      stackOrder={pasteStackOrderMap.get(item.id) ?? 0}
                      isDark={isDark}
                      sourceIconDataUrl={resolvedIcon}
                      thumbDataUrl={thumbs[item.id] ?? null}
                      onSelect={handleSelectCard}
                      onPaste={handlePasteCard}
                      onCopyOnly={handleCopyOnly}
                      onToggleFavorite={handleToggleFavorite}
                      onOpenPreview={handleOpenPreview}
                      onDelete={handleDeleteCard}
                    />
                  );
                })}
                {visibleRange.bottomSpacer > 0 && (
                  <div
                    aria-hidden="true"
                    style={{ height: visibleRange.bottomSpacer, flexShrink: 0 }}
                  />
                )}
              </>
            )}
          </div>
        )}

        {/* Lightweight inline toast matching devoo ClipboardPanel */}
        {toast && (
          <div className="pointer-events-none absolute inset-x-3 bottom-3 z-30 flex justify-center">
            <div
              role={toast.level === "error" ? "alert" : "status"}
              aria-live={toast.level === "error" ? "assertive" : "polite"}
              data-clipboard-toast={toast.level}
              onClick={dismissToast}
              className={`pointer-events-auto max-w-full cursor-pointer rounded-full border px-3.5 py-1.5 text-[11.5px] leading-snug shadow-lg backdrop-blur-md transition-opacity ${
                toast.level === "error"
                  ? isDark
                    ? "border-rose-400/35 bg-[#2A1519]/95 text-rose-200"
                    : "border-rose-300 bg-rose-50/95 text-rose-700"
                  : toast.level === "warning"
                    ? isDark
                      ? "border-amber-400/35 bg-[#292112]/95 text-amber-200"
                      : "border-amber-300 bg-amber-50/95 text-amber-800"
                    : toast.level === "success"
                      ? isDark
                        ? "border-emerald-400/35 bg-[#12261E]/95 text-emerald-200"
                        : "border-emerald-300 bg-emerald-50/95 text-emerald-800"
                      : isDark
                        ? "border-white/15 bg-[#24262B]/95 text-white/90"
                        : "border-black/10 bg-[#FDFDF8]/95 text-black/85"
              }`}
            >
              {toast.text}
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
