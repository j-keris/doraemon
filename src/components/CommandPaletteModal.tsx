import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Calculator,
  ClipboardList,
  Coffee,
  Copy,
  CornerDownLeft,
  FileCode2,
  Languages,
  Pin,
  Pipette,
  ScanText,
  Scissors,
  Search,
  StickyNote,
  SunMoon,
  X,
} from "lucide-react";
import { ToolIcon } from "@/components/ToolIcon";
import { formatRelativeTime } from "@/components/ui";
import { evaluateExpression } from "@/lib/calculator";
import { api, copyText, isTauri } from "@/lib/tauri";
import { CATEGORY_LABELS, SETTINGS_META, TOOL_REGISTRY } from "@/lib/toolRegistry";
import { useAppStore } from "@/store/useAppStore";
import type { ClipboardItem, SnippetItem, ToolId, ToolMeta } from "@/types/tools";

const LOCAL_SNIPPETS_KEY = "doraemon.snippets.v1";

function tryEvalMath(raw: string): { value: number; formatted: string; copyValue: string } | null {
  const input = raw.trim();
  if (!input || input.length > 160) return null;
  // Require math/unit intent so bare tool numbers ("14") or letters ("e") stay pure tool searches
  const looksLikeExpr =
    /[+\-*/^%()!×÷]/.test(input) ||
    /^0[xXbBoO][0-9a-fA-F_]+$/.test(input) ||
    /^\d+(?:\.\d+)?\s*(pi|e|tau|phi)$/i.test(input) ||
    /\d\s*[°a-zA-Z]+\s+(to|in)\s+[°a-zA-Z]+$/i.test(input) ||
    /^[a-zA-Z][a-zA-Z0-9]*\s*\(/.test(input);
  if (!looksLikeExpr) return null;
  const res = evaluateExpression(input);
  if (!res.ok) return null;
  return {
    value: res.value,
    formatted: res.unit ? `${res.formatted} ${res.unit}` : res.formatted,
    copyValue: res.unit ? `${res.formatted} ${res.unit}` : res.formatted,
  };
}

function fuzzyScore(query: string, target: string): number {
  const q = query.trim().toLowerCase();
  const t = target.toLowerCase();
  if (!q) return 1;
  if (t === q) return 120;
  if (t.startsWith(q)) return 95;
  const idx = t.indexOf(q);
  if (idx >= 0) return 75 - Math.min(idx, 30);
  let qi = 0;
  let score = 0;
  let streak = 0;
  for (let ti = 0; ti < t.length && qi < q.length; ti += 1) {
    if (t[ti] === q[qi]) {
      qi += 1;
      streak += 1;
      score += 4 + streak * 2;
    } else {
      streak = 0;
    }
  }
  return qi === q.length ? score : 0;
}

function scoreTool(query: string, tool: ToolMeta): number {
  const q = query.trim().toLowerCase();
  if (!q) return 1;
  if (String(tool.number) === q) return 110;
  return Math.max(
    fuzzyScore(q, tool.name) * 1.25,
    fuzzyScore(q, tool.enName),
    fuzzyScore(q, tool.id),
    fuzzyScore(q, tool.description) * 0.65,
    ...tool.keywords.map((k) => fuzzyScore(q, k) * 1.1),
  );
}

function renderSnippetClientSide(template: string, clipboardValue = ""): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  const uuid =
    typeof crypto !== "undefined" && crypto.randomUUID
      ? crypto.randomUUID()
      : `${Date.now().toString(16)}-4000-8000-000000000000`;
  return template
    .replace(/\{\{\s*date\s*\}\}/gi, date)
    .replace(/\{\{\s*time\s*\}\}/gi, time)
    .replace(/\{\{\s*datetime\s*\}\}/gi, `${date} ${time}`)
    .replace(/\{\{\s*uuid\s*\}\}/gi, () => uuid)
    .replace(/\{\{\s*clipboard\s*\}\}/gi, () => clipboardValue);
}

function loadLocalSnippets(query: string): SnippetItem[] {
  try {
    const raw = localStorage.getItem(LOCAL_SNIPPETS_KEY);
    if (!raw) return [];
    const list = JSON.parse(raw) as SnippetItem[];
    const q = query.trim().toLowerCase();
    if (!q) return list.slice(0, 5);
    return list
      .filter(
        (s) =>
          s.title.toLowerCase().includes(q) ||
          s.keyword.toLowerCase().includes(q) ||
          s.content.toLowerCase().includes(q) ||
          s.category.toLowerCase().includes(q),
      )
      .slice(0, 6);
  } catch {
    return [];
  }
}

type PaletteSection = "calc" | "action" | "tool" | "snippet" | "clipboard";

interface PaletteEntry {
  key: string;
  section: PaletteSection;
  title: string;
  subtitle?: string;
  badge?: string;
  icon: React.ReactNode;
  run: (opts?: { shift?: boolean }) => Promise<void> | void;
}

const SECTION_TITLES: Record<PaletteSection, string> = {
  calc: "实时计算",
  action: "快捷操作",
  tool: "工具模块",
  snippet: "文本片段",
  clipboard: "剪贴板历史",
};

export function CommandPaletteContent({
  mode = "modal",
  onClose,
  autoFocus = true,
  className = "",
}: {
  mode?: "modal" | "window" | "embedded";
  onClose?: () => void;
  autoFocus?: boolean;
  className?: string;
}) {
  const settings = useAppStore((s) => s.settings);
  const resolvedTheme = useAppStore((s) => s.resolvedTheme);
  const setActiveTool = useAppStore((s) => s.setActiveTool);
  const updateSettings = useAppStore((s) => s.updateSettings);
  const triggerAction = useAppStore((s) => s.triggerAction);
  const toast = useAppStore((s) => s.toast);

  const [query, setQuery] = useState("");
  const [selectedIndex, setSelectedIndex] = useState(0);
  const [clips, setClips] = useState<ClipboardItem[]>([]);
  const [snippets, setSnippets] = useState<SnippetItem[]>([]);
  const inputRef = useRef<HTMLInputElement>(null);
  const listRef = useRef<HTMLDivElement>(null);

  const isWindow = mode === "window";

  useEffect(() => {
    if (!autoFocus) return;
    const t = requestAnimationFrame(() => inputRef.current?.focus());
    return () => cancelAnimationFrame(t);
  }, [autoFocus]);

  // Refocus & refresh when palette window becomes visible again
  useEffect(() => {
    if (!isWindow) return;
    const onFocus = () => {
      inputRef.current?.focus();
      inputRef.current?.select();
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
  }, [isWindow]);

  // Debounced live fetch for clipboard & snippets
  useEffect(() => {
    let active = true;
    const timer = setTimeout(() => {
      const q = query.trim();
      if (isTauri()) {
        void api
          .listClipboard({ query: q || undefined, limit: q ? 6 : 4 })
          .then((rows) => {
            if (active) setClips(rows);
          })
          .catch(() => {});
        void api
          .listSnippets(q || undefined)
          .then((rows) => {
            if (active) setSnippets(rows.slice(0, q ? 6 : 4));
          })
          .catch(() => {});
      } else {
        setClips([]);
        setSnippets(loadLocalSnippets(q));
      }
    }, 100);

    return () => {
      active = false;
      clearTimeout(timer);
    };
  }, [query]);

  const navigateTool = useCallback(
    async (toolId: ToolId) => {
      if (isWindow && isTauri()) {
        onClose?.();
        await api.showMainWindow(toolId);
      } else {
        setActiveTool(toolId);
        onClose?.();
      }
    },
    [isWindow, onClose, setActiveTool],
  );

  const mathResult = useMemo(() => tryEvalMath(query), [query]);

  const quickActions = useMemo(() => {
    const all = [
      {
        id: "act-screenshot",
        title: "快捷截图",
        subtitle: "框选屏幕区域并标注、复制或贴图",
        keywords: ["screenshot", "capture", "snip", "截图", "框选"],
        icon: <Scissors className="h-4 w-4 text-sky-500" />,
        run: async () => {
          if (isTauri()) {
            if (!isWindow) onClose?.();
            try {
              await api.openCaptureWindow("screenshot");
            } catch (e) {
              toast(`打开截图失败: ${String(e)}`, "error");
            }
          } else {
            onClose?.();
            setActiveTool("screenshot");
            triggerAction("screenshot");
          }
        },
      },
      {
        id: "act-color",
        title: "屏幕取色",
        subtitle: "启动像素放大镜吸管，点击复制 HEX",
        keywords: ["color", "eyedropper", "picker", "取色", "吸管", "颜色"],
        icon: <Pipette className="h-4 w-4 text-violet-500" />,
        run: async () => {
          if (isTauri()) {
            if (!isWindow) onClose?.();
            try {
              await api.openCaptureWindow("color");
            } catch (e) {
              toast(`打开取色失败: ${String(e)}`, "error");
            }
          } else {
            onClose?.();
            setActiveTool("color-picker");
          }
        },
      },
      {
        id: "act-ocr",
        title: "OCR 识别",
        subtitle: "框选屏幕区域离线提取文字",
        keywords: ["ocr", "text", "vision", "识字", "识别", "文字"],
        icon: <ScanText className="h-4 w-4 text-emerald-500" />,
        run: async () => {
          if (isTauri()) {
            if (!isWindow) onClose?.();
            try {
              await api.openCaptureWindow("ocr");
            } catch (e) {
              toast(`打开 OCR 截图失败: ${String(e)}`, "error");
            }
          } else {
            onClose?.();
            setActiveTool("ocr");
          }
        },
      },
      {
        id: "act-screen-translate",
        title: "整页截屏翻译",
        subtitle: "悬停单击窗口、框选区域或空格全屏原位覆盖翻译",
        keywords: ["translate", "screen", "page", "ocr", "ai", "翻译", "整页", "截屏", "屏译"],
        icon: <Languages className="h-4 w-4 text-[#417CDD]" />,
        run: async () => {
          if (isTauri()) {
            if (!isWindow) onClose?.();
            try {
              await api.quickScreenTranslate();
            } catch (e) {
              toast(`打开整页翻译失败: ${String(e)}`, "error");
            }
          } else {
            onClose?.();
            setActiveTool("translator");
          }
        },
      },
      {
        id: "act-pin",
        title: "贴图剪贴板",
        subtitle: "将当前剪贴板图片置顶悬浮在屏幕上",
        keywords: ["pin", "float", "clipboard", "贴图", "悬浮", "置顶"],
        icon: <Pin className="h-4 w-4 text-amber-500" />,
        run: async () => {
          onClose?.();
          if (isTauri()) {
            try {
              const img = await api.getCurrentClipboardImage();
              if (!img) {
                toast("剪贴板中暂无图片", "error");
                return;
              }
              await api.createPinWindow({ imageDataUrl: img, title: "剪贴板贴图" });
              toast("已创建悬浮贴图", "success");
            } catch (e) {
              toast(`贴图失败: ${String(e)}`, "error");
            }
          } else {
            setActiveTool("pin");
            triggerAction("pin-clipboard");
          }
        },
      },
      {
        id: "act-theme",
        title: "切换深浅主题",
        subtitle: `当前为${resolvedTheme === "dark" ? "深色" : "浅色"}模式`,
        keywords: ["theme", "dark", "light", "appearance", "主题", "深色", "浅色", "暗黑"],
        icon: <SunMoon className="h-4 w-4 text-indigo-500" />,
        run: async () => {
          const next = resolvedTheme === "dark" ? "light" : "dark";
          await updateSettings({ theme: next });
          toast(`已切换至${next === "dark" ? "深色" : "浅色"}主题`, "success");
          onClose?.();
        },
      },
      {
        id: "act-awake",
        title: "切换防休眠",
        subtitle: "快速开启或关闭屏幕常亮 (caffeinate)",
        keywords: ["awake", "caffeinate", "sleep", "防休眠", "常亮", "息屏"],
        icon: <Coffee className="h-4 w-4 text-orange-500" />,
        run: async () => {
          if (isTauri()) {
            try {
              const st = await api.getKeepAwakeStatus();
              const next = await api.setKeepAwake(!st.active, null, true);
              toast(next.active ? "已开启防休眠（常亮）" : "已关闭防休眠", "success");
              onClose?.();
            } catch (e) {
              toast(`切换防休眠失败: ${String(e)}`, "error");
            }
          } else {
            await navigateTool("keep-awake");
          }
        },
      },
      {
        id: "act-note",
        title: "新建悬浮便签",
        subtitle: "创建一张置顶 Markdown 便签窗口",
        keywords: ["note", "sticky", "memo", "便签", "备忘录", "新建"],
        icon: <StickyNote className="h-4 w-4 text-yellow-500" />,
        run: async () => {
          if (isTauri()) {
            try {
              const created = await api.upsertStickyNote({
                title: "快速便签",
                content: "",
                color: "yellow",
                pinned: true,
                opacity: 0.96,
              });
              await api.openStickyNoteWindow(created.id);
              onClose?.();
            } catch (e) {
              toast(`创建便签失败: ${String(e)}`, "error");
            }
          } else {
            await navigateTool("sticky-notes");
          }
        },
      },
    ];

    const q = query.trim();
    if (!q) return all;
    return all
      .map((a) => ({
        action: a,
        score: Math.max(
          fuzzyScore(q, a.title) * 1.2,
          fuzzyScore(q, a.subtitle) * 0.6,
          ...a.keywords.map((k) => fuzzyScore(q, k)),
        ),
      }))
      .filter((x) => x.score > 0)
      .sort((a, b) => b.score - a.score)
      .map((x) => x.action);
  }, [isWindow, navigateTool, onClose, query, resolvedTheme, setActiveTool, toast, triggerAction, updateSettings]);

  const entries = useMemo<PaletteEntry[]>(() => {
    const out: PaletteEntry[] = [];
    const q = query.trim();

    if (mathResult) {
      out.push({
        key: "calc-result",
        section: "calc",
        title: `= ${mathResult.formatted}`,
        subtitle: `${q} · 回车复制计算结果`,
        badge: "复制",
        icon: <Calculator className="h-4 w-4 text-[var(--accent)]" />,
        run: async () => {
          try {
            await copyText(mathResult.formatted);
            toast(`已复制结果: ${mathResult.formatted}`, "success");
            onClose?.();
          } catch (e) {
            toast(`复制失败: ${String(e)}`, "error");
          }
        },
      });
    }

    const disabled = new Set(settings.disabledTools);
    const pool = [...TOOL_REGISTRY.filter((t) => !disabled.has(t.id)), SETTINGS_META];
    const matchedTools = q
      ? pool
          .map((t) => ({ t, score: scoreTool(q, t) }))
          .filter((x) => x.score > 0)
          .sort((a, b) => b.score - a.score)
          .slice(0, 12)
          .map((x) => x.t)
      : pool.slice(0, 8);

    // When query is empty, show quick actions first, then top tools
    if (!q) {
      for (const act of quickActions) {
        out.push({
          key: act.id,
          section: "action",
          title: act.title,
          subtitle: act.subtitle,
          badge: "动作",
          icon: act.icon,
          run: act.run,
        });
      }
      for (const tool of matchedTools) {
        out.push({
          key: `tool-${tool.id}`,
          section: "tool",
          title: tool.name,
          subtitle: tool.description,
          badge:
            tool.category === "app" ? "应用" : CATEGORY_LABELS[tool.category].label,
          icon: <ToolIcon name={tool.icon} className="h-4 w-4 text-[var(--text-secondary)]" />,
          run: () => navigateTool(tool.id),
        });
      }
    } else {
      for (const tool of matchedTools) {
        out.push({
          key: `tool-${tool.id}`,
          section: "tool",
          title: tool.name,
          subtitle: tool.description,
          badge:
            tool.category === "app" ? "应用" : CATEGORY_LABELS[tool.category].label,
          icon: <ToolIcon name={tool.icon} className="h-4 w-4 text-[var(--text-secondary)]" />,
          run: () => navigateTool(tool.id),
        });
      }
      for (const act of quickActions) {
        out.push({
          key: act.id,
          section: "action",
          title: act.title,
          subtitle: act.subtitle,
          badge: "动作",
          icon: act.icon,
          run: act.run,
        });
      }
    }

    for (const snip of snippets) {
      out.push({
        key: `snip-${snip.id}`,
        section: "snippet",
        title: snip.title,
        subtitle: snip.content.replace(/\s+/g, " ").slice(0, 72),
        badge: snip.keyword ? `/${snip.keyword}` : snip.category || "片段",
        icon: <FileCode2 className="h-4 w-4 text-teal-500" />,
        run: async () => {
          try {
            if (isTauri()) {
              await api.renderAndCopySnippet(snip.id);
            } else {
              let clip = "";
              try {
                clip = await navigator.clipboard.readText();
              } catch {
                // browser clipboard read may be denied
              }
              await copyText(renderSnippetClientSide(snip.content, clip));
            }
            toast(`已渲染并复制片段「${snip.title}」`, "success");
            onClose?.();
          } catch (e) {
            toast(`复制片段失败: ${String(e)}`, "error");
          }
        },
      });
    }

    for (const clip of clips) {
      const label =
        clip.kind === "image"
          ? `图片 ${clip.imageWidth ?? "?"}×${clip.imageHeight ?? "?"}`
          : (clip.preview || clip.content).replace(/\s+/g, " ").slice(0, 76);
      out.push({
        key: `clip-${clip.id}`,
        section: "clipboard",
        title: label || "(空内容)",
        subtitle: `${clip.sourceApp || "剪贴板"} · ${formatRelativeTime(clip.updatedAt || clip.createdAt)}`,
        badge: clip.kind === "code" ? "代码" : clip.kind === "image" ? "图片" : "文本",
        icon: <ClipboardList className="h-4 w-4 text-[var(--text-muted)]" />,
        run: async (opts) => {
          try {
            if (isTauri()) {
              await api.copyClipboardItem(clip.id, Boolean(opts?.shift));
            } else {
              await copyText(clip.content);
            }
            toast(opts?.shift ? "已复制纯文本" : "已复制到剪贴板", "success");
            onClose?.();
          } catch (e) {
            toast(`复制失败: ${String(e)}`, "error");
          }
        },
      });
    }

    return out;
  }, [clips, mathResult, navigateTool, onClose, query, quickActions, settings.disabledTools, snippets, toast]);

  useEffect(() => {
    setSelectedIndex(0);
  }, [query, entries.length]);

  useEffect(() => {
    const container = listRef.current;
    if (!container) return;
    const activeEl = container.querySelector<HTMLElement>(`[data-palette-idx="${selectedIndex}"]`);
    activeEl?.scrollIntoView({ block: "nearest" });
  }, [selectedIndex]);

  const handleKeyDown = (e: React.KeyboardEvent) => {
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    if (e.key === "ArrowDown") {
      e.preventDefault();
      if (entries.length > 0) setSelectedIndex((i) => (i + 1) % entries.length);
    } else if (e.key === "ArrowUp") {
      e.preventDefault();
      if (entries.length > 0) setSelectedIndex((i) => (i - 1 + entries.length) % entries.length);
    } else if (e.key === "Enter") {
      const item = entries[selectedIndex];
      if (item) {
        e.preventDefault();
        void item.run({ shift: e.shiftKey });
      }
    } else if (e.key === "Escape") {
      e.preventDefault();
      if (query) {
        setQuery("");
      } else {
        onClose?.();
      }
    }
  };

  // Group entries preserving order for clean section headers
  const renderedRows = useMemo(() => {
    const nodes: Array<{ type: "header"; section: PaletteSection } | { type: "item"; entry: PaletteEntry; idx: number }> = [];
    let lastSection: PaletteSection | null = null;
    entries.forEach((entry, idx) => {
      if (entry.section !== lastSection) {
        lastSection = entry.section;
        nodes.push({ type: "header", section: entry.section });
      }
      nodes.push({ type: "item", entry, idx });
    });
    return nodes;
  }, [entries]);

  return (
    <div
      onKeyDown={handleKeyDown}
      className={`quick-runner-animate flex flex-col overflow-hidden rounded-[16px] border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-primary)] backdrop-blur-2xl [box-shadow:var(--panel-shadow)] ${className}`}
    >
      {/* Search bar */}
      <div
        data-tauri-drag-region={isWindow ? true : undefined}
        className="flex shrink-0 items-center gap-3 border-b border-[var(--border-subtle)] px-4 py-3"
      >
        <Search className="h-[17px] w-[17px] shrink-0 text-[var(--text-muted)]" />
        <input
          ref={inputRef}
          type="text"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
          placeholder="搜索 29 个工具、快捷动作、剪贴板、片段，或输入算式如 100 km to mi…"
          className="min-w-0 flex-1 border-none bg-transparent text-[14px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none focus-visible:shadow-none"
        />
        {query && (
          <button
            type="button"
            onClick={() => {
              setQuery("");
              inputRef.current?.focus();
            }}
            aria-label="清空搜索"
            className="inline-flex h-5 w-5 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)]"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
        {mode !== "embedded" && onClose && (
          <kbd
            onClick={onClose}
            className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] px-2 py-0.5 font-mono text-[10px] text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
          >
            ESC
          </kbd>
        )}
      </div>

      {/* Results list */}
      <div
        ref={listRef}
        className={`flex-1 overflow-y-auto p-2 ${
          mode === "embedded" ? "max-h-[420px]" : "max-h-[430px]"
        }`}
      >
        {renderedRows.length === 0 ? (
          <div className="py-12 text-center text-[13px] text-[var(--text-muted)]">
            未找到匹配「{query}」的结果
          </div>
        ) : (
          renderedRows.map((row) => {
            if (row.type === "header") {
              return (
                <div
                  key={`hdr-${row.section}`}
                  className="mt-2 mb-1 px-2.5 text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)] uppercase first:mt-0.5"
                >
                  {SECTION_TITLES[row.section]}
                </div>
              );
            }
            const { entry, idx } = row;
            const active = idx === selectedIndex;
            const isCalc = entry.section === "calc";
            return (
              <button
                key={entry.key}
                type="button"
                data-palette-idx={idx}
                onMouseEnter={() => setSelectedIndex(idx)}
                onClick={() => void entry.run()}
                className={`flex w-full cursor-pointer items-center gap-3 rounded-xl px-3 text-left transition-colors ${
                  isCalc ? "py-3" : "py-2"
                } ${
                  active
                    ? "bg-[var(--cindy-surface-selected)] text-[var(--text-primary)]"
                    : "hover:bg-[var(--cindy-surface-hover-soft)]"
                }`}
              >
                <span
                  className={`inline-flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border ${
                    isCalc
                      ? "border-[var(--accent)]/25 bg-[var(--accent)]/10"
                      : "border-[var(--border-subtle)] bg-[var(--cindy-surface-chip)]"
                  }`}
                >
                  {entry.icon}
                </span>
                <div className="min-w-0 flex-1">
                  <div
                    className={`truncate ${
                      isCalc
                        ? "font-mono text-[17px] font-semibold text-[var(--accent)] tabular-nums"
                        : "text-[13px] font-medium text-[var(--text-primary)]"
                    }`}
                  >
                    {entry.title}
                  </div>
                  {entry.subtitle && (
                    <div className="truncate text-[11.5px] text-[var(--text-muted)]">
                      {entry.subtitle}
                    </div>
                  )}
                </div>
                {entry.badge && (
                  <span className="shrink-0 rounded-full bg-[var(--cindy-surface-chip)] px-2.5 py-0.5 text-[10.5px] font-medium text-[var(--text-secondary)]">
                    {entry.badge}
                  </span>
                )}
                {active && (
                  <span className="inline-flex shrink-0 items-center text-[var(--text-secondary)]">
                    {isCalc ? (
                      <Copy className="h-3.5 w-3.5" />
                    ) : (
                      <CornerDownLeft className="h-3.5 w-3.5" />
                    )}
                  </span>
                )}
              </button>
            );
          })
        )}
      </div>

      {/* Footer hints */}
      <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-4 py-2 text-[11px] text-[var(--text-muted)]">
        <div className="flex items-center gap-3">
          <span>
            <kbd className="rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]">
              ↑↓
            </kbd>{" "}
            选择
          </span>
          <span>
            <kbd className="rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]">
              ↵
            </kbd>{" "}
            执行 / 复制
          </span>
          {isTauri() && (
            <span>
              <kbd className="rounded-md border border-[var(--border-color)] bg-[var(--bg-surface)] px-1.5 py-0.5 font-mono text-[10px]">
                ⇧↵
              </kbd>{" "}
              纯文本复制
            </span>
          )}
        </div>
        <span className="font-mono text-[10.5px] tabular-nums">{entries.length} 项</span>
      </div>
    </div>
  );
}

export function CommandPaletteModal() {
  const open = useAppStore((s) => s.paletteOpen);
  const setOpen = useAppStore((s) => s.setPaletteOpen);

  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label="全局命令面板"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) setOpen(false);
      }}
      className="fixed inset-0 z-50 flex items-start justify-center bg-black/32 px-4 pt-[12vh] backdrop-blur-[8px] backdrop-saturate-[115%] dark:bg-black/56"
    >
      <div className="w-full max-w-[640px]">
        <CommandPaletteContent
          mode="modal"
          onClose={() => setOpen(false)}
          className="shadow-[0_24px_60px_-20px_rgba(0,0,0,0.18)] dark:shadow-[0_24px_64px_-16px_rgba(0,0,0,0.65)]"
        />
      </div>
    </div>
  );
}
