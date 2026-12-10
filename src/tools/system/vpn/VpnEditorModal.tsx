import React, { useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  Check,
  ChevronDown,
  ChevronUp,
  CloudUpload,
  Copy,
  Eye,
  EyeOff,
  FileCode2,
  FileText,
  Lock,
  RotateCcw,
  User,
  X,
} from "lucide-react";
import { AlertBanner, Button } from "@/components/ui";
import { copySensitiveText, isTauri } from "@/lib/tauri";
import {
  MAX_VPN_FILE_BYTES,
  type VpnEditorFile,
  countTextLines,
  formatVpnFileSize,
  isVpnEditorFileModified,
  selectPreferredVpnFile,
} from "@/lib/vpnUtils";
import { useAppStore } from "@/store/useAppStore";
import type { VpnInput } from "@/types/tools";

interface VpnEditorModalProps {
  editor: VpnInput | null;
  files: VpnEditorFile[];
  busy: boolean;
  loadingFiles: boolean;
  error: string;
  open: boolean;
  onClose: () => void;
  onSave: () => void;
  onLoadFiles: (files: FileList | File[] | null) => Promise<void>;
  onUpdateFileText: (name: string, nextText: string) => void;
  onRevertFile: (name: string) => void;
  onRemoveFile: (name: string) => void;
  setEditor: React.Dispatch<React.SetStateAction<VpnInput | null>>;
}

export const VpnEditorModal = React.memo(function VpnEditorModal({
  editor,
  files,
  busy,
  loadingFiles,
  error,
  open,
  onClose,
  onSave,
  onLoadFiles,
  onUpdateFileText,
  onRevertFile,
  onRemoveFile,
  setEditor,
}: VpnEditorModalProps) {
  const toast = useAppStore((s) => s.toast);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const textareaRef = useRef<HTMLTextAreaElement>(null);
  const errorBannerRef = useRef<HTMLDivElement>(null);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  const copyQueueRef = useRef<Promise<unknown>>(Promise.resolve());
  const pendingSelectionRef = useRef<{ name: string; pos: number } | null>(null);

  const [dragging, setDragging] = useState(false);
  const [showPassword, setShowPassword] = useState(false);
  const [selectedFileName, setSelectedFileName] = useState<string | null>(null);
  const [editorExpanded, setEditorExpanded] = useState(true);
  const [copiedFile, setCopiedFile] = useState(false);

  const resolvedFileName = useMemo(
    () => selectPreferredVpnFile(files, selectedFileName),
    [files, selectedFileName],
  );
  const activeFile = useMemo(
    () => files.find((f) => f.name === resolvedFileName) ?? null,
    [files, resolvedFileName],
  );

  const openRef = useRef(open);
  openRef.current = open;
  const busyRef = useRef(busy);
  busyRef.current = busy;
  const activeFileRef = useRef(activeFile);
  activeFileRef.current = activeFile;

  useEffect(() => {
    if (!open) {
      setShowPassword(false);
      setDragging(false);
      setSelectedFileName(null);
      setEditorExpanded(true);
      setCopiedFile(false);
      pendingSelectionRef.current = null;
      if (copyTimerRef.current) {
        clearTimeout(copyTimerRef.current);
        copyTimerRef.current = null;
      }
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.isComposing || e.keyCode === 229) return;
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  useEffect(() => {
    setCopiedFile(false);
    if (copyTimerRef.current) {
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = null;
    }
  }, [activeFile?.name]);

  useLayoutEffect(() => {
    const pending = pendingSelectionRef.current;
    if (!pending || !activeFile || activeFile.name !== pending.name) return;
    pendingSelectionRef.current = null;
    const el = textareaRef.current;
    if (el) {
      el.setSelectionRange(pending.pos, pending.pos);
    }
  }, [activeFile?.name, activeFile?.draftText]);

  useEffect(
    () => () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
    },
    [],
  );

  useEffect(() => {
    if (open && error) {
      errorBannerRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
    }
  }, [open, error]);

  const activeLineCount = useMemo(
    () => (activeFile?.editable ? countTextLines(activeFile.draftText) : 0),
    [activeFile?.editable, activeFile?.draftText],
  );

  if (!open || !editor) return null;

  const isEditing = Boolean(editor.id);
  const saveDisabled = busy || loadingFiles;
  const activeIsOvpn = activeFile ? /\.ovpn$/i.test(activeFile.name) : false;
  const activeIsModified = activeFile ? isVpnEditorFileModified(activeFile) : false;
  const activeTooLarge = Boolean(activeFile && activeFile.byteLength > MAX_VPN_FILE_BYTES);
  const activeEmpty = Boolean(activeFile && activeFile.editable && activeFile.byteLength === 0);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!saveDisabled) onSave();
  };

  const handleDragOver = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    e.dataTransfer.dropEffect = "copy";
    if (!dragging) setDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    if (!e.dataTransfer?.types?.includes("Files")) return;
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    if (!busy && e.dataTransfer.files?.length) {
      void onLoadFiles(e.dataTransfer.files);
    }
  };

  const handleSelectFile = (name: string) => {
    setSelectedFileName(name);
    setEditorExpanded(true);
  };

  const handleRemove = (name: string) => {
    onRemoveFile(name);
    if (selectedFileName === name) {
      setSelectedFileName(null);
    }
  };

  const enqueueSensitiveCopy = (text: string): Promise<boolean> => {
    const task = copyQueueRef.current.catch(() => {}).then(() => copySensitiveText(text));
    copyQueueRef.current = task;
    return task;
  };

  const handleCopyActiveFile = async () => {
    if (!activeFile || !activeFile.editable || !activeFile.draftText) return;
    const targetName = activeFile.name;
    const ok = await enqueueSensitiveCopy(activeFile.draftText);
    if (!openRef.current) return;
    if (!ok) {
      toast("复制失败", "error");
      return;
    }
    if (activeFileRef.current?.name === targetName) {
      setCopiedFile(true);
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => {
        setCopiedFile(false);
        copyTimerRef.current = null;
      }, 1600);
    }
    toast(
      isTauri()
        ? `已安全复制 ${targetName} 内容（不写入剪贴板历史）`
        : `已复制 ${targetName} 内容`,
      "success",
    );
  };

  const handleTextareaCopy = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    const el = e.currentTarget;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end <= start) return;
    e.preventDefault();
    const selected = el.value.slice(start, end);
    void enqueueSensitiveCopy(selected).then((ok) => {
      if (!ok && openRef.current) {
        toast("复制失败", "error");
      }
    });
  };

  const handleTextareaCut = (e: React.ClipboardEvent<HTMLTextAreaElement>) => {
    if (busy || !activeFile || !activeFile.editable) return;
    const el = e.currentTarget;
    const start = el.selectionStart ?? 0;
    const end = el.selectionEnd ?? 0;
    if (end <= start) return;
    e.preventDefault();
    const snapshotFile = activeFile;
    const snapshotValue = el.value;
    const selected = snapshotValue.slice(start, end);
    void enqueueSensitiveCopy(selected).then((ok) => {
      if (!openRef.current) return;
      if (!ok) {
        toast("剪切失败", "error");
        return;
      }
      if (busyRef.current || activeFileRef.current !== snapshotFile) {
        return;
      }
      pendingSelectionRef.current = { name: snapshotFile.name, pos: start };
      onUpdateFileText(snapshotFile.name, snapshotValue.slice(0, start) + snapshotValue.slice(end));
    });
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEditing ? "编辑 VPN 配置副本" : "导入 VPN 配置文件"}
      className="overlay-fade-animate fixed inset-0 z-50 flex items-center justify-center bg-black/32 p-4 backdrop-blur-[4px] dark:bg-black/56"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="quick-runner-animate flex max-h-[88vh] w-full max-w-[780px] flex-col overflow-hidden rounded-[20px] border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-3.5">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-black/[0.04] text-[var(--text-primary)] dark:bg-white/[0.06]">
              {isEditing ? <FileText className="h-4 w-4" /> : <CloudUpload className="h-4 w-4" />}
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[15px] font-semibold tracking-[-0.015em] text-[var(--text-primary)]">
                {isEditing ? "编辑 VPN 配置副本" : "导入 VPN 配置文件"}
              </h2>
              <p className="mt-0.5 truncate text-[12px] text-[var(--text-muted)]">
                OpenVPN 独立安全网络隧道与分流配置
              </p>
            </div>
          </div>
          <button
            type="button"
            aria-label="关闭弹窗"
            disabled={busy}
            onClick={onClose}
            className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="min-h-0 flex-1 space-y-3.5 overflow-y-auto px-5 py-4">
            {error && (
              <div ref={errorBannerRef}>
                <AlertBanner tone="error">
                  <span className="break-all whitespace-pre-wrap">{error}</span>
                </AlertBanner>
              </div>
            )}

            {/* Name */}
            <label className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                VPN 连接名称 <span className="text-rose-500">*</span>
              </span>
              <input
                type="text"
                value={editor.name}
                maxLength={80}
                autoFocus
                onChange={(e) =>
                  setEditor((prev) => (prev ? { ...prev, name: e.target.value } : prev))
                }
                placeholder="例如：开发环境 VPN · 联调内网"
                className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
            </label>

            {/* Upload dropzone */}
            <div className="flex flex-col gap-1.5">
              <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                选择 .ovpn 配置文件与引用的证书文件
              </span>
              <input
                ref={fileInputRef}
                type="file"
                multiple
                className="hidden"
                onChange={(e) => {
                  void onLoadFiles(e.target.files);
                  e.target.value = "";
                }}
              />
              {files.length === 0 ? (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                  className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-4 py-6 text-center transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    dragging
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : "border-[var(--border-strong)] bg-[var(--bg-subtle)] hover:border-[var(--accent)]"
                  }`}
                >
                  <CloudUpload className="mb-2 h-7 w-7 text-[var(--accent)]" />
                  <span className="text-[13px] font-medium text-[var(--text-primary)]">
                    点击或将 .ovpn 与证书文件拖拽到此处
                  </span>
                  <span className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                    支持批量上传 .ovpn 配置文件及其引用的 ca.crt、client.crt、client.key 等证书（单文件不超过 1 MB，最多 20 个）
                  </span>
                </button>
              ) : (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => fileInputRef.current?.click()}
                  className={`flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-dashed px-3.5 py-2.5 text-left transition-colors disabled:cursor-not-allowed disabled:opacity-50 ${
                    dragging
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : "border-[var(--border-strong)] bg-[var(--bg-subtle)] hover:border-[var(--accent)]"
                  }`}
                >
                  <div className="flex min-w-0 items-center gap-2.5">
                    <CloudUpload className="h-4 w-4 shrink-0 text-[var(--accent)]" />
                    <div className="min-w-0">
                      <div className="truncate text-[12.5px] font-medium text-[var(--text-primary)]">
                        点击或拖拽文件继续添加 / 替换同名配置
                      </div>
                      <div className="truncate text-[11px] text-[var(--text-muted)]">
                        支持 .ovpn 及引用的证书文件（单文件不超过 1 MB，最多 20 个）
                      </div>
                    </div>
                  </div>
                  <span className="shrink-0 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11.5px] font-medium text-[var(--text-secondary)]">
                    {loadingFiles ? "读取中..." : "添加文件"}
                  </span>
                </button>
              )}
            </div>

            {/* Imported files list & inline content editor */}
            {files.length > 0 && (
              <div className="flex flex-col gap-2">
                <div className="flex items-center justify-between gap-2 text-[12px] text-[var(--text-muted)]">
                  <span>已导入的文件清单 ({files.length})：</span>
                  <span className="text-[11px]">点击文件可查看或修改内容，点击 × 移除</span>
                </div>

                {/* File selector chips */}
                <div className="flex flex-wrap gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-2.5">
                  {files.map((f) => {
                    const isOvpn = /\.ovpn$/i.test(f.name);
                    const isSelected = activeFile?.name === f.name;
                    const isModified = isVpnEditorFileModified(f);
                    return (
                      <div
                        key={f.name}
                        className={`inline-flex items-center rounded-lg border text-[12px] transition-colors ${
                          isSelected
                            ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)] shadow-[0_0_0_1px_var(--accent-border)]"
                            : isOvpn
                              ? "border-[var(--accent-border)] bg-[var(--accent-soft)]/50 text-[var(--accent-text)] hover:border-[var(--accent)]"
                              : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <button
                          type="button"
                          onClick={() => handleSelectFile(f.name)}
                          className="inline-flex cursor-pointer items-center gap-1.5 py-1 pr-1 pl-2.5 text-left"
                          title={`查看或编辑 ${f.name}`}
                        >
                          <FileText className="h-3 w-3 shrink-0" />
                          <span className="font-mono">{f.name}</span>
                          {isOvpn && (
                            <span className="text-[10px] font-semibold opacity-80">(主配置)</span>
                          )}
                          {isModified && (
                            <span
                              className="h-1.5 w-1.5 shrink-0 rounded-full bg-amber-500"
                              title="内容已修改"
                            />
                          )}
                        </button>
                        <button
                          type="button"
                          aria-label={`移除 ${f.name}`}
                          disabled={busy}
                          onClick={() => handleRemove(f.name)}
                          className="mr-1 inline-flex h-4 w-4 cursor-pointer items-center justify-center rounded-full opacity-65 transition hover:bg-[var(--bg-hover)] hover:opacity-100 disabled:cursor-not-allowed disabled:opacity-35"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </div>
                    );
                  })}
                </div>

                {/* Inline content editor for active file */}
                {activeFile && (
                  <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]">
                    <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-surface)]/70 px-3 py-2">
                      <div className="flex min-w-0 items-center gap-2">
                        <FileCode2 className="h-3.5 w-3.5 shrink-0 text-[var(--accent)]" />
                        <span className="truncate font-mono text-[12px] font-medium text-[var(--text-primary)]">
                          {activeFile.name}
                        </span>
                        {activeIsOvpn && (
                          <span className="shrink-0 rounded-md bg-[var(--accent-soft)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--accent-text)]">
                            主配置
                          </span>
                        )}
                        {activeIsModified && (
                          <span className="shrink-0 rounded-md bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                            已修改
                          </span>
                        )}
                        <span
                          className={`shrink-0 font-mono text-[11px] tabular-nums ${
                            activeTooLarge || activeEmpty
                              ? "font-medium text-rose-600 dark:text-rose-400"
                              : "text-[var(--text-muted)]"
                          }`}
                        >
                          {activeFile.editable
                            ? `${activeLineCount} 行 · ${formatVpnFileSize(activeFile.byteLength)}`
                            : `二进制 · ${formatVpnFileSize(activeFile.byteLength)}`}
                        </span>
                      </div>

                      <div className="flex shrink-0 items-center gap-1">
                        {activeIsModified && (
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => onRevertFile(activeFile.name)}
                            title="还原为未修改前的内容"
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
                          >
                            <RotateCcw className="h-3 w-3" />
                            <span>还原</span>
                          </button>
                        )}
                        {activeFile.editable && (
                          <button
                            type="button"
                            disabled={!activeFile.draftText}
                            onClick={() => void handleCopyActiveFile()}
                            title="安全复制当前文件内容（不写入剪贴板历史）"
                            className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-40"
                          >
                            {copiedFile ? (
                              <Check className="h-3 w-3 text-emerald-500" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            <span>{copiedFile ? "已复制" : "复制"}</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() => setEditorExpanded((v) => !v)}
                          aria-expanded={editorExpanded}
                          className="inline-flex h-6 cursor-pointer items-center gap-1 rounded-md px-2 text-[11px] text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                        >
                          {editorExpanded ? (
                            <>
                              <ChevronUp className="h-3.5 w-3.5" />
                              <span>收起</span>
                            </>
                          ) : (
                            <>
                              <ChevronDown className="h-3.5 w-3.5" />
                              <span>展开编辑</span>
                            </>
                          )}
                        </button>
                      </div>
                    </div>

                    {editorExpanded &&
                      (activeFile.editable ? (
                        <div>
                          <textarea
                            ref={textareaRef}
                            aria-label={`编辑 ${activeFile.name} 内容`}
                            value={activeFile.draftText}
                            disabled={busy}
                            spellCheck={false}
                            autoCapitalize="off"
                            autoCorrect="off"
                            wrap="off"
                            onChange={(e) => onUpdateFileText(activeFile.name, e.target.value)}
                            onCopy={handleTextareaCopy}
                            onCut={handleTextareaCut}
                            onKeyDown={(e) => {
                              if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                              if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s") {
                                e.preventDefault();
                                if (!saveDisabled) onSave();
                              }
                            }}
                            placeholder="直接编辑配置文件内容（⌘S 保存）..."
                            className="block h-[220px] max-h-[420px] min-h-[140px] w-full resize-y overflow-auto bg-transparent p-3 font-mono text-[12px] leading-[1.6] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none disabled:opacity-60"
                          />
                          {(activeEmpty || activeTooLarge) && (
                            <div className="border-t border-rose-500/25 bg-rose-500/10 px-3 py-1.5 text-[11.5px] text-rose-600 dark:text-rose-300">
                              {activeEmpty
                                ? "文件内容不能为空，保存前请输入有效内容或移除该文件。"
                                : "当前文件内容已超过 1 MB 单文件限制，请精简后再保存。"}
                            </div>
                          )}
                        </div>
                      ) : (
                        <div className="px-4 py-6 text-center text-[12px] text-[var(--text-muted)]">
                          当前文件为二进制格式（{formatVpnFileSize(activeFile.byteLength)}），不支持直接文本编辑；如需更新请重新拖拽或选择同名文件替换。
                        </div>
                      ))}
                  </div>
                )}
              </div>
            )}

            {/* Credentials */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  VPN 用户名
                </span>
                <div className="relative flex items-center">
                  <User className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    autoComplete="off"
                    value={editor.username ?? ""}
                    onChange={(e) =>
                      setEditor((prev) => (prev ? { ...prev, username: e.target.value } : prev))
                    }
                    placeholder="可选，若配置文件免密可留空"
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pr-3 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                </div>
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  {isEditing ? "密码（留空保持不变）" : "密码"}
                </span>
                <div className="relative flex items-center">
                  <Lock className="pointer-events-none absolute left-3 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    value={editor.password ?? ""}
                    onChange={(e) =>
                      setEditor((prev) => (prev ? { ...prev, password: e.target.value } : prev))
                    }
                    placeholder="可选密码"
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pr-9 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-[var(--text-primary)]"
                  >
                    {showPassword ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </label>
            </div>

            {/* Auto connect & Auto reconnect */}
            <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]">
              <label className="flex cursor-pointer items-start gap-2.5 p-3">
                <input
                  type="checkbox"
                  checked={editor.autoConnect !== false}
                  onChange={(e) =>
                    setEditor((prev) => (prev ? { ...prev, autoConnect: e.target.checked } : prev))
                  }
                  className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                    开机自启
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    开启全局「自动连接 VPN」后随应用启动自动连接此节点；取消勾选则仅手动连接。
                  </div>
                </div>
              </label>
              <div className="mx-3 h-px bg-[var(--border-subtle)]" />
              <label className="flex cursor-pointer items-start gap-2.5 p-3">
                <input
                  type="checkbox"
                  checked={editor.autoReconnect}
                  onChange={(e) =>
                    setEditor((prev) =>
                      prev ? { ...prev, autoReconnect: e.target.checked } : prev,
                    )
                  }
                  className="mt-0.5 h-4 w-4 accent-[var(--accent)]"
                />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                    允许按配置及服务端参数自动重连
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    发生异常网络中断或系统唤醒时自动重试连接；认证失败时自动停止重连。
                  </div>
                </div>
              </label>
            </div>
          </div>

          {/* Footer */}
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/70 px-5 py-3">
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={saveDisabled}>
              {busy ? "保存中..." : loadingFiles ? "读取文件中..." : isEditing ? "保存修改" : "确认导入"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
});
