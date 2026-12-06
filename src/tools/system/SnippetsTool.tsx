import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  Copy,
  Download,
  FileCode2,
  Plus,
  Save,
  Search,
  Sparkles,
  Trash2,
  Upload,
  X,
} from "lucide-react";
import {
  Badge,
  Button,
  EmptyState,
  ToolShell,
} from "@/components/ui";
import { api, copyText, isTauri, pickSavePath } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { SnippetItem } from "@/types/tools";

const LOCAL_SNIPPETS_KEY = "doraemon.snippets.v1";

const VARIABLE_CHIPS = [
  { token: "{{date}}", desc: "当前日期 (YYYY-MM-DD)" },
  { token: "{{time}}", desc: "当前时间 (HH:mm:ss)" },
  { token: "{{datetime}}", desc: "日期与时间" },
  { token: "{{uuid}}", desc: "随机 UUID v4" },
  { token: "{{clipboard}}", desc: "当前剪贴板文本" },
] as const;

const DEFAULT_CATEGORIES = ["常用", "开发", "命令", "邮件", "SQL"];

function renderTemplate(template: string, clipboardSample: string, previewUuid: string): string {
  const now = new Date();
  const pad = (n: number) => String(n).padStart(2, "0");
  const date = `${now.getFullYear()}-${pad(now.getMonth() + 1)}-${pad(now.getDate())}`;
  const time = `${pad(now.getHours())}:${pad(now.getMinutes())}:${pad(now.getSeconds())}`;
  return template
    .replace(/\{\{\s*date\s*\}\}/gi, date)
    .replace(/\{\{\s*time\s*\}\}/gi, time)
    .replace(/\{\{\s*datetime\s*\}\}/gi, `${date} ${time}`)
    .replace(/\{\{\s*uuid\s*\}\}/gi, () => previewUuid)
    .replace(/\{\{\s*clipboard\s*\}\}/gi, () => clipboardSample);
}

function makeUuid(): string {
  return typeof crypto !== "undefined" && crypto.randomUUID
    ? crypto.randomUUID()
    : `${Date.now().toString(16)}-4000-8000-000000000000`;
}

function seedLocalSnippets(): SnippetItem[] {
  const now = Date.now();
  const initial: SnippetItem[] = [
    {
      id: "snip-demo-1",
      title: "日报模板",
      keyword: "daily",
      category: "常用",
      content: "## 工作日报 ({{date}})\n\n### 今日完成\n- \n\n### 明日计划\n- \n\n### 风险 / 阻塞\n- 无",
      useCount: 5,
      createdAt: now - 86400_000,
      updatedAt: now - 3600_000,
    },
    {
      id: "snip-demo-2",
      title: "Git 规范提交",
      keyword: "gcommit",
      category: "命令",
      content: `git commit -m "feat: {{clipboard}}" # {{datetime}}`,
      useCount: 12,
      createdAt: now - 172800_000,
      updatedAt: now - 7200_000,
    },
    {
      id: "snip-demo-3",
      title: "请求追踪 Header",
      keyword: "trace",
      category: "开发",
      content: "X-Request-Id: {{uuid}}\nX-Client-Time: {{datetime}}",
      useCount: 3,
      createdAt: now - 259200_000,
      updatedAt: now - 10800_000,
    },
  ];
  try {
    localStorage.setItem(LOCAL_SNIPPETS_KEY, JSON.stringify(initial));
  } catch {
    // ignore
  }
  return initial;
}

function loadLocalSnippets(): SnippetItem[] {
  try {
    const raw = localStorage.getItem(LOCAL_SNIPPETS_KEY);
    if (!raw) return seedLocalSnippets();
    return JSON.parse(raw) as SnippetItem[];
  } catch {
    return [];
  }
}

function saveLocalSnippets(list: SnippetItem[]) {
  try {
    localStorage.setItem(LOCAL_SNIPPETS_KEY, JSON.stringify(list));
  } catch {
    // ignore
  }
}

interface EditorDraft {
  id: string | null;
  title: string;
  keyword: string;
  category: string;
  content: string;
}

const EMPTY_DRAFT: EditorDraft = {
  id: null,
  title: "",
  keyword: "",
  category: "常用",
  content: "",
};

export default function SnippetsTool() {
  const toast = useAppStore((s) => s.toast);

  const [snippets, setSnippets] = useState<SnippetItem[]>([]);
  const [query, setQuery] = useState("");
  const [categoryFilter, setCategoryFilter] = useState<string>("all");
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [draft, setDraft] = useState<EditorDraft>(EMPTY_DRAFT);
  const [dirty, setDirty] = useState(false);
  const [saving, setSaving] = useState(false);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [previewUuid] = useState(() => makeUuid());

  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const importRef = useRef<HTMLInputElement>(null);

  const fetchSnippets = useCallback(async () => {
    if (isTauri()) {
      try {
        const rows = await api.listSnippets();
        setSnippets(rows);
      } catch (e) {
        toast(`加载片段失败: ${String(e)}`, "error");
      }
    } else {
      setSnippets(loadLocalSnippets());
    }
  }, [toast]);

  useEffect(() => {
    void fetchSnippets();
  }, [fetchSnippets]);

  const categories = useMemo(() => {
    const set = new Set<string>();
    snippets.forEach((s) => {
      if (s.category.trim()) set.add(s.category.trim());
    });
    return Array.from(set).sort();
  }, [snippets]);

  const filtered = useMemo(() => {
    const q = query.trim().toLowerCase();
    return snippets.filter((s) => {
      if (categoryFilter !== "all" && s.category !== categoryFilter) return false;
      if (!q) return true;
      return (
        s.title.toLowerCase().includes(q) ||
        s.keyword.toLowerCase().includes(q) ||
        s.content.toLowerCase().includes(q) ||
        s.category.toLowerCase().includes(q)
      );
    });
  }, [categoryFilter, query, snippets]);

  // Select first item initially
  useEffect(() => {
    if (selectedId === null && !dirty && snippets.length > 0 && draft.title === "" && draft.content === "") {
      const first = snippets[0];
      setSelectedId(first.id);
      setDraft({
        id: first.id,
        title: first.title,
        keyword: first.keyword,
        category: first.category || "常用",
        content: first.content,
      });
    }
  }, [dirty, draft.content, draft.title, selectedId, snippets]);

  const selectSnippet = (item: SnippetItem) => {
    setSelectedId(item.id);
    setDraft({
      id: item.id,
      title: item.title,
      keyword: item.keyword,
      category: item.category || "常用",
      content: item.content,
    });
    setDirty(false);
  };

  const handleNew = () => {
    setSelectedId(null);
    setDraft({
      ...EMPTY_DRAFT,
      category: categoryFilter !== "all" ? categoryFilter : "常用",
    });
    setDirty(true);
  };

  const handleSave = async () => {
    const title = draft.title.trim();
    if (!title) {
      toast("请填写片段标题", "error");
      return;
    }
    setSaving(true);
    try {
      const payload = {
        id: draft.id,
        title,
        keyword: draft.keyword.trim().replace(/^\/+/, ""),
        category: draft.category.trim() || "常用",
        content: draft.content,
      };
      if (isTauri()) {
        const saved = await api.upsertSnippet(payload);
        setSnippets((prev) => {
          const exists = prev.some((s) => s.id === saved.id);
          return exists ? prev.map((s) => (s.id === saved.id ? saved : s)) : [saved, ...prev];
        });
        setSelectedId(saved.id);
        setDraft({
          id: saved.id,
          title: saved.title,
          keyword: saved.keyword,
          category: saved.category,
          content: saved.content,
        });
      } else {
        const now = Date.now();
        const id = payload.id ?? `snip-${now.toString(36)}`;
        const existing = snippets.find((s) => s.id === id);
        const saved: SnippetItem = {
          id,
          title: payload.title,
          keyword: payload.keyword,
          category: payload.category,
          content: payload.content,
          useCount: existing?.useCount ?? 0,
          createdAt: existing?.createdAt ?? now,
          updatedAt: now,
        };
        const next = existing
          ? snippets.map((s) => (s.id === id ? saved : s))
          : [saved, ...snippets];
        saveLocalSnippets(next);
        setSnippets(next);
        setSelectedId(id);
        setDraft({
          id,
          title: saved.title,
          keyword: saved.keyword,
          category: saved.category,
          content: saved.content,
        });
      }
      setDirty(false);
      toast("片段已保存", "success");
    } catch (e) {
      toast(`保存失败: ${String(e)}`, "error");
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (id: string) => {
    try {
      if (isTauri()) {
        await api.deleteSnippet(id);
      }
      const next = snippets.filter((s) => s.id !== id);
      if (!isTauri()) saveLocalSnippets(next);
      setSnippets(next);
      if (selectedId === id) {
        if (next.length > 0) selectSnippet(next[0]);
        else {
          setSelectedId(null);
          setDraft(EMPTY_DRAFT);
          setDirty(false);
        }
      }
      toast("已删除片段", "info");
    } catch (e) {
      toast(`删除失败: ${String(e)}`, "error");
    }
  };

  const handleRenderAndCopy = async (item?: SnippetItem) => {
    try {
      const isEditingThisDirty = Boolean(item && item.id === draft.id && dirty);
      let nativeDraftClipboardSkipped = false;
      if (item && isTauri() && !isEditingThisDirty) {
        await api.renderAndCopySnippet(item.id);
        setSnippets((prev) =>
          prev.map((s) => (s.id === item.id ? { ...s, useCount: s.useCount + 1 } : s)),
        );
      } else {
        const template = !item || isEditingThisDirty ? draft.content : item.content;
        let clip = "";
        if (isTauri()) {
          // tauri.ts does not expose a raw clipboard-read IPC; saved snippets expand {{clipboard}} in Rust.
          nativeDraftClipboardSkipped = /\{\{\s*clipboard\s*\}\}/i.test(template);
        } else {
          try {
            if (navigator.clipboard?.readText) {
              clip = await navigator.clipboard.readText();
            }
          } catch {
            // clipboard read permission may be blocked in browser
          }
        }
        const rendered = renderTemplate(template, clip, makeUuid());
        await copyText(rendered);
        if (item && !isTauri()) {
          const next = snippets.map((s) =>
            s.id === item.id ? { ...s, useCount: s.useCount + 1 } : s,
          );
          saveLocalSnippets(next);
          setSnippets(next);
        }
      }
      const targetId = item?.id ?? "draft";
      setCopiedId(targetId);
      toast(
        nativeDraftClipboardSkipped
          ? "已复制草稿（未保存状态下 {{clipboard}} 为空，请先保存以读取系统剪贴板）"
          : "已渲染变量并复制到剪贴板",
        nativeDraftClipboardSkipped ? "info" : "success",
      );
      setTimeout(() => setCopiedId((cur) => (cur === targetId ? null : cur)), 1300);
    } catch (e) {
      toast(`渲染复制失败: ${String(e)}`, "error");
    }
  };

  const insertVariable = (token: string) => {
    const el = textareaRef.current;
    if (!el) {
      setDraft((d) => ({ ...d, content: d.content + token }));
      setDirty(true);
      return;
    }
    const start = el.selectionStart ?? draft.content.length;
    const end = el.selectionEnd ?? start;
    const next = draft.content.slice(0, start) + token + draft.content.slice(end);
    setDraft((d) => ({ ...d, content: next }));
    setDirty(true);
    requestAnimationFrame(() => {
      el.focus();
      el.setSelectionRange(start + token.length, start + token.length);
    });
  };

  const handleExportJson = async () => {
    const json = JSON.stringify(snippets, null, 2);
    const filename = `doraemon-snippets-${new Date().toISOString().slice(0, 10)}.json`;
    if (isTauri()) {
      try {
        const path = await pickSavePath({
          title: "导出文本片段",
          defaultPath: filename,
          filters: [{ name: "JSON", extensions: ["json"] }],
        });
        if (!path) return;
        await api.saveTextFile(path, json);
        toast(`已导出 ${snippets.length} 条片段`, "success");
      } catch (err) {
        toast(`导出失败: ${String(err)}`, "error");
      }
      return;
    }
    const blob = new Blob([json], { type: "application/json" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.click();
    window.setTimeout(() => URL.revokeObjectURL(url), 1000);
    toast(`已导出 ${snippets.length} 条片段`, "success");
  };

  const handleImportJson = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = "";
    if (!file) return;
    try {
      const parsed = JSON.parse(await file.text());
      if (!Array.isArray(parsed)) throw new Error("JSON 根节点必须是数组");
      let count = 0;
      if (isTauri()) {
        for (const row of parsed) {
          if (!row?.title || typeof row.content !== "string") continue;
          await api.upsertSnippet({
            title: String(row.title),
            keyword: String(row.keyword ?? ""),
            category: String(row.category ?? "导入"),
            content: row.content,
          });
          count += 1;
        }
        await fetchSnippets();
      } else {
        const now = Date.now();
        const added: SnippetItem[] = parsed
          .filter((r) => r?.title && typeof r.content === "string")
          .map((r, i) => ({
            id: `imp-${now}-${i}`,
            title: String(r.title),
            keyword: String(r.keyword ?? ""),
            category: String(r.category ?? "导入"),
            content: r.content,
            useCount: Number(r.useCount ?? 0),
            createdAt: now,
            updatedAt: now,
          }));
        count = added.length;
        const next = [...added, ...snippets];
        saveLocalSnippets(next);
        setSnippets(next);
      }
      toast(`成功导入 ${count} 条文本片段`, "success");
    } catch (err) {
      toast(`导入失败: ${String(err)}`, "error");
    }
  };

  const livePreview = useMemo(
    () => renderTemplate(draft.content, "<剪贴板文本>", previewUuid),
    [draft.content, previewUuid],
  );

  return (
    <ToolShell
      title="文本片段"
      description="收藏常用话术、命令与代码模板，支持 {{date}} / {{time}} / {{uuid}} / {{clipboard}} 动态变量"
      fullHeight
      actions={
        <>
          <Button size="sm" variant="secondary" onClick={() => void handleExportJson()}>
            <Download className="h-3.5 w-3.5" />
            导出
          </Button>
          <Button size="sm" variant="secondary" onClick={() => importRef.current?.click()}>
            <Upload className="h-3.5 w-3.5" />
            导入
          </Button>
          <Button size="sm" variant="primary" onClick={handleNew}>
            <Plus className="h-3.5 w-3.5" />
            新建片段
          </Button>
          <input
            ref={importRef}
            type="file"
            accept="application/json,.json"
            onChange={(e) => void handleImportJson(e)}
            className="hidden"
          />
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3">
        {/* Search & category chips */}
        <div className="flex shrink-0 flex-wrap items-center gap-2.5">
          <div className="relative min-w-[200px] flex-1">
            <Search className="pointer-events-none absolute top-1/2 left-3 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="搜索标题、触发词或内容…"
              className="w-full rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] py-1.5 pr-8 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            {query && (
              <button
                type="button"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2.5 -translate-y-1/2 cursor-pointer text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3.5 w-3.5" />
              </button>
            )}
          </div>

          <div className="flex flex-wrap items-center gap-0.5 rounded-full border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] p-1">
            <button
              type="button"
              onClick={() => setCategoryFilter("all")}
              className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                categoryFilter === "all"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] [box-shadow:var(--card-shadow)]"
                  : "text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover-soft)]"
              }`}
            >
              全部 ({snippets.length})
            </button>
            {categories.map((cat) => (
              <button
                key={cat}
                type="button"
                onClick={() => setCategoryFilter(cat)}
                className={`cursor-pointer rounded-full px-3 py-1 text-[11.5px] font-medium transition-colors ${
                  categoryFilter === cat
                    ? "bg-[var(--bg-surface)] text-[var(--text-primary)] [box-shadow:var(--card-shadow)]"
                    : "text-[var(--text-secondary)] hover:bg-[var(--cindy-surface-hover-soft)]"
                }`}
              >
                {cat}
              </button>
            ))}
          </div>
        </div>

        {/* Split pane: list + editor */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 lg:grid-cols-12">
          {/* Left: Snippets list */}
          <div className="flex min-h-0 flex-col gap-1.5 overflow-y-auto pr-1 lg:col-span-5">
            {filtered.length === 0 ? (
              <EmptyState
                icon={<FileCode2 className="h-9 w-9 opacity-55" />}
                title={query ? "没有匹配的片段" : "还没有文本片段"}
                description="点击右上角「新建片段」创建你的第一个模板"
                action={
                  <Button size="sm" variant="primary" onClick={handleNew}>
                    <Plus className="h-3.5 w-3.5" />
                    新建片段
                  </Button>
                }
              />
            ) : (
              filtered.map((item) => {
                const active = item.id === selectedId;
                return (
                  <div
                    key={item.id}
                    role="button"
                    tabIndex={0}
                    onClick={() => selectSnippet(item)}
                    onKeyDown={(e) => {
                      if (e.key === "Enter") selectSnippet(item);
                    }}
                    className={`group flex cursor-pointer items-start justify-between gap-2.5 rounded-2xl border px-3 py-2.5 transition-all select-none ${
                      active
                        ? "border-[var(--cindy-border-strong)] bg-[var(--cindy-surface-selected)]"
                        : "border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] hover:border-[var(--cindy-border-strong)] hover:bg-[var(--cindy-surface-hover-soft)]"
                    }`}
                  >
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-1.5">
                        <span className="truncate text-[13px] font-medium text-[var(--text-primary)]">
                          {item.title}
                        </span>
                        {item.keyword && (
                          <code className="shrink-0 rounded bg-[var(--accent)]/10 px-1.5 py-0.5 font-mono text-[10px] text-[var(--accent)]">
                            /{item.keyword}
                          </code>
                        )}
                      </div>
                      <p className="mt-1 line-clamp-2 font-mono text-[11px] leading-snug text-[var(--text-muted)]">
                        {item.content || "(空模板)"}
                      </p>
                      <div className="mt-1.5 flex items-center gap-2 text-[10.5px] text-[var(--text-muted)]">
                        <Badge tone="neutral" className="px-1.5 py-0 text-[10px]">
                          {item.category || "未分类"}
                        </Badge>
                        <span className="font-mono tabular-nums">已用 {item.useCount} 次</span>
                      </div>
                    </div>

                    <button
                      type="button"
                      title="渲染并复制"
                      onClick={(e) => {
                        e.stopPropagation();
                        void handleRenderAndCopy(item);
                      }}
                      className="inline-flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] transition hover:border-[var(--accent)]/50 hover:text-[var(--accent)]"
                    >
                      {copiedId === item.id ? (
                        <Check className="h-3.5 w-3.5 text-emerald-500" />
                      ) : (
                        <Copy className="h-3.5 w-3.5" />
                      )}
                    </button>
                  </div>
                );
              })
            )}
          </div>

          {/* Right: Editor & live preview */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] lg:col-span-7">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-color)] px-4 py-2.5">
              <div className="flex items-center gap-2">
                <span className="text-[13px] font-medium text-[var(--text-primary)]">
                  {draft.id ? "编辑片段" : "新建片段"}
                </span>
                {dirty && <Badge tone="amber">未保存</Badge>}
              </div>
              <div className="flex items-center gap-1.5">
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!draft.content}
                  onClick={() => {
                    const matched = draft.id ? snippets.find((s) => s.id === draft.id) : undefined;
                    void handleRenderAndCopy(matched);
                  }}
                >
                  {copiedId === (draft.id ?? "draft") ? (
                    <Check className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <Sparkles className="h-3 w-3" />
                  )}
                  渲染并复制
                </Button>
                <Button size="xs" variant="primary" disabled={saving} onClick={() => void handleSave()}>
                  <Save className="h-3 w-3" />
                  保存
                </Button>
                {draft.id && (
                  <Button
                    size="xs"
                    variant="ghost"
                    className="text-rose-500 hover:bg-rose-500/10"
                    onClick={() => draft.id && void handleDelete(draft.id)}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                )}
              </div>
            </div>

            <div className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto p-4">
              {/* Metadata inputs */}
              <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                    标题 *
                  </label>
                  <input
                    type="text"
                    value={draft.title}
                    onChange={(e) => {
                      setDraft({ ...draft, title: e.target.value });
                      setDirty(true);
                    }}
                    placeholder="例如：日报模板"
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                    触发关键词
                  </label>
                  <input
                    type="text"
                    value={draft.keyword}
                    onChange={(e) => {
                      setDraft({ ...draft, keyword: e.target.value });
                      setDirty(true);
                    }}
                    placeholder="例如：daily"
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 px-2.5 py-1.5 font-mono text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] font-medium text-[var(--text-muted)]">
                    分类
                  </label>
                  <input
                    type="text"
                    list="doraemon-snippet-cats"
                    value={draft.category}
                    onChange={(e) => {
                      setDraft({ ...draft, category: e.target.value });
                      setDirty(true);
                    }}
                    placeholder="常用"
                    className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 px-2.5 py-1.5 text-[12.5px] text-[var(--text-primary)] focus:border-[var(--accent)] focus:outline-none"
                  />
                  <datalist id="doraemon-snippet-cats">
                    {Array.from(new Set([...DEFAULT_CATEGORIES, ...categories])).map((c) => (
                      <option key={c} value={c} />
                    ))}
                  </datalist>
                </div>
              </div>

              {/* Variable quick-insert chips */}
              <div className="flex flex-wrap items-center gap-1.5">
                <span className="text-[11px] font-medium text-[var(--text-muted)]">插入变量:</span>
                {VARIABLE_CHIPS.map((v) => (
                  <button
                    key={v.token}
                    type="button"
                    title={v.desc}
                    onClick={() => insertVariable(v.token)}
                    className="rounded-md border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-0.5 font-mono text-[11px] text-[var(--accent)] transition hover:border-[var(--accent)]/50 hover:bg-[var(--accent)]/10"
                  >
                    {v.token}
                  </button>
                ))}
              </div>

              {/* Content textarea */}
              <textarea
                ref={textareaRef}
                value={draft.content}
                onChange={(e) => {
                  setDraft({ ...draft, content: e.target.value });
                  setDirty(true);
                }}
                onKeyDown={(e) => {
                  if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                    e.preventDefault();
                    void handleSave();
                  }
                }}
                placeholder="输入片段正文，支持插入动态变量（⌘S 保存）…"
                className="min-h-[160px] flex-1 resize-none rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/40 p-3 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:border-[var(--accent)] focus:outline-none"
              />

              {/* Live preview */}
              <div className="shrink-0 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 p-3">
                <div className="mb-1 flex items-center justify-between text-[11px] font-medium text-[var(--text-muted)]">
                  <span>实时渲染预览</span>
                  <span>复制时自动替换为真实 UUID 与剪贴板内容</span>
                </div>
                <pre className="m-0 max-h-[120px] overflow-auto text-[12px] leading-relaxed break-words whitespace-pre-wrap text-[var(--text-primary)]">
                  {livePreview || "(空)"}
                </pre>
              </div>
            </div>
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
