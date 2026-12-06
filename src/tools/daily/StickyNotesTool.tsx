import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Columns2,
  ExternalLink,
  Eye,
  LayoutGrid,
  List,
  Pencil,
  Pin,
  PinOff,
  Plus,
  Search,
  StickyNote as StickyNoteIcon,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  ToolShell,
  formatRelativeTime,
} from "@/components/ui";
import { renderSafeMarkdown } from "@/lib/safeMarkdown";
import { api, isTauri, openExternalUrl } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { StickyNote, StickyNoteInput } from "@/types/tools";

type NoteColor = "yellow" | "blue" | "green" | "pink" | "purple" | "gray";
type EditorMode = "edit" | "split" | "preview";
type ListLayout = "list" | "grid";

const LOCAL_NOTES_KEY = "doraemon.sticky_notes.v1";

const NOTE_COLORS: Record<
  NoteColor,
  { label: string; dot: string; card: string; activeRing: string; editorBg: string }
> = {
  yellow: {
    label: "暖黄",
    dot: "bg-amber-400",
    card: "bg-amber-50/90 border-amber-200/80 dark:bg-amber-950/35 dark:border-amber-700/40",
    activeRing: "ring-2 ring-amber-400/70",
    editorBg: "bg-amber-50/40 dark:bg-amber-950/15",
  },
  blue: {
    label: "天蓝",
    dot: "bg-sky-400",
    card: "bg-sky-50/90 border-sky-200/80 dark:bg-sky-950/35 dark:border-sky-700/40",
    activeRing: "ring-2 ring-sky-400/70",
    editorBg: "bg-sky-50/40 dark:bg-sky-950/15",
  },
  green: {
    label: "薄荷",
    dot: "bg-emerald-400",
    card: "bg-emerald-50/90 border-emerald-200/80 dark:bg-emerald-950/35 dark:border-emerald-700/40",
    activeRing: "ring-2 ring-emerald-400/70",
    editorBg: "bg-emerald-50/40 dark:bg-emerald-950/15",
  },
  pink: {
    label: "樱粉",
    dot: "bg-rose-400",
    card: "bg-rose-50/90 border-rose-200/80 dark:bg-rose-950/35 dark:border-rose-700/40",
    activeRing: "ring-2 ring-rose-400/70",
    editorBg: "bg-rose-50/40 dark:bg-rose-950/15",
  },
  purple: {
    label: "薰衣草",
    dot: "bg-violet-400",
    card: "bg-violet-50/90 border-violet-200/80 dark:bg-violet-950/35 dark:border-violet-700/40",
    activeRing: "ring-2 ring-violet-400/70",
    editorBg: "bg-violet-50/40 dark:bg-violet-950/15",
  },
  gray: {
    label: "雾灰",
    dot: "bg-zinc-400",
    card: "bg-zinc-100/90 border-zinc-200/90 dark:bg-zinc-800/60 dark:border-zinc-700/70",
    activeRing: "ring-2 ring-zinc-400/70",
    editorBg: "bg-zinc-50/60 dark:bg-zinc-900/30",
  },
};

const COLOR_KEYS: NoteColor[] = ["yellow", "blue", "green", "pink", "purple", "gray"];

function getColorStyle(color: string) {
  return NOTE_COLORS[(color as NoteColor) in NOTE_COLORS ? (color as NoteColor) : "yellow"];
}

function sortNotes(list: StickyNote[]): StickyNote[] {
  return [...list].sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    return b.updatedAt - a.updatedAt;
  });
}

function loadLocalNotes(): StickyNote[] {
  try {
    const raw = localStorage.getItem(LOCAL_NOTES_KEY);
    if (!raw) {
      const now = Date.now();
      return [
        {
          id: "welcome-note",
          title: "欢迎使用桌面便签",
          content:
            "支持 **Markdown** 实时预览、颜色标签、置顶与透明度调节。\n\n- [x] 自动保存（防抖）\n- [ ] 点击右上角 **弹出悬浮窗** 置顶到桌面\n- 支持 `代码块`、表格、任务清单与安全链接",
          color: "yellow",
          pinned: true,
          opacity: 1,
          createdAt: now,
          updatedAt: now,
        },
      ];
    }
    const parsed = JSON.parse(raw) as StickyNote[];
    return Array.isArray(parsed) ? sortNotes(parsed) : [];
  } catch {
    return [];
  }
}

function saveLocalNotes(notes: StickyNote[]): void {
  try {
    localStorage.setItem(LOCAL_NOTES_KEY, JSON.stringify(notes));
  } catch {
    // ignore storage quota errors
  }
}

function deriveTitleFromText(text: string): string {
  const firstLine = text
    .split(/\r?\n/)
    .map((l) => l.replace(/^#+\s*/, "").trim())
    .find(Boolean);
  if (!firstLine) return "未命名便签";
  return firstLine.length > 28 ? `${firstLine.slice(0, 28)}…` : firstLine;
}

const MARKDOWN_PROSE_CLASS =
  "text-[13px] leading-relaxed text-[var(--text-primary)] break-words " +
  "[&_h1]:mb-2 [&_h1]:mt-3 [&_h1]:text-[18px] [&_h1]:font-semibold " +
  "[&_h2]:mb-1.5 [&_h2]:mt-2.5 [&_h2]:text-[15px] [&_h2]:font-semibold " +
  "[&_h3]:mb-1 [&_h3]:mt-2 [&_h3]:text-[13.5px] [&_h3]:font-semibold " +
  "[&_p]:my-1.5 [&_ul]:my-1.5 [&_ul]:list-disc [&_ul]:pl-5 [&_ol]:my-1.5 [&_ol]:list-decimal [&_ol]:pl-5 " +
  "[&_li]:my-0.5 [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--accent)]/50 [&_blockquote]:pl-3 [&_blockquote]:italic [&_blockquote]:text-[var(--text-secondary)] " +
  "[&_code]:rounded [&_code]:bg-black/8 [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] dark:[&_code]:bg-white/10 " +
  "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-lg [&_pre]:bg-black/8 [&_pre]:p-3 dark:[&_pre]:bg-black/35 [&_pre_code]:bg-transparent [&_pre_code]:p-0 " +
  "[&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-[var(--border-color)] [&_th]:bg-black/5 [&_th]:px-2 [&_th]:py-1 [&_th]:text-left dark:[&_th]:bg-white/5 " +
  "[&_td]:border [&_td]:border-[var(--border-color)] [&_td]:px-2 [&_td]:py-1 [&_hr]:my-3 [&_hr]:border-[var(--border-color)]";

export default function StickyNotesTool() {
  const toast = useAppStore((s) => s.toast);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);

  const [notes, setNotes] = useState<StickyNote[]>([]);
  const [loading, setLoading] = useState(true);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [search, setSearch] = useState("");
  const [editorMode, setEditorMode] = useState<EditorMode>("split");
  const [layout, setLayout] = useState<ListLayout>("list");
  const [saveState, setSaveState] = useState<"idle" | "saving" | "saved">("idle");
  const [confirmDeleteId, setConfirmDeleteId] = useState<string | null>(null);

  // Draft fields for active note
  const [draftTitle, setDraftTitle] = useState("");
  const [draftContent, setDraftContent] = useState("");
  const [draftColor, setDraftColor] = useState<NoteColor>("yellow");
  const [draftPinned, setDraftPinned] = useState(false);
  const [draftOpacity, setDraftOpacity] = useState(1);

  const dirtyRef = useRef(false);
  const saveTimerRef = useRef<number | null>(null);
  const latestDraftRef = useRef<StickyNoteInput | null>(null);
  const lastSavedNoteRef = useRef<StickyNote | null>(null);
  const selectedIdRef = useRef<string | null>(null);
  selectedIdRef.current = selectedId;
  const notesRef = useRef(notes);
  notesRef.current = notes;

  const hydrateDraft = useCallback((note: StickyNote | null) => {
    dirtyRef.current = false;
    latestDraftRef.current = null;
    if (!note) {
      setDraftTitle("");
      setDraftContent("");
      setDraftColor("yellow");
      setDraftPinned(false);
      setDraftOpacity(1);
      return;
    }
    setDraftTitle(note.title);
    setDraftContent(note.content);
    setDraftColor(
      (note.color as NoteColor) in NOTE_COLORS ? (note.color as NoteColor) : "yellow",
    );
    setDraftPinned(note.pinned);
    setDraftOpacity(Math.min(1, Math.max(0.35, note.opacity || 1)));
  }, []);

  const persistNote = useCallback(
    async (input: StickyNoteInput): Promise<StickyNote | null> => {
      setSaveState("saving");
      try {
        let saved: StickyNote;
        if (isTauri()) {
          saved = await api.upsertStickyNote(input);
          lastSavedNoteRef.current = saved;
          const hasNewerLocalEdit =
            latestDraftRef.current !== null && latestDraftRef.current !== input;
          setNotes((prev) => {
            const exists = prev.some((n) => n.id === saved.id);
            if (exists && hasNewerLocalEdit && selectedIdRef.current === saved.id) {
              // Preserve the newer unsaved draft already shown on the active card
              return prev;
            }
            const next = exists
              ? prev.map((n) => (n.id === saved.id ? saved : n))
              : [saved, ...prev];
            return sortNotes(next);
          });
          if (!hasNewerLocalEdit) {
            dirtyRef.current = false;
            latestDraftRef.current = null;
            setSaveState("saved");
          }
        } else {
          const now = Date.now();
          const id =
            input.id || `note-${now}-${Math.random().toString(36).slice(2, 7)}`;
          saved = {
            id,
            title: input.title,
            content: input.content,
            color: input.color,
            pinned: Boolean(input.pinned),
            opacity: input.opacity ?? 1,
            createdAt: now,
            updatedAt: now,
          };
          const hasNewerLocalEdit =
            latestDraftRef.current !== null && latestDraftRef.current !== input;
          setNotes((prev) => {
            const existing = prev.find((n) => n.id === id);
            if (existing) saved.createdAt = existing.createdAt;
            const next = sortNotes(
              existing ? prev.map((n) => (n.id === id ? saved : n)) : [saved, ...prev],
            );
            saveLocalNotes(next);
            return next;
          });
          if (!hasNewerLocalEdit) {
            dirtyRef.current = false;
            latestDraftRef.current = null;
            setSaveState("saved");
          }
        }
        return saved;
      } catch (e) {
        setSaveState("idle");
        toast(`保存便签失败: ${String(e)}`, "error");
        return null;
      }
    },
    [toast],
  );

  const flushPendingSave = useCallback(async () => {
    if (saveTimerRef.current !== null) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
    }
    if (dirtyRef.current && latestDraftRef.current) {
      await persistNote(latestDraftRef.current);
    }
  }, [persistNote]);

  const scheduleSave = useCallback(
    (input: StickyNoteInput, immediate = false) => {
      dirtyRef.current = true;
      latestDraftRef.current = input;
      setSaveState("saving");
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
        saveTimerRef.current = null;
      }
      if (immediate) {
        void persistNote(input);
        return;
      }
      saveTimerRef.current = window.setTimeout(() => {
        saveTimerRef.current = null;
        if (latestDraftRef.current) {
          void persistNote(latestDraftRef.current);
        }
      }, 450);
    },
    [persistNote],
  );

  // Initial load
  useEffect(() => {
    let active = true;
    void (async () => {
      try {
        const list = isTauri() ? sortNotes(await api.listStickyNotes()) : loadLocalNotes();
        if (!active) return;
        setNotes(list);
        if (list.length > 0 && !selectedIdRef.current) {
          setSelectedId(list[0].id);
          hydrateDraft(list[0]);
        }
      } catch (e) {
        toast(`加载便签失败: ${String(e)}`, "error");
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      if (saveTimerRef.current !== null) {
        window.clearTimeout(saveTimerRef.current);
      }
      if (dirtyRef.current && latestDraftRef.current) {
        void persistNote(latestDraftRef.current);
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  // Listen for note edits in Tauri (including floating windows, palette, and self-echoes)
  useEffect(() => {
    if (!isTauri()) return;
    let disposed = false;
    let unlisten: (() => void) | undefined;
    void import("@tauri-apps/api/event")
      .then(({ listen }) => {
        if (disposed) return;
        return listen<StickyNote>("doraemon://note-updated", (event) => {
          if (disposed) return;
          const updated = event.payload;
          if (!updated?.id) return;
          const isActive = selectedIdRef.current === updated.id;
          const isActiveDirty = isActive && dirtyRef.current;

          setNotes((prev) => {
            const exists = prev.some((n) => n.id === updated.id);
            if (exists && isActiveDirty) {
              // Keep active unsaved edits on the card; avoid reverting on stale save echo
              return prev;
            }
            return sortNotes(
              exists ? prev.map((n) => (n.id === updated.id ? updated : n)) : [updated, ...prev],
            );
          });

          if (!isActive || isActiveDirty) return;

          const lastSelf = lastSavedNoteRef.current;
          const isSelfEcho =
            lastSelf !== null &&
            lastSelf.id === updated.id &&
            lastSelf.updatedAt === updated.updatedAt &&
            lastSelf.title === updated.title &&
            lastSelf.content === updated.content &&
            lastSelf.color === updated.color &&
            lastSelf.pinned === updated.pinned &&
            lastSelf.opacity === updated.opacity;
          if (!isSelfEcho) {
            hydrateDraft(updated);
          }
        }).then((fn) => {
          if (disposed) {
            fn();
          } else {
            unlisten = fn;
          }
        });
      })
      .catch(() => {});
    return () => {
      disposed = true;
      unlisten?.();
    };
  }, [hydrateDraft]);

  const createNote = useCallback(
    async (initial?: { title?: string; content?: string; color?: NoteColor }) => {
      await flushPendingSave();
      const input: StickyNoteInput = {
        id: null,
        title: initial?.title ?? "未命名便签",
        content: initial?.content ?? "",
        color: initial?.color ?? "yellow",
        pinned: false,
        opacity: 1,
      };
      const created = await persistNote(input);
      if (created) {
        setSelectedId(created.id);
        hydrateDraft(created);
        setConfirmDeleteId(null);
      }
    },
    [flushPendingSave, hydrateDraft, persistNote],
  );

  // Consume handoff text -> create a new note automatically
  useEffect(() => {
    if (handoff?.target !== "sticky-notes") return;
    const item = consumeHandoff("sticky-notes");
    if (!item?.text) return;
    void createNote({
      title: deriveTitleFromText(item.text),
      content: item.text,
      color: "blue",
    }).then(() => {
      toast("已从其他工具创建新便签", "success");
    });
  }, [handoff, consumeHandoff, createNote, toast]);

  const handleSelectNote = async (note: StickyNote) => {
    if (note.id === selectedId) return;
    await flushPendingSave();
    setSelectedId(note.id);
    hydrateDraft(note);
    setConfirmDeleteId(null);
    setSaveState("idle");
  };

  const updateDraft = (
    patch: Partial<{
      title: string;
      content: string;
      color: NoteColor;
      pinned: boolean;
      opacity: number;
    }>,
    immediate = false,
  ) => {
    if (!selectedId) return;
    const nextTitle = patch.title ?? draftTitle;
    const nextContent = patch.content ?? draftContent;
    const nextColor = patch.color ?? draftColor;
    const nextPinned = patch.pinned ?? draftPinned;
    const nextOpacity = patch.opacity ?? draftOpacity;

    if (patch.title !== undefined) setDraftTitle(nextTitle);
    if (patch.content !== undefined) setDraftContent(nextContent);
    if (patch.color !== undefined) setDraftColor(nextColor);
    if (patch.pinned !== undefined) setDraftPinned(nextPinned);
    if (patch.opacity !== undefined) setDraftOpacity(nextOpacity);

    // Keep sidebar card visually in sync while typing
    setNotes((prev) =>
      prev.map((n) =>
        n.id === selectedId
          ? {
              ...n,
              title: nextTitle,
              content: nextContent,
              color: nextColor,
              pinned: nextPinned,
              opacity: nextOpacity,
            }
          : n,
      ),
    );

    scheduleSave(
      {
        id: selectedId,
        title: nextTitle,
        content: nextContent,
        color: nextColor,
        pinned: nextPinned,
        opacity: nextOpacity,
      },
      immediate,
    );
  };

  const handleDeleteNote = async (id: string) => {
    if (saveTimerRef.current !== null && selectedId === id) {
      window.clearTimeout(saveTimerRef.current);
      saveTimerRef.current = null;
      dirtyRef.current = false;
      latestDraftRef.current = null;
    }
    try {
      if (isTauri()) {
        await api.deleteStickyNote(id);
      }
      const next = notesRef.current.filter((n) => n.id !== id);
      notesRef.current = next;
      setNotes(next);
      if (!isTauri()) saveLocalNotes(next);
      if (selectedIdRef.current === id) {
        const fallback = next[0] ?? null;
        setSelectedId(fallback?.id ?? null);
        hydrateDraft(fallback);
      }
      setConfirmDeleteId(null);
      toast("已删除便签", "success");
    } catch (e) {
      toast(`删除失败: ${String(e)}`, "error");
    }
  };

  const handlePopOut = async () => {
    if (!selectedId) return;
    await flushPendingSave();
    if (!isTauri()) {
      toast("独立悬浮窗需在桌面端（pnpm tauri dev）中使用", "info");
      return;
    }
    try {
      await api.openStickyNoteWindow(selectedId);
      toast("已弹出独立悬浮便签窗", "success");
    } catch (e) {
      toast(`打开悬浮窗失败: ${String(e)}`, "error");
    }
  };

  const filteredNotes = useMemo(() => {
    const q = search.trim().toLowerCase();
    if (!q) return notes;
    return notes.filter(
      (n) =>
        n.title.toLowerCase().includes(q) || n.content.toLowerCase().includes(q),
    );
  }, [notes, search]);

  const activeNote = useMemo(
    () => notes.find((n) => n.id === selectedId) ?? null,
    [notes, selectedId],
  );

  const previewHtml = useMemo(
    () => renderSafeMarkdown(draftContent, { blockRemoteImages: true }),
    [draftContent],
  );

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

  const activeStyle = getColorStyle(draftColor);

  return (
    <ToolShell
      title="桌面便签"
      description="彩色 Markdown 便签，自动保存并支持弹出独立置顶悬浮窗"
      fullHeight
      actions={
        <>
          <Badge tone="neutral">{notes.length} 条便签</Badge>
          <Button variant="primary" onClick={() => void createNote()}>
            <Plus className="h-3.5 w-3.5" />
            新建便签
          </Button>
        </>
      }
    >
      <div className="flex h-full min-h-0 gap-4">
        {/* Left: Notes List / Grid */}
        <div className="flex w-72 shrink-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
          <div className="flex items-center gap-1.5 border-b border-[var(--border-color)] p-2.5">
            <div className="relative flex-1">
              <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
              <input
                type="text"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
                placeholder="搜索标题或内容..."
                className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] py-1.5 pr-2.5 pl-8 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />
            </div>
            <div className="flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
              <button
                type="button"
                title="列表视图"
                onClick={() => setLayout("list")}
                className={`rounded-md p-1 transition ${
                  layout === "list"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <List className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                title="卡片网格"
                onClick={() => setLayout("grid")}
                className={`rounded-md p-1 transition ${
                  layout === "grid"
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                    : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="flex-1 overflow-y-auto p-2.5">
            {loading ? (
              <div className="py-10 text-center text-[12px] text-[var(--text-muted)]">
                加载便签中...
              </div>
            ) : filteredNotes.length === 0 ? (
              <div className="py-10 text-center text-[12px] text-[var(--text-muted)]">
                {search.trim() ? "没有匹配的便签" : "暂无便签，点击右上角新建"}
              </div>
            ) : (
              <div className={layout === "grid" ? "grid grid-cols-2 gap-2" : "flex flex-col gap-2"}>
                {filteredNotes.map((note) => {
                  const style = getColorStyle(note.color);
                  const isActive = note.id === selectedId;
                  const snippet = note.content
                    .replace(/[#*_`>\-[\]]+/g, " ")
                    .replace(/\s+/g, " ")
                    .trim();
                  return (
                    <button
                      key={note.id}
                      type="button"
                      onClick={() => void handleSelectNote(note)}
                      className={`group flex flex-col rounded-xl border p-2.5 text-left transition ${style.card} ${
                        isActive ? style.activeRing : "hover:brightness-97 dark:hover:brightness-110"
                      }`}
                    >
                      <div className="flex items-start justify-between gap-1.5">
                        <span className="line-clamp-1 text-[12.5px] font-semibold text-[var(--text-primary)]">
                          {note.title || "未命名便签"}
                        </span>
                        {note.pinned && (
                          <Pin className="mt-0.5 h-3 w-3 shrink-0 text-[var(--accent)]" />
                        )}
                      </div>
                      <p
                        className={`mt-1 text-[11.5px] text-[var(--text-secondary)] ${
                          layout === "grid" ? "line-clamp-3 min-h-[3em]" : "line-clamp-2"
                        }`}
                      >
                        {snippet || "空白便签"}
                      </p>
                      <div className="mt-2 flex items-center justify-between text-[10.5px] text-[var(--text-muted)]">
                        <span>{formatRelativeTime(note.updatedAt)}</span>
                        {note.opacity < 0.99 && (
                          <span>{Math.round(note.opacity * 100)}%</span>
                        )}
                      </div>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* Right: Editor & Markdown Preview */}
        <div
          className={`flex min-w-0 flex-1 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] ${
            activeNote ? activeStyle.editorBg : ""
          }`}
        >
          {!activeNote ? (
            <div className="flex flex-1 items-center justify-center p-8">
              <EmptyState
                icon={<StickyNoteIcon className="h-10 w-10" />}
                title="选择或新建一条便签"
                description="支持 Markdown 编辑预览、6 种柔和配色、透明度调节以及桌面置顶悬浮窗。"
                action={
                  <Button variant="primary" onClick={() => void createNote()}>
                    <Plus className="h-3.5 w-3.5" />
                    新建便签
                  </Button>
                }
              />
            </div>
          ) : (
            <>
              {/* Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-color)] bg-[var(--bg-surface)]/80 px-4 py-2.5 backdrop-blur">
                <div className="flex items-center gap-3">
                  {/* Color swatches */}
                  <div className="flex items-center gap-1.5" role="group" aria-label="便签颜色">
                    {COLOR_KEYS.map((key) => (
                      <button
                        key={key}
                        type="button"
                        title={NOTE_COLORS[key].label}
                        onClick={() => updateDraft({ color: key }, true)}
                        className={`h-4 w-4 rounded-full transition ${NOTE_COLORS[key].dot} ${
                          draftColor === key
                            ? "scale-110 ring-2 ring-[var(--text-primary)] ring-offset-2 ring-offset-[var(--bg-surface)]"
                            : "opacity-75 hover:opacity-100"
                        }`}
                      />
                    ))}
                  </div>

                  <div className="h-4 w-px bg-[var(--border-color)]" />

                  {/* Opacity slider */}
                  <label className="flex items-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                    <span>透明度</span>
                    <input
                      type="range"
                      min={0.4}
                      max={1}
                      step={0.05}
                      value={draftOpacity}
                      onChange={(e) => updateDraft({ opacity: Number(e.target.value) })}
                      className="h-1.5 w-16 cursor-pointer accent-[var(--accent)]"
                    />
                    <span className="w-8 font-mono tabular-nums">
                      {Math.round(draftOpacity * 100)}%
                    </span>
                  </label>
                </div>

                <div className="flex items-center gap-1.5">
                  {/* Editor mode switch */}
                  <div className="flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
                    {(
                      [
                        ["edit", "编辑", Pencil],
                        ["split", "分栏", Columns2],
                        ["preview", "预览", Eye],
                      ] as const
                    ).map(([mode, label, Icon]) => (
                      <button
                        key={mode}
                        type="button"
                        onClick={() => setEditorMode(mode)}
                        className={`inline-flex items-center gap-1 rounded-md px-2 py-1 text-[11px] font-medium transition ${
                          editorMode === mode
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <Icon className="h-3 w-3" />
                        {label}
                      </button>
                    ))}
                  </div>

                  <Button
                    size="xs"
                    variant={draftPinned ? "primary" : "secondary"}
                    title={draftPinned ? "取消置顶" : "置顶便签"}
                    onClick={() => updateDraft({ pinned: !draftPinned }, true)}
                  >
                    {draftPinned ? (
                      <PinOff className="h-3.5 w-3.5" />
                    ) : (
                      <Pin className="h-3.5 w-3.5" />
                    )}
                    {draftPinned ? "已置顶" : "置顶"}
                  </Button>

                  <CopyButton text={draftContent} size="xs" label="复制" />

                  <Button size="xs" variant="secondary" onClick={() => void handlePopOut()}>
                    <ExternalLink className="h-3.5 w-3.5" />
                    弹出独立悬浮窗
                  </Button>

                  {confirmDeleteId === activeNote.id ? (
                    <div className="flex items-center gap-1">
                      <Button
                        size="xs"
                        variant="danger"
                        onClick={() => void handleDeleteNote(activeNote.id)}
                      >
                        确认删除
                      </Button>
                      <Button
                        size="xs"
                        variant="ghost"
                        onClick={() => setConfirmDeleteId(null)}
                      >
                        取消
                      </Button>
                    </div>
                  ) : (
                    <Button
                      size="xs"
                      variant="ghost"
                      title="删除便签"
                      onClick={() => setConfirmDeleteId(activeNote.id)}
                      className="text-rose-500 hover:bg-rose-500/10 hover:text-rose-600"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>

              {/* Title bar */}
              <div className="flex items-center justify-between gap-3 border-b border-[var(--border-color)]/60 px-5 py-2.5">
                <input
                  type="text"
                  value={draftTitle}
                  onChange={(e) => updateDraft({ title: e.target.value })}
                  placeholder="输入便签标题..."
                  className="min-w-0 flex-1 bg-transparent text-[16px] font-semibold text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
                />
                <span className="shrink-0 text-[11px] text-[var(--text-muted)]">
                  {saveState === "saving"
                    ? "保存中..."
                    : saveState === "saved"
                      ? "已自动保存"
                      : `${draftContent.length} 字`}
                </span>
              </div>

              {/* Body */}
              <div
                className="flex min-h-0 flex-1 divide-x divide-[var(--border-color)]/70 transition-opacity"
                style={{ opacity: draftOpacity }}
              >
                {(editorMode === "edit" || editorMode === "split") && (
                  <textarea
                    value={draftContent}
                    onChange={(e) => updateDraft({ content: e.target.value })}
                    placeholder="支持 Markdown 语法：# 标题、**加粗**、- [ ] 待办、```代码块```..."
                    spellCheck={false}
                    className={`h-full resize-none bg-transparent p-5 font-mono text-[13px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none ${
                      editorMode === "split" ? "w-1/2" : "w-full"
                    }`}
                  />
                )}
                {(editorMode === "preview" || editorMode === "split") && (
                  <div
                    onClick={handlePreviewClick}
                    className={`h-full overflow-y-auto p-5 ${
                      editorMode === "split" ? "w-1/2" : "w-full"
                    }`}
                  >
                    {draftContent.trim() ? (
                      <div
                        className={MARKDOWN_PROSE_CLASS}
                        dangerouslySetInnerHTML={{ __html: previewHtml }}
                      />
                    ) : (
                      <p className="text-[12.5px] italic text-[var(--text-muted)]">
                        空白内容，开始输入后将在此实时预览 Markdown（已自动过滤原始 HTML 与不安全链接）。
                      </p>
                    )}
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
    </ToolShell>
  );
}
