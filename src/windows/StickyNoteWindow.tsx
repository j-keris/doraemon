import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { getCurrentWindow } from "@tauri-apps/api/window";
import { Eye, EyeOff, Pencil, X } from "lucide-react";
import { api, isTauri, openExternalUrl } from "@/lib/tauri";
import { registerTauriListeners } from "@/lib/useTauriEvents";
import { useWindowReveal } from "@/lib/useWindowReveal";
import type { StickyNote } from "@/types/tools";

type RenderSafeMarkdownFn = typeof import("@/lib/safeMarkdown")["renderSafeMarkdown"];
let cachedMarkdownRenderer: RenderSafeMarkdownFn | null = null;

const LOCAL_NOTES_KEY = "doraemon.sticky_notes.v1";

const PASTEL_THEMES: Record<
  string,
  { bg: string; header: string; border: string; dot: string; text: string }
> = {
  yellow: {
    bg: "#FEF9C3",
    header: "#FEF08A",
    border: "#EAB30855",
    dot: "#FACC15",
    text: "#422006",
  },
  blue: {
    bg: "#DBEAFE",
    header: "#BFDBFE",
    border: "#3B82F655",
    dot: "#60A5FA",
    text: "#172554",
  },
  green: {
    bg: "#DCFCE7",
    header: "#BBF7D0",
    border: "#22C55E55",
    dot: "#4ADE80",
    text: "#052E16",
  },
  pink: {
    bg: "#FCE7F3",
    header: "#FBCFE8",
    border: "#EC489955",
    dot: "#F472B6",
    text: "#500724",
  },
  purple: {
    bg: "#F3E8FF",
    header: "#E9D5FF",
    border: "#A855F755",
    dot: "#C084FC",
    text: "#3B0764",
  },
  gray: {
    bg: "#F2F2ED",
    header: "#EAEAE4",
    border: "rgba(0, 0, 0, 0.12)",
    dot: "#9B9B93",
    text: "#1F1F1E",
  },
};

const COLOR_KEYS = ["yellow", "blue", "green", "pink", "purple", "gray"] as const;
const OPACITY_PRESETS = [1, 0.88, 0.72] as const;

export default function StickyNoteWindow({ noteId }: { noteId: string }) {
  const [title, setTitle] = useState("便签");
  const [content, setContent] = useState("");
  const [color, setColor] = useState<string>("yellow");
  const [opacity, setOpacity] = useState<number>(0.98);
  const [pinned, setPinned] = useState<boolean>(true);
  const [previewMode, setPreviewMode] = useState(false);
  const [markdownRenderer, setMarkdownRenderer] = useState<RenderSafeMarkdownFn | null>(
    () => cachedMarkdownRenderer,
  );
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState(false);
  const [loaded, setLoaded] = useState(false);

  const saveTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const dirtyRef = useRef(false);
  const savingRef = useRef(false);
  const inFlightSaveRef = useRef<Promise<void> | null>(null);
  const lastSavedUpdatedAtRef = useRef<number | null>(null);
  const titleFocusedRef = useRef(false);
  const latestRef = useRef({ title, content, color, opacity, pinned });
  latestRef.current = { title, content, color, opacity, pinned };

  const persistNow = useCallback(async () => {
    if (saveTimerRef.current) {
      clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    const prev = inFlightSaveRef.current;
    const task = (async () => {
      if (prev) await prev;
      if (!noteId || !dirtyRef.current) return;
      dirtyRef.current = false;
      savingRef.current = true;
      const cur = latestRef.current;
      setSaving(true);
      setSaveError(false);
      try {
        if (isTauri()) {
          // Rust upsert_sticky_note broadcasts doraemon://note-updated to all windows.
          const saved = await api.upsertStickyNote({
            id: noteId,
            title: cur.title || "无标题便签",
            content: cur.content,
            color: cur.color,
            pinned: cur.pinned,
            opacity: cur.opacity,
          });
          lastSavedUpdatedAtRef.current = saved.updatedAt;
        } else {
          const raw = localStorage.getItem(LOCAL_NOTES_KEY);
          const list: StickyNote[] = raw ? JSON.parse(raw) : [];
          const now = Date.now();
          const exists = list.some((n) => n.id === noteId);
          const next = exists
            ? list.map((n) => (n.id === noteId ? { ...n, ...cur, updatedAt: now } : n))
            : [...list, { id: noteId, ...cur, createdAt: now, updatedAt: now }];
          localStorage.setItem(LOCAL_NOTES_KEY, JSON.stringify(next));
          lastSavedUpdatedAtRef.current = now;
        }
      } catch {
        dirtyRef.current = true;
        setSaveError(true);
      } finally {
        savingRef.current = false;
        setSaving(false);
      }
    })();
    inFlightSaveRef.current = task;
    try {
      await task;
    } finally {
      if (inFlightSaveRef.current === task) {
        inFlightSaveRef.current = null;
      }
    }
  }, [noteId]);

  const scheduleSave = useCallback(() => {
    dirtyRef.current = true;
    if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
    saveTimerRef.current = setTimeout(() => {
      void persistNow();
    }, 450);
  }, [persistNow]);

  useEffect(() => {
    let disposed = false;
    let unlisten: (() => void) | undefined;

    const hydrate = (note: StickyNote, fromEvent = false) => {
      if (disposed) return;
      // Preserve an actively cleared title mid-edit instead of snapping to "无标题便签".
      if (!(fromEvent && titleFocusedRef.current && latestRef.current.title === "")) {
        setTitle(note.title);
      }
      setContent(note.content);
      setColor(note.color || "yellow");
      setOpacity(note.opacity || 0.98);
      setPinned(Boolean(note.pinned));
      setLoaded(true);
    };

    if (isTauri()) {
      void api
        .getStickyNote(noteId)
        .then((note) => {
          if (disposed) return;
          if (note) {
            lastSavedUpdatedAtRef.current = note.updatedAt;
            hydrate(note);
          } else {
            setLoaded(true);
          }
        })
        .catch(() => {
          if (!disposed) setLoaded(true);
        });

      unlisten = registerTauriListeners(async (bind) => {
        await bind<StickyNote>("doraemon://note-updated", (payload) => {
          if (disposed || !payload || payload.id !== noteId) return;
          if (dirtyRef.current || savingRef.current) return;
          if (
            lastSavedUpdatedAtRef.current !== null &&
            payload.updatedAt === lastSavedUpdatedAtRef.current
          ) {
            return;
          }
          if (titleFocusedRef.current && latestRef.current.title === "") return;
          lastSavedUpdatedAtRef.current = payload.updatedAt;
          hydrate(payload, true);
        });
      });
    } else {
      try {
        const raw = localStorage.getItem(LOCAL_NOTES_KEY);
        const list: StickyNote[] = raw ? JSON.parse(raw) : [];
        const found = list.find((n) => n.id === noteId);
        if (found) hydrate(found);
        else setLoaded(true);
      } catch {
        setLoaded(true);
      }
    }

    return () => {
      disposed = true;
      unlisten?.();
      if (saveTimerRef.current) clearTimeout(saveTimerRef.current);
      if (dirtyRef.current) void persistNow();
    };
  }, [noteId, persistNow]);

  const closeNote = useCallback(async () => {
    if (inFlightSaveRef.current) await inFlightSaveRef.current;
    if (dirtyRef.current) await persistNow();
    if (!isTauri()) return;
    try {
      await api.closeWindowByLabel(`note-${noteId}`);
    } catch {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().close().catch(() => {});
    }
  }, [noteId, persistNow]);

  const cycleOpacity = () => {
    const idx = OPACITY_PRESETS.findIndex((p) => Math.abs(p - opacity) < 0.06);
    const next = OPACITY_PRESETS[(idx + 1) % OPACITY_PRESETS.length];
    setOpacity(next);
    scheduleSave();
  };

  useEffect(() => {
    if (!previewMode || markdownRenderer) return;
    let cancelled = false;
    void import("@/lib/safeMarkdown")
      .then((mod) => {
        cachedMarkdownRenderer = mod.renderSafeMarkdown;
        if (!cancelled) setMarkdownRenderer(() => mod.renderSafeMarkdown);
      })
      .catch(() => {});
    return () => {
      cancelled = true;
    };
  }, [markdownRenderer, previewMode]);

  const palette = PASTEL_THEMES[color] ?? PASTEL_THEMES.yellow;
  const renderedHtml = useMemo(
    () =>
      previewMode && markdownRenderer
        ? markdownRenderer(content || "*暂无内容*", { blockRemoteImages: true })
        : "",
    [content, markdownRenderer, previewMode],
  );

  const handleHeaderMouseDown = (e: React.MouseEvent<HTMLDivElement>) => {
    if (!isTauri() || e.button !== 0 || e.detail !== 1) return;
    if ((e.target as HTMLElement | null)?.closest("button, input, textarea, select, a")) return;
    void getCurrentWindow().startDragging().catch(() => {});
  };

  const handlePreviewClick = (e: React.MouseEvent<HTMLDivElement>) => {
    const anchor = (e.target as HTMLElement | null)?.closest("a");
    if (!anchor) return;
    const href = anchor.getAttribute("href");
    if (!href || href.startsWith("#")) return;
    e.preventDefault();
    if (/^(https?:|mailto:)/i.test(href)) {
      void openExternalUrl(href).catch(() => {});
    }
  };

  useWindowReveal({
    ready: loaded,
    triggerKey: noteId,
  });

  // Avoid flashing the default yellow theme before the persisted sticky note loads.
  if (isTauri() && !loaded) {
    return null;
  }

  return (
    <div className="flex h-screen w-screen flex-col overflow-hidden bg-transparent px-2.5 pt-2 pb-3">
      <div
        style={{
          backgroundColor: palette.bg,
          borderColor: palette.border,
          color: palette.text,
          opacity,
        }}
        className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[20px] border [box-shadow:var(--floating-panel-shadow)] transition-colors"
      >
      {/* Frameless drag header (single-click only so double-click never maximizes) */}
      <div
        onMouseDown={handleHeaderMouseDown}
        style={{ backgroundColor: palette.header, borderColor: palette.border }}
        className="flex shrink-0 cursor-move items-center justify-between gap-2 border-b px-3 py-2 select-none"
      >
        <input
          type="text"
          value={title}
          onFocus={() => {
            titleFocusedRef.current = true;
          }}
          onChange={(e) => {
            setTitle(e.target.value);
            scheduleSave();
          }}
          onBlur={() => {
            titleFocusedRef.current = false;
            void persistNow();
          }}
          placeholder="便签标题…"
          className="min-w-0 flex-1 border-none bg-transparent text-[12.5px] font-semibold tracking-[-0.01em] placeholder:opacity-45 focus:outline-none focus-visible:shadow-none"
        />

        <div className="flex shrink-0 items-center gap-1">
          <button
            type="button"
            onClick={() => setPreviewMode((v) => !v)}
            title={previewMode ? "切换到编辑" : "Markdown 预览"}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full opacity-70 transition hover:bg-black/10 hover:opacity-100"
          >
            {previewMode ? <Pencil className="h-3.5 w-3.5" /> : <Eye className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            onClick={cycleOpacity}
            title={`不透明度：${Math.round(opacity * 100)}%（点击切换）`}
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full opacity-70 transition hover:bg-black/10 hover:opacity-100"
          >
            <EyeOff className="h-3.5 w-3.5" />
          </button>
          <button
            type="button"
            onClick={() => void closeNote()}
            title="关闭便签窗口"
            className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full opacity-70 transition hover:bg-black/15 hover:opacity-100"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      </div>

      {/* Body */}
      <div className="min-h-0 flex-1 overflow-y-auto p-3">
        {!loaded ? (
          <div className="text-[12px] opacity-55">加载中…</div>
        ) : previewMode ? (
          <div
            onClick={handlePreviewClick}
            onDoubleClick={() => setPreviewMode(false)}
            className="space-y-1.5 text-[13px] leading-relaxed [&_blockquote]:border-l-2 [&_blockquote]:border-current/30 [&_blockquote]:pl-2.5 [&_blockquote]:opacity-80 [&_code]:rounded-[5px] [&_code]:bg-black/10 [&_code]:px-1 [&_code]:font-mono [&_code]:text-[11.5px] [&_h1]:text-[16px] [&_h1]:font-bold [&_h2]:text-[14.5px] [&_h2]:font-semibold [&_li]:ml-4 [&_ol]:list-decimal [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:bg-black/10 [&_pre]:p-2.5 [&_ul]:list-disc"
            dangerouslySetInnerHTML={{ __html: renderedHtml }}
          />
        ) : (
          <textarea
            value={content}
            onChange={(e) => {
              setContent(e.target.value);
              scheduleSave();
            }}
            onBlur={() => void persistNow()}
            placeholder="支持 Markdown 语法，自动保存…"
            className="h-full w-full resize-none border-none bg-transparent text-[13px] leading-relaxed placeholder:opacity-45 focus:outline-none focus-visible:shadow-none"
          />
        )}
      </div>

      {/* Subtle footer with pastel swatches & save status */}
      <div
        style={{ borderColor: palette.border }}
        className="flex shrink-0 items-center justify-between border-t px-3 py-1.5 text-[10.5px]"
      >
        <div className="flex items-center gap-1.5">
          {COLOR_KEYS.map((ck) => (
            <button
              key={ck}
              type="button"
              onClick={() => {
                setColor(ck);
                scheduleSave();
              }}
              aria-label={`颜色 ${ck}`}
              style={{ backgroundColor: PASTEL_THEMES[ck].dot }}
              className={`h-3.5 w-3.5 cursor-pointer rounded-full border border-black/20 transition-transform ${
                color === ck ? "scale-120 ring-1 ring-black/45" : "opacity-75 hover:opacity-100"
              }`}
            />
          ))}
        </div>
        <span className={saveError ? "font-medium text-rose-700" : "opacity-55"}>
          {saving ? "保存中…" : saveError ? "保存失败" : `${Math.round(opacity * 100)}% · 已保存`}
        </span>
      </div>
      </div>
    </div>
  );
}
