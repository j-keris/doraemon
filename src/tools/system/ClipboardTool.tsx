import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Braces,
  Check,
  ClipboardList,
  Code2,
  Copy,
  FileText,
  FolderOpen,
  GitCompareArrows,
  Image as ImageIcon,
  Languages,
  Palette,
  PanelTopOpen,
  Pin,
  PinOff,
  QrCode,
  RefreshCw,
  ScanText,
  Search,
  Sparkles,
  StickyNote,
  Trash2,
  X,
  ZoomIn,
  ZoomOut,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  NativeOnlyNotice,
  ToolShell,
  formatRelativeTime,
} from "@/components/ui";
import { api, copyImageDataUrl, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { ClipboardItem } from "@/types/tools";

type FilterTab = "all" | "text" | "code" | "image" | "file" | "pinned";

const FILTER_TABS: Array<{ id: FilterTab; label: string }> = [
  { id: "all", label: "全部" },
  { id: "text", label: "文本" },
  { id: "code", label: "代码" },
  { id: "image", label: "图片" },
  { id: "file", label: "文件" },
  { id: "pinned", label: "已置顶" },
];

const QUICK_TRANSFORMS = [
  { id: "json-pretty", label: "JSON 美化" },
  { id: "json-minify", label: "JSON 压缩" },
  { id: "base64-encode", label: "B64 编码" },
  { id: "base64-decode", label: "B64 解码" },
  { id: "url-encode", label: "URL 编码" },
  { id: "url-decode", label: "URL 解码" },
  { id: "trim", label: "去空白" },
  { id: "single-line", label: "转单行" },
  { id: "uppercase", label: "大写" },
  { id: "lowercase", label: "小写" },
  { id: "timestamp-convert", label: "时间戳互转" },
] as const;

type TransformId = (typeof QUICK_TRANSFORMS)[number]["id"];

function utf8ToBase64(str: string): string {
  const bytes = new TextEncoder().encode(str);
  let binary = "";
  for (let i = 0; i < bytes.length; i += 1) binary += String.fromCharCode(bytes[i]);
  return btoa(binary);
}

function base64ToUtf8(b64: string): string {
  const cleaned = b64.trim().replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (!cleaned) return "";
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned) || cleaned.length % 4 === 1) {
    throw new Error("无效的 Base64 格式");
  }
  const padded = cleaned.length % 4 === 0 ? cleaned : cleaned + "=".repeat(4 - (cleaned.length % 4));
  const binary = atob(padded);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i += 1) bytes[i] = binary.charCodeAt(i);
  return new TextDecoder("utf-8", { fatal: true }).decode(bytes);
}

function formatDateTime(date: Date): string {
  const pad = (n: number) => String(n).padStart(2, "0");
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(
    date.getHours(),
  )}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}

function applyTransform(input: string, id: TransformId): string {
  switch (id) {
    case "json-pretty":
      return JSON.stringify(JSON.parse(input.trim()), null, 2);
    case "json-minify":
      return JSON.stringify(JSON.parse(input.trim()));
    case "base64-encode":
      return utf8ToBase64(input);
    case "base64-decode":
      return base64ToUtf8(input);
    case "url-encode":
      return encodeURIComponent(input);
    case "url-decode":
      return decodeURIComponent(input.trim());
    case "trim":
      return input
        .split(/\r?\n/)
        .map((line) => line.trimEnd())
        .join("\n")
        .trim();
    case "single-line":
      return input.replace(/\r?\n+/g, " ").replace(/\s{2,}/g, " ").trim();
    case "uppercase":
      return input.toUpperCase();
    case "lowercase":
      return input.toLowerCase();
    case "timestamp-convert": {
      const trimmed = input.trim();
      if (/^\d{10}$/.test(trimmed)) {
        const d = new Date(Number(trimmed) * 1000);
        if (!Number.isNaN(d.getTime())) return formatDateTime(d);
      }
      if (/^\d{13}$/.test(trimmed)) {
        const d = new Date(Number(trimmed));
        if (!Number.isNaN(d.getTime())) return formatDateTime(d);
      }
      const d = new Date(trimmed);
      if (!Number.isNaN(d.getTime())) return String(d.getTime());
      throw new Error("不是有效的 10/13 位时间戳或日期格式");
    }
  }
}

function makeDemoImageSvgDataUrl(): string {
  const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360"><defs><linearGradient id="g" x1="0" y1="0" x2="1" y2="1"><stop offset="0%" stop-color="#0071e3"/><stop offset="100%" stop-color="#5856d6"/></linearGradient></defs><rect width="640" height="360" rx="16" fill="url(#g)"/><text x="48" y="164" fill="white" font-family="-apple-system,sans-serif" font-size="30" font-weight="600">Doraemon Preview Capture</text><text x="48" y="210" fill="rgba(255,255,255,0.8)" font-family="monospace" font-size="18">640 × 360 · 浏览器预览示例图片</text></svg>`;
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
      createdAt: now - 52 * 60_000,
      updatedAt: now - 52 * 60_000,
    },
    {
      id: "demo-5",
      kind: "text",
      content: "#0071E3",
      preview: "#0071E3",
      sourceApp: "Figma",
      hash: "d5",
      pinned: false,
      charCount: 7,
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
      createdAt: now - 5 * 3600_000,
      updatedAt: now - 5 * 3600_000,
    },
  ];
}

function isHexColor(text: string): string | null {
  const t = text.trim();
  if (/^#([0-9a-fA-F]{3}|[0-9a-fA-F]{6}|[0-9a-fA-F]{8})$/.test(t)) return t;
  return null;
}

function kindMeta(kind: string) {
  switch (kind) {
    case "code":
      return { label: "代码", icon: Code2, tone: "blue" as const };
    case "image":
      return { label: "图片", icon: ImageIcon, tone: "green" as const };
    case "file":
      return { label: "文件", icon: FolderOpen, tone: "amber" as const };
    default:
      return { label: "文本", icon: FileText, tone: "neutral" as const };
  }
}

export default function ClipboardTool() {
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const toast = useAppStore((s) => s.toast);

  const [items, setItems] = useState<ClipboardItem[]>([]);
  const [loading, setLoading] = useState(false);
  const [query, setQuery] = useState("");
  const [filter, setFilter] = useState<FilterTab>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [imageCache, setImageCache] = useState<Record<string, string>>({});
  const [imgZoom, setImgZoom] = useState(1);
  const [transformResult, setTransformResult] = useState<{ label: string; output: string } | null>(
    null,
  );

  const searchRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const pendingImagesRef = useRef<Set<string>>(new Set());
  const fetchItemsRef = useRef<() => Promise<void>>(async () => {});
  const demoMode = !isTauri();

  const fetchItems = useCallback(async () => {
    if (demoMode) {
      setItems((prev) => (prev.length > 0 ? prev : createDemoItems()));
      setImageCache((prev) =>
        prev["demo-3"] ? prev : { ...prev, "demo-3": makeDemoImageSvgDataUrl() },
      );
      return;
    }
    setLoading(true);
    try {
      const rows = await api.listClipboard({
        query: query.trim() || undefined,
        kind: filter === "all" || filter === "pinned" ? undefined : filter,
        pinnedOnly: filter === "pinned",
        limit: 200,
      });
      setItems(rows);
    } catch (e) {
      toast(`加载剪贴板历史失败: ${String(e)}`, "error");
    } finally {
      setLoading(false);
    }
  }, [demoMode, filter, query, toast]);

  fetchItemsRef.current = fetchItems;

  useEffect(() => {
    const timer = setTimeout(() => {
      void fetchItems();
    }, 90);
    return () => clearTimeout(timer);
  }, [fetchItems]);

  // Listen to backend clipboard watcher updates ONCE (StrictMode / unmount-safe)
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
      if (filter !== "all" && filter !== "pinned" && item.kind !== filter) return false;
      if (!q) return true;
      return (
        item.content.toLowerCase().includes(q) ||
        item.preview.toLowerCase().includes(q) ||
        (item.sourceApp || "").toLowerCase().includes(q)
      );
    });
  }, [demoMode, filter, items, query]);

  // Keep valid selection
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

  // Reset inspector transform & zoom when switching items
  useEffect(() => {
    setTransformResult(null);
    setImgZoom(1);
  }, [selectedId]);

  // Lazy load thumbnails for visible image entries
  const ensureImageLoaded = useCallback(
    (id: string) => {
      if (demoMode || imageCache[id] || pendingImagesRef.current.has(id)) return;
      pendingImagesRef.current.add(id);
      void api
        .getClipboardImageDataUrl(id)
        .then((url) => {
          if (url) setImageCache((prev) => ({ ...prev, [id]: url }));
        })
        .catch(() => {})
        .finally(() => {
          pendingImagesRef.current.delete(id);
        });
    },
    [demoMode, imageCache],
  );

  useEffect(() => {
    for (const item of visibleItems.slice(0, 24)) {
      if (item.kind === "image") ensureImageLoaded(item.id);
    }
  }, [ensureImageLoaded, visibleItems]);

  useEffect(() => {
    if (selectedItem?.kind === "image") ensureImageLoaded(selectedItem.id);
  }, [ensureImageLoaded, selectedItem]);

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
        toast(`置顶操作失败: ${String(e)}`, "error");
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

  const handleTransform = async (id: TransformId, label: string) => {
    if (!selectedItem) return;
    try {
      const output = applyTransform(selectedItem.content, id);
      setTransformResult({ label, output });
      await copyText(output);
      toast(`${label} 完成并已复制`, "success");
    } catch (e) {
      toast(`${label} 失败: ${e instanceof Error ? e.message : String(e)}`, "error");
    }
  };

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

  // Keyboard navigation (with IME guard)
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
      if (target?.tagName === "TEXTAREA" || (target?.tagName === "INPUT" && target !== searchRef.current)) {
        return;
      }
      if (visibleItems.length === 0) return;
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
      } else if (mod && e.key.toLowerCase() === "d" && selectedItem) {
        e.preventDefault();
        void handleTogglePin(selectedItem);
      } else if (mod && (e.key === "Backspace" || e.key === "Delete") && selectedItem) {
        e.preventDefault();
        void handleDelete(selectedItem);
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [handleCopyItem, handleDelete, handleTogglePin, selectedId, selectedItem, visibleItems]);

  const selectedImageUrl = selectedItem?.kind === "image" ? imageCache[selectedItem.id] : undefined;
  const detectedHex =
    selectedItem && selectedItem.kind !== "image" ? isHexColor(selectedItem.content) : null;

  return (
    <ToolShell
      title="剪贴板历史"
      description="自动记录文本、代码、图片与文件路径 · ↑↓ 切换 · ↵ 复制 · ⇧↵ 纯文本复制 · ⌘D 置顶"
      fullHeight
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
      <div className="flex h-full min-h-0 flex-col">
        <NativeOnlyNotice message="浏览器预览模式展示示例剪贴板记录，可直接体验搜索、筛选与 Devoo 风格一键转换；桌面端将自动后台监听系统剪贴板并忽略密码管理器。" />

        {/* Search & Filter Row */}
        <div className="mb-3 flex shrink-0 flex-wrap items-center gap-2.5">
          <div className="relative min-w-[220px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              ref={searchRef}
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索内容或来源应用 (⌘F)…"
              className="w-full rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] py-1.5 pr-8 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer rounded-full p-0.5 text-[var(--text-muted)] hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] p-1">
            {FILTER_TABS.map((t) => (
              <button
                key={t.id}
                type="button"
                onClick={() => setFilter(t.id)}
                className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                  filter === t.id
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] [box-shadow:var(--card-shadow)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover-soft)] hover:text-[var(--text-primary)]"
                }`}
              >
                {t.label}
              </button>
            ))}
          </div>
        </div>

        {/* Split-pane List + Detail Inspector */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 lg:grid-cols-12">
          {/* Left: Clip Cards List */}
          <div
            ref={listRef}
            className="flex min-h-0 flex-col gap-1.5 overflow-y-auto pr-1 lg:col-span-5"
          >
            {visibleItems.length === 0 ? (
              <EmptyState
                icon={<ClipboardList className="h-9 w-9 opacity-60" />}
                title={query ? "没有匹配的剪贴板记录" : "暂无剪贴板历史"}
                description={
                  query
                    ? "试试更换关键词或切换全部分类"
                    : "复制任意文本、代码或截图后会自动出现在这里"
                }
              />
            ) : (
              visibleItems.map((item, idx) => {
                const selected = item.id === selectedId;
                const meta = kindMeta(item.kind);
                const thumbUrl = item.kind === "image" ? imageCache[item.id] : undefined;
                const itemHex = item.kind !== "image" ? isHexColor(item.content) : null;
                return (
                  <div
                    key={item.id}
                    data-clip-row={item.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => setSelectedId(item.id)}
                    onDoubleClick={() => void handleCopyItem(item)}
                    onKeyDown={(e) => {
                      if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                      if (e.key === "Enter") void handleCopyItem(item, e.shiftKey);
                    }}
                    className={`group flex cursor-pointer items-start gap-2.5 rounded-2xl border px-3 py-2.5 transition-all select-none ${
                      selected
                        ? "border-[var(--cindy-border-strong)] bg-[var(--cindy-surface-selected)]"
                        : "border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-hover-soft)]"
                    }`}
                  >
                    {/* Shortcut slot indicator inspired by Devoo */}
                    <div className="flex w-5 shrink-0 justify-center pt-0.5">
                      {idx < 9 ? (
                        <span className="font-mono text-[11.5px] font-bold text-[#4DAAA0] tabular-nums dark:text-[#56B3A8]">
                          {idx + 1}
                        </span>
                      ) : (
                        <span className="mt-1.5 h-1.5 w-1.5 rounded-full bg-[var(--text-muted)]/35" />
                      )}
                    </div>

                    <div className="min-w-0 flex-1">
                      <div className="mb-1 flex items-center justify-between gap-1.5">
                        <div className="flex min-w-0 items-center gap-1.5">
                          <Badge tone={meta.tone} className="px-1.5 py-0 text-[10px]">
                            {meta.label}
                          </Badge>
                          {item.sourceApp && (
                            <span className="truncate text-[11px] font-medium text-[var(--text-secondary)]">
                              {item.sourceApp}
                            </span>
                          )}
                          <span className="shrink-0 text-[10.5px] text-[var(--text-muted)]">
                            {formatRelativeTime(item.updatedAt || item.createdAt)}
                          </span>
                          {item.pinned && (
                            <Pin className="h-3 w-3 shrink-0 fill-amber-400 text-amber-500" />
                          )}
                        </div>

                        {/* Quick hover actions */}
                        <div className="flex shrink-0 items-center gap-0.5 opacity-0 transition-opacity group-hover:opacity-100">
                          <button
                            type="button"
                            title="复制"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleCopyItem(item);
                            }}
                            className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
                          >
                            {copiedId === item.id ? (
                              <Check className="h-3 w-3 text-emerald-500" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            title={item.pinned ? "取消置顶" : "置顶"}
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleTogglePin(item);
                            }}
                            className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-amber-500"
                          >
                            {item.pinned ? (
                              <PinOff className="h-3 w-3" />
                            ) : (
                              <Pin className="h-3 w-3" />
                            )}
                          </button>
                          <button
                            type="button"
                            title="删除"
                            onClick={(e) => {
                              e.stopPropagation();
                              void handleDelete(item);
                            }}
                            className="inline-flex h-5.5 w-5.5 items-center justify-center rounded text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-rose-500"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>

                      {item.kind === "image" ? (
                        <div className="bg-checkerboard flex max-h-[68px] items-center justify-center overflow-hidden rounded-lg border border-[var(--border-color)]">
                          {thumbUrl ? (
                            <img
                              src={thumbUrl}
                              alt="剪贴板图片"
                              className="max-h-[68px] max-w-full object-contain"
                            />
                          ) : (
                            <span className="py-3 text-[11px] text-[var(--text-muted)]">
                              加载缩略图…
                            </span>
                          )}
                        </div>
                      ) : itemHex ? (
                        <div className="flex items-center gap-2 py-0.5">
                          <span
                            className="h-4.5 w-4.5 rounded border border-black/15 shadow-xs"
                            style={{ backgroundColor: itemHex }}
                          />
                          <span className="font-mono text-[12px] font-semibold text-[var(--text-primary)]">
                            {itemHex}
                          </span>
                        </div>
                      ) : item.kind === "code" ? (
                        <pre className="m-0 line-clamp-2 overflow-hidden rounded-md border border-[var(--border-color)]/70 bg-[var(--bg-subtle)] px-2 py-1 font-mono text-[11px] leading-snug break-all whitespace-pre-wrap text-[var(--text-primary)]">
                          {item.preview || item.content}
                        </pre>
                      ) : (
                        <div className="line-clamp-2 text-[12px] leading-relaxed break-words text-[var(--text-primary)]">
                          {item.preview || item.content}
                        </div>
                      )}

                      <div className="mt-1 font-mono text-[10px] text-[var(--text-muted)] tabular-nums">
                        {item.kind === "image"
                          ? `${item.imageWidth ?? "?"} × ${item.imageHeight ?? "?"} px`
                          : `${item.charCount || item.content.length} 字符`}
                      </div>
                    </div>
                  </div>
                );
              })
            )}
          </div>

          {/* Right: Detail Inspector */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] lg:col-span-7">
            {!selectedItem ? (
              <div className="flex h-full items-center justify-center p-8 text-[13px] text-[var(--text-muted)]">
                选择左侧任意一条剪贴板记录查看详情
              </div>
            ) : (
              <>
                {/* Inspector Header */}
                <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] px-4 py-2.5">
                  <div className="flex min-w-0 items-center gap-2">
                    <Badge tone={kindMeta(selectedItem.kind).tone}>
                      {kindMeta(selectedItem.kind).label}
                    </Badge>
                    {selectedItem.sourceApp && (
                      <span className="truncate text-[12px] font-medium text-[var(--text-primary)]">
                        {selectedItem.sourceApp}
                      </span>
                    )}
                    <span className="text-[11px] text-[var(--text-muted)]">
                      {new Date(selectedItem.updatedAt || selectedItem.createdAt).toLocaleString(
                        "zh-CN",
                      )}
                    </span>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <Button
                      size="xs"
                      variant="primary"
                      onClick={() => void handleCopyItem(selectedItem, false)}
                    >
                      <Copy className="h-3 w-3" />
                      复制原文
                    </Button>
                    {selectedItem.kind !== "image" && (
                      <Button
                        size="xs"
                        variant="secondary"
                        onClick={() => void handleCopyItem(selectedItem, true)}
                      >
                        纯文本
                      </Button>
                    )}
                    <Button
                      size="xs"
                      variant="secondary"
                      onClick={() => void handleTogglePin(selectedItem)}
                    >
                      {selectedItem.pinned ? (
                        <>
                          <PinOff className="h-3 w-3" />
                          取消置顶
                        </>
                      ) : (
                        <>
                          <Pin className="h-3 w-3" />
                          置顶
                        </>
                      )}
                    </Button>
                    <Button
                      size="xs"
                      variant="ghost"
                      className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
                      onClick={() => void handleDelete(selectedItem)}
                    >
                      <Trash2 className="h-3 w-3" />
                    </Button>
                  </div>
                </div>

                {/* Inspector Body */}
                <div className="min-h-0 flex-1 overflow-auto p-4">
                  {selectedItem.kind === "image" ? (
                    <div className="flex h-full flex-col gap-3">
                      <div className="flex items-center justify-between gap-2">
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
                            style={{
                              transform: `scale(${imgZoom})`,
                              transformOrigin: "center",
                            }}
                            className="max-h-full max-w-full rounded shadow-sm transition-transform"
                          />
                        ) : (
                          <span className="text-[12px] text-[var(--text-muted)]">加载原图中…</span>
                        )}
                      </div>
                    </div>
                  ) : (
                    <div className="flex flex-col gap-3">
                      {detectedHex && (
                        <div className="flex items-center justify-between rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/50 p-3">
                          <div className="flex items-center gap-3">
                            <span
                              className="h-10 w-10 rounded-lg border border-black/15 shadow-xs"
                              style={{ backgroundColor: detectedHex }}
                            />
                            <div>
                              <div className="font-mono text-[14px] font-semibold">
                                {detectedHex.toUpperCase()}
                              </div>
                              <div className="text-[11px] text-[var(--text-muted)]">
                                检测到十六进制色值
                              </div>
                            </div>
                          </div>
                          <Button
                            size="xs"
                            variant="secondary"
                            onClick={() =>
                              sendHandoff({ target: "color-studio", colorHex: detectedHex })
                            }
                          >
                            <Palette className="h-3 w-3" />
                            发送到颜色工具
                          </Button>
                        </div>
                      )}

                      <pre
                        className={`m-0 min-h-[160px] rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/50 p-3.5 text-[12.5px] leading-relaxed break-words whitespace-pre-wrap text-[var(--text-primary)] select-text ${
                          selectedItem.kind === "code" || selectedItem.kind === "file"
                            ? "font-mono text-[12px]"
                            : ""
                        }`}
                      >
                        {selectedItem.content}
                      </pre>

                      {/* Transform output banner */}
                      {transformResult && (
                        <div className="rounded-xl border border-emerald-500/30 bg-emerald-500/6 p-3">
                          <div className="mb-1.5 flex items-center justify-between">
                            <span className="inline-flex items-center gap-1.5 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-300">
                              <Sparkles className="h-3.5 w-3.5" />
                              {transformResult.label} 结果（已自动复制）
                            </span>
                            <div className="flex items-center gap-1">
                              <CopyButton text={transformResult.output} size="xs" />
                              <button
                                type="button"
                                onClick={() => setTransformResult(null)}
                                className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)]"
                              >
                                <X className="h-3 w-3" />
                              </button>
                            </div>
                          </div>
                          <pre className="m-0 max-h-[180px] overflow-auto rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-2.5 font-mono text-[11.5px] break-all whitespace-pre-wrap text-[var(--text-primary)] select-text">
                            {transformResult.output}
                          </pre>
                        </div>
                      )}
                    </div>
                  )}
                </div>

                {/* Footer: Devoo-style Quick Transforms & Cross-tool Handoffs */}
                {selectedItem.kind !== "image" && (
                  <div className="shrink-0 space-y-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 px-4 py-2.5">
                    <div className="flex flex-wrap items-center gap-1.5">
                      <span className="mr-0.5 text-[11px] font-medium text-[var(--text-muted)]">
                        快捷转换:
                      </span>
                      {QUICK_TRANSFORMS.map((tf) => (
                        <button
                          key={tf.id}
                          type="button"
                          onClick={() => void handleTransform(tf.id, tf.label)}
                          className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2.5 py-0.5 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-selected)] hover:text-[var(--text-primary)]"
                        >
                          {tf.label}
                        </button>
                      ))}
                    </div>
                    <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5">
                      <div className="flex flex-wrap items-center gap-1.5">
                        <span className="text-[11px] font-medium text-[var(--text-muted)]">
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
                        {selectedItem.charCount || selectedItem.content.length} 字符 ·{" "}
                        {selectedItem.content.split(/\r?\n/).length} 行
                      </span>
                    </div>
                  </div>
                )}
              </>
            )}
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
