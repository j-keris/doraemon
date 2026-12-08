import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  CheckCircle2,
  ClipboardPaste,
  FileCheck2,
  FilePlus,
  FileText,
  Loader2,
  ShieldCheck,
  Trash2,
  X,
  XCircle,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  CopyButton,
  EmptyState,
  NativeOnlyNotice,
  SectionCard,
  SegmentedControl,
  ToolShell,
  formatBytes,
} from "@/components/ui";
import { api, isTauri, pickFiles } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { FileHashResult } from "@/types/tools";

type HashMode = "file" | "text";

const ALGORITHMS: { key: keyof Pick<FileHashResult, "md5" | "sha1" | "sha256" | "sha512" | "crc32">; label: string }[] = [
  { key: "md5", label: "MD5" },
  { key: "sha1", label: "SHA-1" },
  { key: "sha256", label: "SHA-256" },
  { key: "sha512", label: "SHA-512" },
  { key: "crc32", label: "CRC32" },
];

const GROUP_TONES: Array<"green" | "blue" | "amber" | "red"> = ["green", "blue", "amber", "red"];
const UTF8_ENCODER = new TextEncoder();

function bufferToHex(buf: ArrayBuffer): string {
  const bytes = new Uint8Array(buf);
  let out = "";
  for (let i = 0; i < bytes.length; i += 1) {
    out += bytes[i].toString(16).padStart(2, "0");
  }
  return out;
}

async function digestWebCrypto(data: ArrayBuffer, label: string): Promise<FileHashResult> {
  // shortcut: browser fallback uses Web Crypto (SHA-1/256/512); MD5 & CRC32 are computed by the native Rust backend.
  const t0 = performance.now();
  const [sha1Buf, sha256Buf, sha512Buf] = await Promise.all([
    crypto.subtle.digest("SHA-1", data),
    crypto.subtle.digest("SHA-256", data),
    crypto.subtle.digest("SHA-512", data),
  ]);
  return {
    label,
    size: data.byteLength,
    md5: "",
    sha1: bufferToHex(sha1Buf),
    sha256: bufferToHex(sha256Buf),
    sha512: bufferToHex(sha512Buf),
    crc32: "",
    durationMs: Math.max(0, Math.round(performance.now() - t0)),
  };
}

function basename(label: string): string {
  const idx = Math.max(label.lastIndexOf("/"), label.lastIndexOf("\\"));
  return idx < 0 ? label : label.slice(idx + 1);
}

export default function FileHashTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [mode, setMode] = useState<HashMode>("file");
  const [uppercase, setUppercase] = useState(false);
  const [expected, setExpected] = useState("");

  // File mode state
  const [fileResults, setFileResults] = useState<FileHashResult[]>([]);
  const [computingFiles, setComputingFiles] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  // Text mode state
  const [textInput, setTextInput] = useState("");
  const [textResult, setTextResult] = useState<FileHashResult | null>(null);
  const [computingText, setComputingText] = useState(false);

  const normalizedExpected = expected.trim().toLowerCase();
  const textByteLength = useMemo(() => UTF8_ENCODER.encode(textInput).length, [textInput]);

  // Live text hashing
  useEffect(() => {
    if (mode !== "text") return;
    let cancelled = false;
    if (!textInput) {
      setTextResult(null);
      setComputingText(false);
      return;
    }
    const timer = setTimeout(() => {
      setComputingText(true);
      void (async () => {
        try {
          if (native) {
            const res = await api.computeTextHashes(textInput);
            if (!cancelled) setTextResult(res);
          } else {
            const encoded = UTF8_ENCODER.encode(textInput);
            const buf = encoded.buffer.slice(
              encoded.byteOffset,
              encoded.byteOffset + encoded.byteLength,
            ) as ArrayBuffer;
            const res = await digestWebCrypto(buf, "文本输入");
            if (!cancelled) setTextResult(res);
          }
        } catch (err) {
          if (!cancelled) toast(`计算文本哈希失败: ${String(err)}`, "error");
        } finally {
          if (!cancelled) setComputingText(false);
        }
      })();
    }, 80);
    return () => {
      cancelled = true;
      clearTimeout(timer);
    };
  }, [mode, textInput, native, toast]);

  const handlePickFiles = async () => {
    if (!native) {
      fileInputRef.current?.click();
      return;
    }
    const picked = await pickFiles({ multiple: true, title: "选择要校验哈希的文件" });
    if (!picked || picked.length === 0) return;
    setComputingFiles(true);
    try {
      const results = await api.computeFileHashes(picked);
      setFileResults((prev) => {
        const incomingLabels = new Set(results.map((r) => r.label));
        return [...prev.filter((p) => !incomingLabels.has(p.label)), ...results];
      });
    } catch (err) {
      toast(`计算文件哈希失败: ${String(err)}`, "error");
    } finally {
      setComputingFiles(false);
    }
  };

  const handleBrowserFiles = async (files: FileList | File[]) => {
    const list = Array.from(files);
    if (list.length === 0) return;
    setComputingFiles(true);
    try {
      const computed: FileHashResult[] = [];
      for (const file of list) {
        try {
          const buf = await file.arrayBuffer();
          computed.push(await digestWebCrypto(buf, file.name));
        } catch (err) {
          computed.push({
            label: file.name,
            size: file.size,
            md5: "",
            sha1: "",
            sha256: "",
            sha512: "",
            crc32: "",
            durationMs: 0,
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
      setFileResults((prev) => {
        const incomingLabels = new Set(computed.map((r) => r.label));
        return [...prev.filter((p) => !incomingLabels.has(p.label)), ...computed];
      });
    } finally {
      setComputingFiles(false);
    }
  };

  const handlePasteExpected = async () => {
    try {
      const clip = await navigator.clipboard.readText();
      if (clip) setExpected(clip.trim());
    } catch {
      toast("无法读取剪贴板，请直接粘贴 (Cmd+V)", "info");
    }
  };

  const activeResults = useMemo(
    () => (mode === "file" ? fileResults : textResult ? [textResult] : []),
    [mode, fileResults, textResult],
  );

  // Expected hash matches across active results
  const matches = useMemo(() => {
    if (!normalizedExpected) return [];
    const found: { label: string; algo: string }[] = [];
    for (const item of activeResults) {
      if (item.error) continue;
      for (const alg of ALGORITHMS) {
        const val = item[alg.key];
        if (val && val.toLowerCase() === normalizedExpected) {
          found.push({ label: basename(item.label), algo: alg.label });
        }
      }
    }
    return found;
  }, [activeResults, normalizedExpected]);

  // Duplicate SHA-256 groups among files (equality indicator)
  const sha256Groups = useMemo(() => {
    const counts = new Map<string, number>();
    for (const item of fileResults) {
      if (item.error || !item.sha256) continue;
      const key = item.sha256.toLowerCase();
      counts.set(key, (counts.get(key) ?? 0) + 1);
    }
    const groups = new Map<string, number>();
    let gid = 1;
    for (const [key, count] of counts.entries()) {
      if (count >= 2) {
        groups.set(key, gid);
        gid += 1;
      }
    }
    return groups;
  }, [fileResults]);

  const formatHash = (raw: string) => (uppercase ? raw.toUpperCase() : raw.toLowerCase());

  const renderHashTable = (item: FileHashResult) => (
    <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)]">
      <div className="flex items-center gap-3 border-b border-[var(--border-color)] bg-[var(--bg-subtle)]/80 px-3 py-1.5 text-[11px] font-medium text-[var(--text-muted)]">
        <span className="w-16 shrink-0">算法</span>
        <span className="min-w-0 flex-1">摘要值</span>
        <span className="shrink-0">操作</span>
      </div>
      <div className="divide-y divide-[var(--border-subtle)]">
        {ALGORITHMS.map((alg) => {
          const raw = item[alg.key];
          const isMatch =
            Boolean(normalizedExpected) && Boolean(raw) && raw.toLowerCase() === normalizedExpected;
          const formatted = raw ? formatHash(raw) : "";
          return (
            <div
              key={alg.key}
              className={`flex items-center gap-3 px-3 py-2 text-[12px] transition-colors ${
                isMatch ? "bg-emerald-500/12" : "hover:bg-[var(--bg-hover-soft)]"
              }`}
            >
              <span
                className={`w-16 shrink-0 font-mono text-[11px] font-semibold ${
                  isMatch
                    ? "text-emerald-600 dark:text-emerald-400"
                    : "text-[var(--text-secondary)]"
                }`}
              >
                {alg.label}
              </span>
              {raw ? (
                <span
                  className={`min-w-0 flex-1 select-all font-mono text-[11.5px] break-all ${
                    isMatch
                      ? "font-semibold text-emerald-700 dark:text-emerald-300"
                      : "text-[var(--text-primary)]"
                  }`}
                >
                  {formatted}
                </span>
              ) : (
                <span className="min-w-0 flex-1 text-[11px] italic text-[var(--text-muted)]">
                  仅桌面端支持（浏览器 Web Crypto 未内置 {alg.label}）
                </span>
              )}
              <div className="flex shrink-0 items-center gap-1.5">
                {isMatch && <Badge tone="green">✓ 匹配</Badge>}
                {raw && <CopyButton text={formatted} size="xs" />}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );

  return (
    <ToolShell
      title="文件哈希校验"
      description="流式计算 MD5 / SHA1 / SHA256 / SHA512 / CRC32 并支持哈希比对"
      fullHeight
      actions={
        <>
          <Button
            size="sm"
            variant="secondary"
            onClick={() => setUppercase((v) => !v)}
            title="切换十六进制大小写"
            className={`font-mono ${
              uppercase
                ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]"
                : ""
            }`}
          >
            {uppercase ? "UPPER" : "lower"}
          </Button>
          <SegmentedControl
            ariaLabel="哈希校验模式"
            size="sm"
            value={mode}
            onChange={setMode}
            options={[
              { value: "file", label: "文件校验", icon: <FileCheck2 className="h-3.5 w-3.5" /> },
              { value: "text", label: "文本哈希", icon: <FileText className="h-3.5 w-3.5" /> },
            ]}
          />
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col">
        <NativeOnlyNotice message="浏览器预览模式通过 Web Crypto 计算 SHA-1 / SHA-256 / SHA-512；MD5、CRC32 及大文件原生流式校验请在桌面端使用。" />

        <input
          ref={fileInputRef}
          type="file"
          multiple
          className="hidden"
          onChange={(e) => {
            if (e.target.files?.length) void handleBrowserFiles(e.target.files);
            e.target.value = "";
          }}
        />

        <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[340px_minmax(0,1fr)] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
          {/* Left: File Dropzone / Text Input + Expected Hash Compare */}
          <div className="flex h-full min-h-0 flex-col gap-4">
            {mode === "file" ? (
              <SectionCard
                title="导入校验文件"
                className="flex min-h-0 flex-1 flex-col"
                bodyClassName="flex flex-1 min-h-0 flex-col"
                extra={
                  fileResults.length > 0 ? (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setFileResults([])}
                      disabled={computingFiles}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      清空列表
                    </Button>
                  ) : undefined
                }
              >
                <div
                  onDragOver={(e) => {
                    if (native) return;
                    e.preventDefault();
                    setDragOver(true);
                  }}
                  onDragLeave={() => setDragOver(false)}
                  onDrop={(e) => {
                    if (native) return;
                    e.preventDefault();
                    setDragOver(false);
                    if (e.dataTransfer.files?.length) void handleBrowserFiles(e.dataTransfer.files);
                  }}
                  className={`flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed px-5 py-8 text-center transition-colors ${
                    dragOver
                      ? "border-[var(--accent)] bg-[var(--accent-soft)]"
                      : "border-[var(--border-strong)] bg-[var(--bg-surface)] hover:border-[var(--accent)] hover:bg-[var(--accent-soft)]/50"
                  }`}
                >
                  <div
                    className={`mb-3 flex h-10 w-10 items-center justify-center rounded-xl border transition-colors ${
                      dragOver
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent)]"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-muted)]"
                    }`}
                  >
                    <ShieldCheck className="h-5 w-5" />
                  </div>
                  <p className="m-0 text-[13.5px] font-semibold text-[var(--text-primary)]">
                    {fileResults.length === 0 ? "选择或拖入校验文件" : "继续添加校验文件"}
                  </p>
                  <p className="mt-1.5 text-[12px] leading-relaxed text-[var(--text-muted)]">
                    {native
                      ? "支持同时选择多个文件流式计算摘要，并自动标记 SHA-256 相同的文件"
                      : "拖拽一个或多个文件到此处，或点击下方按钮在浏览器本地计算哈希"}
                  </p>
                  <div className="mt-4">
                    <Button
                      size="sm"
                      variant="primary"
                      onClick={() => void handlePickFiles()}
                      disabled={computingFiles}
                    >
                      {computingFiles ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : (
                        <FilePlus className="h-3.5 w-3.5" />
                      )}
                      {computingFiles ? "计算中..." : "选择文件"}
                    </Button>
                  </div>
                </div>
              </SectionCard>
            ) : (
              <SectionCard
                title="待计算文本（实时计算）"
                className="flex min-h-0 flex-1 flex-col"
                bodyClassName="flex flex-1 min-h-0 flex-col"
                extra={
                  <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                    <span>{formatBytes(textByteLength)}</span>
                    {textInput && (
                      <Button size="xs" variant="ghost" onClick={() => setTextInput("")}>
                        清空
                      </Button>
                    )}
                  </div>
                }
              >
                <textarea
                  value={textInput}
                  onChange={(e) => setTextInput(e.target.value)}
                  placeholder="输入或粘贴任意 UTF-8 文本，实时生成摘要..."
                  className="min-h-[160px] w-full flex-1 resize-none rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                />
              </SectionCard>
            )}

            {/* Expected Hash Comparison Bar */}
            <SectionCard title="校验比对栏" className="shrink-0">
              <div className="space-y-2">
                <input
                  type="text"
                  value={expected}
                  onChange={(e) => setExpected(e.target.value)}
                  placeholder="粘贴预期哈希值（忽略空格与大小写）..."
                  className={`h-8 w-full rounded-lg border bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:bg-[var(--bg-surface)] ${
                    normalizedExpected && activeResults.length > 0
                      ? matches.length > 0
                        ? "border-emerald-500 ring-1 ring-emerald-500/25"
                        : "border-rose-500 ring-1 ring-rose-500/25"
                      : "border-[var(--border-color)] focus:border-[var(--accent)]"
                  }`}
                />
                <div className="flex items-center gap-1.5">
                  <Button size="xs" variant="secondary" onClick={() => void handlePasteExpected()}>
                    <ClipboardPaste className="h-3.5 w-3.5" />
                    粘贴剪贴板
                  </Button>
                  {expected && (
                    <Button size="xs" variant="ghost" onClick={() => setExpected("")}>
                      清空
                    </Button>
                  )}
                </div>
              </div>

              {normalizedExpected && activeResults.length > 0 && (
                <div className="mt-2.5 flex flex-wrap items-center gap-1.5">
                  {matches.length > 0 ? (
                    matches.map((m, i) => (
                      <span
                        key={`${m.label}-${m.algo}-${i}`}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[11.5px] font-medium text-emerald-700 dark:text-emerald-300"
                      >
                        <CheckCircle2 className="h-3.5 w-3.5 shrink-0" />
                        ✓ 匹配 {m.algo}
                        {activeResults.length > 1 ? ` · ${m.label}` : ""}
                      </span>
                    ))
                  ) : (
                    <span className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[11.5px] font-medium text-rose-700 dark:text-rose-300">
                      <XCircle className="h-3.5 w-3.5 shrink-0" />
                      不匹配：未在当前结果中找到一致的哈希值
                    </span>
                  )}
                </div>
              )}
            </SectionCard>
          </div>

          {/* Right: Full-Height Hash Results */}
          <SectionCard
            title={mode === "file" ? `哈希摘要结果 (${fileResults.length})` : "文本哈希结果"}
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex flex-1 min-h-0 flex-col overflow-y-auto"
            extra={
              mode === "file" ? (
                <div className="flex items-center gap-1.5">
                  {sha256Groups.size > 0 && (
                    <Badge tone="green">
                      {sha256Groups.size} 组 SHA-256 一致
                    </Badge>
                  )}
                  {fileResults.length > 0 && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => setFileResults([])}
                      disabled={computingFiles}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      清空
                    </Button>
                  )}
                </div>
              ) : textResult ? (
                <div className="flex items-center gap-1.5">
                  {computingText && (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                  )}
                  <Badge tone="neutral">{formatBytes(textResult.size)}</Badge>
                  <Badge tone="blue">{textResult.durationMs} ms</Badge>
                </div>
              ) : undefined
            }
          >
            {mode === "file" ? (
              <div
                onDragOver={(e) => {
                  if (native) return;
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  if (native) return;
                  e.preventDefault();
                  setDragOver(false);
                  if (e.dataTransfer.files?.length) void handleBrowserFiles(e.dataTransfer.files);
                }}
                className="flex min-h-0 flex-1 flex-col"
              >
                {fileResults.length === 0 ? (
                  <EmptyState
                    className="flex-1"
                    icon={<FileCheck2 className="h-5 w-5" />}
                    title="等待计算文件摘要"
                    description="在左侧选择或拖入文件，右侧将展示 MD5 / SHA-1 / SHA-256 / SHA-512 / CRC32 校验结果"
                    action={
                      <Button size="sm" variant="primary" onClick={() => void handlePickFiles()}>
                        <FilePlus className="h-3.5 w-3.5" />
                        选择文件
                      </Button>
                    }
                  />
                ) : (
                  <div className="space-y-3">
                    {fileResults.map((item) => {
                      const groupId = item.sha256
                        ? sha256Groups.get(item.sha256.toLowerCase())
                        : undefined;
                      const groupTone =
                        groupId !== undefined
                          ? GROUP_TONES[(groupId - 1) % GROUP_TONES.length]
                          : "neutral";
                      return (
                        <div
                          key={item.label}
                          className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)]/60 p-3"
                        >
                          <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                            <div className="min-w-0">
                              <p className="truncate text-[13px] font-semibold text-[var(--text-primary)]">
                                {basename(item.label)}
                              </p>
                              {item.label !== basename(item.label) && (
                                <p className="mt-0.5 truncate font-mono text-[10.5px] text-[var(--text-muted)]">
                                  {item.label}
                                </p>
                              )}
                            </div>
                            <div className="flex shrink-0 items-center gap-1.5">
                              {groupId !== undefined && (
                                <Badge tone={groupTone}>内容一致 #{groupId}</Badge>
                              )}
                              <Badge tone="neutral">{formatBytes(item.size)}</Badge>
                              {!item.error && (
                                <Badge tone="blue">{item.durationMs} ms</Badge>
                              )}
                              <button
                                type="button"
                                title="移除"
                                aria-label="移除文件"
                                onClick={() =>
                                  setFileResults((prev) =>
                                    prev.filter((r) => r.label !== item.label),
                                  )
                                }
                                className="inline-flex h-6 w-6 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition-colors hover:bg-[var(--bg-hover)] hover:text-rose-500"
                              >
                                <X className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                          {item.error ? (
                            <AlertBanner tone="error">计算失败: {item.error}</AlertBanner>
                          ) : (
                            renderHashTable(item)
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            ) : !textResult ? (
              <EmptyState
                className="flex-1"
                icon={<FileText className="h-5 w-5" />}
                title="在左侧输入待计算文本"
                description="输入任意 UTF-8 文本即可实时计算 MD5、SHA-1、SHA-256、SHA-512 与 CRC32"
              />
            ) : (
              renderHashTable(textResult)
            )}
          </SectionCard>
        </div>
      </div>
    </ToolShell>
  );
}
