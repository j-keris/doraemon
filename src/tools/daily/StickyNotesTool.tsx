import React, { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from "react";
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
  StickyNote as StickyNoteIcon,
  Trash2,
} from "lucide-react";
import {
  Badge,
  Button,
  CopyButton,
  EmptyState,
  SearchInput,
  SegmentedControl,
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
    card: "bg-amber-50/85 border-amber-200/75 dark:bg-amber-500/[0.09] dark:border-amber-400/22",
    activeRing: "border-amber-400/80 ring-2 ring-amber-400/35 dark:border-amber-400/55 dark:ring-amber-400/25",
    editorBg: "bg-amber-50/35 dark:bg-amber-500/[0.04]",
  },
  blue: {
    label: "天蓝",
    dot: "bg-sky-400",
    card: "bg-sky-50/85 border-sky-200/75 dark:bg-sky-500/[0.09] dark:border-sky-400/22",
    activeRing: "border-sky-400/80 ring-2 ring-sky-400/35 dark:border-sky-400/55 dark:ring-sky-400/25",
    editorBg: "bg-sky-50/35 dark:bg-sky-500/[0.04]",
  },
  green: {
    label: "薄荷",
    dot: "bg-emerald-400",
    card: "bg-emerald-50/85 border-emerald-200/75 dark:bg-emerald-500/[0.09] dark:border-emerald-400/22",
    activeRing: "border-emerald-400/80 ring-2 ring-emerald-400/35 dark:border-emerald-400/55 dark:ring-emerald-400/25",
    editorBg: "bg-emerald-50/35 dark:bg-emerald-500/[0.04]",
  },
  pink: {
    label: "樱粉",
    dot: "bg-rose-400",
    card: "bg-rose-50/85 border-rose-200/75 dark:bg-rose-500/[0.09] dark:border-rose-400/22",
    activeRing: "border-rose-400/80 ring-2 ring-rose-400/35 dark:border-rose-400/55 dark:ring-rose-400/25",
    editorBg: "bg-rose-50/35 dark:bg-rose-500/[0.04]",
  },
  purple: {
    label: "薰衣草",
    dot: "bg-violet-400",
    card: "bg-violet-50/85 border-violet-200/75 dark:bg-violet-500/[0.09] dark:border-violet-400/22",
    activeRing: "border-violet-400/80 ring-2 ring-violet-400/35 dark:border-violet-400/55 dark:ring-violet-400/25",
    editorBg: "bg-violet-50/35 dark:bg-violet-500/[0.04]",
  },
  gray: {
    label: "雾灰",
    dot: "bg-slate-400",
    card: "bg-[var(--bg-subtle)] border-[var(--border-color)]",
    activeRing: "border-[var(--accent-border)] ring-2 ring-[var(--accent-soft)]",
    editorBg: "bg-[var(--bg-subtle)]/40",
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
  "[&_li]:my-0.5 [&_blockquote]:my-2 [&_blockquote]:border-l-2 [&_blockquote]:border-[var(--accent)]/60 [&_blockquote]:pl-3 [&_blockquote]:italic [&_blockquote]:text-[var(--text-secondary)] " +
  "[&_code]:rounded-[5px] [&_code]:bg-[var(--bg-chip)] [&_code]:px-1 [&_code]:py-0.5 [&_code]:font-mono [&_code]:text-[12px] " +
  "[&_pre]:my-2 [&_pre]:overflow-x-auto [&_pre]:rounded-xl [&_pre]:border [&_pre]:border-[var(--border-subtle)] [&_pre]:bg-[var(--bg-subtle)] [&_pre]:p-3 [&_pre_code]:bg-transparent [&_pre_code]:p-0 " +
  "[&_table]:my-2 [&_table]:w-full [&_table]:border-collapse [&_th]:border [&_th]:border-[var(--border-color)] [&_th]:bg-[var(--bg-subtle)] [&_th]:px-2 [&_th]:py-1 [&_th]:text-left " +
  "[&_td]:border [&_td]:border-[var(--border-color)] [&_td]:px-2 [&_td]:py-1 [&_hr]:my-3 [&_hr]:border-[var(--border-subtle)]";

const StickyNoteSidebarCard = React.memo(function StickyNoteSidebarCard({
  note,
  isActive,
  layout,
  onSelect,
}: {
  note: StickyNote;
  isActive: boolean;
  layout: ListLayout;
  onSelect: (note: StickyNote) => void;
}) {
  const style = getColorStyle(note.color);
  const snippet = useMemo(
    () =>
      note.content
        .slice(0, 240)
        .replace(/[#*_`>\-[\]]+/g, " ")
        .replace(/\s+/g, " ")
        .trim(),
    [note.content],
  );

  return (
    <button
      type="button"
      onClick={() => onSelect(note)}
      className={`group flex cursor-pointer flex-col rounded-xl border p-2.5 text-left transition ${style.card} ${
        isActive ? style.activeRing : "hover:brightness-97 dark:hover:brightness-110"
      }`}
    >
      <div className="flex items-start justify-between gap-1.5">
        <span className="line-clamp-1 text-[12.5px] font-semibold text-[var(--text-primary)]">
          {note.title || "未命名便签"}
        </span>
        {note.pinned && <Pin className="mt-0.5 h-3 w-3 shrink-0 text-[var(--accent)]" />}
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
        {note.opacity < 0.99 && <span>{Math.round(note.opacity * 100)}%</span>}
      </div>
    </button>
  );
});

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
  const sidebarSyncTimerRef = useRef<number | null>(null);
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
    if (sidebarSyncTimerRef.current !== null) {
      window.clearTimeout(sidebarSyncTimerRef.current);
      sidebarSyncTimerRef.current = null;
    }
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
      if (sidebarSyncTimerRef.current !== null) {
        window.clearTimeout(sidebarSyncTimerRef.current);
      }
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

  const handleSelectNote = useCallback(
    async (note: StickyNote) => {
      if (note.id === selectedIdRef.current) return;
      await flushPendingSave();
      setSelectedId(note.id);
      hydrateDraft(note);
      setConfirmDeleteId(null);
      setSaveState("idle");
    },
    [flushPendingSave, hydrateDraft],
  );

  const handleSelectNoteSync = useCallback(
    (note: StickyNote) => {
      void handleSelectNote(note);
    },
    [handleSelectNote],
  );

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

    const targetId = selectedId;
    const applySidebarSync = () => {
      setNotes((prev) =>
        prev.map((n) =>
          n.id === targetId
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
    };

    if (sidebarSyncTimerRef.current !== null) {
      window.clearTimeout(sidebarSyncTimerRef.current);
      sidebarSyncTimerRef.current = null;
    }
    // Immediate visual sync for color/pin/opacity toggles; debounced sync while typing text
    if (immediate || patch.color !== undefined || patch.pinned !== undefined || patch.opacity !== undefined) {
      applySidebarSync();
    } else {
      sidebarSyncTimerRef.current = window.setTimeout(() => {
        sidebarSyncTimerRef.current = null;
        applySidebarSync();
      }, 200);
    }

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
    if (sidebarSyncTimerRef.current !== null && selectedId === id) {
      window.clearTimeout(sidebarSyncTimerRef.current);
      sidebarSyncTimerRef.current = null;
    }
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

  const deferredDraftContent = useDeferredValue(draftContent);

  const previewHtml = useMemo(() => {
    if (editorMode === "edit" || !deferredDraftContent.trim()) return "";
    return renderSafeMarkdown(deferredDraftContent, { blockRemoteImages: true });
  }, [editorMode, deferredDraftContent]);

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
          <Button size="sm" variant="primary" onClick={() => void createNote()}>
            <Plus className="h-3.5 w-3.5" />
            新建便签
          </Button>
        </>
      }
    >
      <div className="grid h-full min-h-0 grid-cols-1 gap-4 md:grid-cols-[260px_minmax(0,1fr)] lg:grid-cols-[288px_minmax(0,1fr)]">
        {/* Left: Notes List / Grid */}
        <div className="flex h-full min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
          <div className="flex shrink-0 items-center gap-1.5 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/50 p-2.5">
            <SearchInput
              value={search}
              onChange={setSearch}
              placeholder="搜索标题或内容…"
              className="flex-1"
            />
            <SegmentedControl
              ariaLabel="便签列表视图"
              size="xs"
              value={layout}
              onChange={setLayout}
              className="shrink-0"
              options={[
                { value: "list", label: <List className="h-3.5 w-3.5" />, title: "列表视图" },
                { value: "grid", label: <LayoutGrid className="h-3.5 w-3.5" />, title: "卡片网格" },
              ]}
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto p-2.5">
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
                {filteredNotes.map((note) => (
                  <StickyNoteSidebarCard
                    key={note.id}
                    note={note}
                    isActive={note.id === selectedId}
                    layout={layout}
                    onSelect={handleSelectNoteSync}
                  />
                ))}
              </div>
            )}
          </div>
        </div>

        {/* Right: Editor & Markdown Preview */}
        <div
          className={`flex h-full min-h-0 min-w-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] ${
            activeNote ? activeStyle.editorBg : ""
          }`}
        >
          {!activeNote ? (
            <div className="flex flex-1 items-center justify-center p-8">
              <EmptyState
                icon={<StickyNoteIcon className="h-6 w-6" />}
                title="选择或新建一条便签"
                description="支持 Markdown 编辑预览、6 种柔和配色、透明度调节以及桌面置顶悬浮窗。"
                action={
                  <Button size="sm" variant="primary" onClick={() => void createNote()}>
                    <Plus className="h-3.5 w-3.5" />
                    新建便签
                  </Button>
                }
              />
            </div>
          ) : (
            <>
              {/* Toolbar */}
              <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/85 px-4 py-2.5 backdrop-blur-sm">
                <div className="flex items-center gap-3">
                  {/* Color swatches */}
                  <div className="flex items-center gap-1.5" role="group" aria-label="便签颜色">
                    {COLOR_KEYS.map((key) => (
                      <button
                        key={key}
                        type="button"
                        title={NOTE_COLORS[key].label}
                        onClick={() => updateDraft({ color: key }, true)}
                        className={`h-4 w-4 cursor-pointer rounded-full transition ${NOTE_COLORS[key].dot} ${
                          draftColor === key
                            ? "scale-110 ring-2 ring-[var(--text-primary)] ring-offset-2 ring-offset-[var(--bg-surface)]"
                            : "opacity-75 hover:opacity-100"
                        }`}
                      />
                    ))}
                  </div>

                  <div className="h-4 w-px bg-[var(--border-subtle)]" />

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
                  <SegmentedControl
                    ariaLabel="编辑模式"
                    size="xs"
                    value={editorMode}
                    onChange={setEditorMode}
                    options={[
                      { value: "edit", label: "编辑", icon: <Pencil className="h-3 w-3" /> },
                      { value: "split", label: "分栏", icon: <Columns2 className="h-3 w-3" /> },
                      { value: "preview", label: "预览", icon: <Eye className="h-3 w-3" /> },
                    ]}
                  />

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
                      className="text-rose-600 hover:bg-rose-500/10 hover:text-rose-700 dark:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </Button>
                  )}
                </div>
              </div>

              {/* Title bar */}
              <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-2.5">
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
                className="flex min-h-0 flex-1 divide-x divide-[var(--border-subtle)] transition-opacity"
                style={{ opacity: draftOpacity }}
              >
                {(editorMode === "edit" || editorMode === "split") && (
                  <textarea
                    value={draftContent}
                    onChange={(e) => updateDraft({ content: e.target.value })}
                    placeholder="支持 Markdown 语法：# 标题、**加粗**、- [ ] 待办、```代码块```..."
                    spellCheck={false}
                    className={`h-full min-h-0 resize-none overflow-y-auto bg-transparent p-5 font-mono text-[13px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none ${
                      editorMode === "split" ? "w-1/2" : "w-full"
                    }`}
                  />
                )}
                {(editorMode === "preview" || editorMode === "split") && (
                  <div
                    onClick={handlePreviewClick}
                    className={`h-full min-h-0 overflow-y-auto p-5 ${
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
