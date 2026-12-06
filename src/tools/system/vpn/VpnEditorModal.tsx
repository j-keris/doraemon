import React, { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  CloudUpload,
  Eye,
  EyeOff,
  FileText,
  Lock,
  ShieldCheck,
  User,
  X,
} from "lucide-react";
import { Button } from "@/components/ui";
import type { VpnFile, VpnInput } from "@/types/tools";

interface VpnEditorModalProps {
  editor: VpnInput | null;
  files: VpnFile[];
  busy: boolean;
  error: string;
  open: boolean;
  onClose: () => void;
  onSave: () => void;
  onLoadFiles: (files: FileList | File[] | null) => Promise<void>;
  setFiles: React.Dispatch<React.SetStateAction<VpnFile[]>>;
  setEditor: React.Dispatch<React.SetStateAction<VpnInput | null>>;
}

export const VpnEditorModal = React.memo(function VpnEditorModal({
  editor,
  files,
  busy,
  error,
  open,
  onClose,
  onSave,
  onLoadFiles,
  setFiles,
  setEditor,
}: VpnEditorModalProps) {
  const fileInputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const [showPassword, setShowPassword] = useState(false);

  useEffect(() => {
    if (!open) {
      setShowPassword(false);
      setDragging(false);
      return;
    }
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape" && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKeyDown);
    return () => window.removeEventListener("keydown", onKeyDown);
  }, [open, busy, onClose]);

  if (!open || !editor) return null;

  const isEditing = Boolean(editor.id);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (!busy) onSave();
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
    if (e.dataTransfer.files?.length) {
      void onLoadFiles(e.dataTransfer.files);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-label={isEditing ? "编辑 VPN 配置副本" : "导入 VPN 配置文件"}
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[3px] dark:bg-black/60"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="quick-runner-animate flex max-h-[88vh] w-full max-w-[740px] flex-col overflow-hidden rounded-2xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--panel-shadow)]">
        {/* Header */}
        <div className="flex shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] px-5 py-4">
          <div className="flex min-w-0 items-center gap-3">
            <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--cindy-surface-chip)] text-[var(--text-secondary)]">
              {isEditing ? <FileText className="h-4 w-4" /> : <CloudUpload className="h-4 w-4" />}
            </div>
            <div className="min-w-0">
              <h2 className="m-0 truncate text-[15px] font-semibold tracking-tight text-[var(--text-primary)]">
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
            className="flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--cindy-surface-hover)] hover:text-[var(--text-primary)] disabled:opacity-40"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <form onSubmit={handleSubmit} className="flex min-h-0 flex-1 flex-col">
          <div className="flex flex-1 flex-col gap-3.5 overflow-y-auto px-5 py-4">
            {/* Local Secret Storage Notice */}
            <div className="flex items-start gap-2.5 rounded-xl border border-[#417CDD]/22 bg-[#417CDD]/8 p-3 text-[12px] leading-relaxed text-[var(--text-secondary)] dark:border-[#417CDD]/28 dark:bg-[#417CDD]/12">
              <ShieldCheck className="mt-0.5 h-4 w-4 shrink-0 text-[#417CDD]" />
              <div>
                <span className="font-semibold text-[var(--text-primary)]">本机安全加密：</span>
                账号与凭据通过本机 AES-256-GCM 独立密钥文件（0600 权限）加密存储，且不会包含在明文数据备份中；编辑操作仅修改本地应用副本。
              </div>
            </div>

            {error && (
              <div className="flex items-start gap-2 rounded-xl border border-rose-500/25 bg-rose-500/8 px-3 py-2 text-[12px] text-rose-700 dark:bg-rose-500/12 dark:text-rose-300">
                <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
                <span className="break-all whitespace-pre-wrap">{error}</span>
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
                className="h-10 w-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-4 text-[13px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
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
              <button
                type="button"
                onClick={() => fileInputRef.current?.click()}
                className={`flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed px-4 py-6 text-center transition ${
                  dragging
                    ? "border-[#417CDD] bg-[#417CDD]/8"
                    : "border-black/[0.14] bg-[var(--bg-subtle)] hover:border-[#417CDD]/60 dark:border-white/[0.14]"
                }`}
              >
                <CloudUpload className="mb-2 h-8 w-8 text-[#417CDD]" />
                <span className="text-[13px] font-medium text-[var(--text-primary)]">
                  点击或将 .ovpn 与证书文件拖拽到此处
                </span>
                <span className="mt-1 text-[11.5px] text-[var(--text-muted)]">
                  支持批量上传 .ovpn 配置文件及其引用的 ca.crt、client.crt、client.key 等证书（单文件不超过 1 MB，最多 20 个）
                </span>
              </button>
            </div>

            {/* Imported files pills */}
            {files.length > 0 && (
              <div className="flex flex-col gap-1.5">
                <div className="flex items-center justify-between text-[12px] text-[var(--text-muted)]">
                  <span>已导入的文件清单 ({files.length})：</span>
                  <span className="text-[11px]">点击标签右侧 × 可移除对应文件</span>
                </div>
                <div className="flex flex-wrap gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-2.5">
                  {files.map((f) => {
                    const isOvpn = /\.ovpn$/i.test(f.name);
                    return (
                      <span
                        key={f.name}
                        className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[12px] ${
                          isOvpn
                            ? "border-[#417CDD]/30 bg-[#417CDD]/10 text-[#2b59a8] dark:text-[#7ca8f0]"
                            : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                        }`}
                      >
                        <FileText className="h-3 w-3 shrink-0" />
                        <span className="font-mono">{f.name}</span>
                        {isOvpn && <span className="text-[10px] font-semibold opacity-80">(主配置)</span>}
                        <button
                          type="button"
                          aria-label={`移除 ${f.name}`}
                          onClick={() => setFiles((prev) => prev.filter((v) => v.name !== f.name))}
                          className="ml-0.5 cursor-pointer rounded-full p-0.5 opacity-60 transition hover:bg-black/10 hover:opacity-100 dark:hover:bg-white/10"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </span>
                    );
                  })}
                </div>
              </div>
            )}

            {/* Credentials */}
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
              <label className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  VPN 用户名
                </span>
                <div className="relative flex items-center">
                  <User className="pointer-events-none absolute left-3.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    autoComplete="off"
                    value={editor.username ?? ""}
                    onChange={(e) =>
                      setEditor((prev) => (prev ? { ...prev, username: e.target.value } : prev))
                    }
                    placeholder="可选，若配置文件免密可留空"
                    className="h-9 w-full border border-[var(--border-color)] bg-[var(--bg-subtle)] pr-3.5 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                </div>
              </label>

              <label className="flex flex-col gap-1.5">
                <span className="text-[12.5px] font-medium text-[var(--text-primary)]">
                  {isEditing ? "密码（留空保持不变）" : "密码"}
                </span>
                <div className="relative flex items-center">
                  <Lock className="pointer-events-none absolute left-3.5 h-3.5 w-3.5 text-[var(--text-muted)]" />
                  <input
                    type={showPassword ? "text" : "password"}
                    autoComplete="new-password"
                    value={editor.password ?? ""}
                    onChange={(e) =>
                      setEditor((prev) => (prev ? { ...prev, password: e.target.value } : prev))
                    }
                    placeholder="可选密码"
                    className="h-9 w-full border border-[var(--border-color)] bg-[var(--bg-subtle)] pr-9 pl-9 text-[12.5px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                  <button
                    type="button"
                    aria-label={showPassword ? "隐藏密码" : "显示密码"}
                    onClick={() => setShowPassword((v) => !v)}
                    className="absolute right-2.5 flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:text-[var(--text-primary)]"
                  >
                    {showPassword ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                  </button>
                </div>
              </label>
            </div>

            {/* Auto connect & Auto reconnect */}
            <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-black/[0.02] dark:bg-white/[0.025]">
              <label className="flex cursor-pointer items-start gap-2.5 p-3">
                <input
                  type="checkbox"
                  checked={editor.autoConnect !== false}
                  onChange={(e) =>
                    setEditor((prev) => (prev ? { ...prev, autoConnect: e.target.checked } : prev))
                  }
                  className="mt-0.5 h-4 w-4 accent-[#417CDD]"
                />
                <div className="min-w-0">
                  <div className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                    跟随启动自动连接
                  </div>
                  <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                    开启全局「自动连接 VPN」后随应用启动自动连接；取消勾选则不跟随，仅手动连接。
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
                  className="mt-0.5 h-4 w-4 accent-[#417CDD]"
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
          <div className="flex shrink-0 items-center justify-end gap-2 border-t border-[var(--border-subtle)] px-5 py-3">
            <Button variant="secondary" disabled={busy} onClick={onClose}>
              取消
            </Button>
            <Button type="submit" variant="primary" disabled={busy}>
              {busy ? "保存中..." : isEditing ? "保存修改" : "确认导入"}
            </Button>
          </div>
        </form>
      </div>
    </div>
  );
});
