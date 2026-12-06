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
  Badge,
  Button,
  CopyButton,
  EmptyState,
  NativeOnlyNotice,
  SectionCard,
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
            const encoded = new TextEncoder().encode(textInput);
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
    <div className="divide-y divide-[var(--border-color)] rounded-lg border border-[var(--border-color)]">
      {ALGORITHMS.map((alg) => {
        const raw = item[alg.key];
        const isMatch =
          Boolean(normalizedExpected) && Boolean(raw) && raw.toLowerCase() === normalizedExpected;
        const formatted = raw ? formatHash(raw) : "";
        return (
          <div
            key={alg.key}
            className={`flex items-center gap-3 px-3 py-2 text-[12px] transition ${
              isMatch ? "bg-emerald-500/12" : "hover:bg-[var(--bg-subtle)]/60"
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
  );

  return (
    <ToolShell
      title="文件哈希校验"
      description="流式计算 MD5 / SHA1 / SHA256 / SHA512 / CRC32 并支持哈希比对"
      actions={
        <>
          <button
            type="button"
            onClick={() => setUppercase((v) => !v)}
            title="切换十六进制大小写"
            className={`rounded-lg border px-2.5 py-1.5 font-mono text-[11.5px] font-medium transition ${
              uppercase
                ? "border-[var(--accent)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                : "border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)]"
            }`}
          >
            {uppercase ? "UPPER" : "lower"}
          </button>
          <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
            <button
              type="button"
              onClick={() => setMode("file")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition ${
                mode === "file"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FileCheck2 className="h-3.5 w-3.5" />
              文件校验
            </button>
            <button
              type="button"
              onClick={() => setMode("text")}
              className={`inline-flex items-center gap-1.5 rounded-md px-3 py-1 text-[12px] font-medium transition ${
                mode === "text"
                  ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              <FileText className="h-3.5 w-3.5" />
              文本哈希
            </button>
          </div>
        </>
      }
    >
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

      <div className="space-y-4">
        {/* Expected Hash Comparison Bar */}
        <SectionCard title="校验比对栏">
          <div className="flex flex-wrap items-center gap-2">
            <input
              type="text"
              value={expected}
              onChange={(e) => setExpected(e.target.value)}
              placeholder="粘贴预期哈希值（自动忽略首尾空格与大小写，实时匹配算法）..."
              className={`min-w-[240px] flex-1 rounded-lg border bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[12px] outline-none transition ${
                normalizedExpected && activeResults.length > 0
                  ? matches.length > 0
                    ? "border-emerald-500 ring-1 ring-emerald-500/30"
                    : "border-rose-500 ring-1 ring-rose-500/30"
                  : "border-[var(--border-color)] focus:border-[var(--accent)]"
              }`}
            />
            <Button size="sm" variant="secondary" onClick={() => void handlePasteExpected()}>
              <ClipboardPaste className="h-3.5 w-3.5" />
              粘贴
            </Button>
            {expected && (
              <Button size="sm" variant="ghost" onClick={() => setExpected("")}>
                清空
              </Button>
            )}
          </div>

          {normalizedExpected && activeResults.length > 0 && (
            <div className="mt-2.5 flex flex-wrap items-center gap-2">
              {matches.length > 0 ? (
                matches.map((m, i) => (
                  <span
                    key={`${m.label}-${m.algo}-${i}`}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-emerald-500/30 bg-emerald-500/10 px-2.5 py-1 text-[12px] font-medium text-emerald-700 dark:text-emerald-300"
                  >
                    <CheckCircle2 className="h-3.5 w-3.5" />
                    ✓ 匹配 {m.algo}
                    {activeResults.length > 1 ? ` · ${m.label}` : ""}
                  </span>
                ))
              ) : (
                <span className="inline-flex items-center gap-1.5 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1 text-[12px] font-medium text-rose-700 dark:text-rose-300">
                  <XCircle className="h-3.5 w-3.5" />
                  不匹配：未在当前结果中找到一致的哈希值
                </span>
              )}
            </div>
          )}
        </SectionCard>

        {mode === "file" ? (
          <div className="space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <Button variant="primary" onClick={() => void handlePickFiles()} disabled={computingFiles}>
                  {computingFiles ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <FilePlus className="h-3.5 w-3.5" />
                  )}
                  {computingFiles ? "计算中..." : "选择文件"}
                </Button>
                {fileResults.length > 0 && (
                  <Button
                    variant="ghost"
                    onClick={() => setFileResults([])}
                    disabled={computingFiles}
                  >
                    <Trash2 className="h-3.5 w-3.5" />
                    清空列表
                  </Button>
                )}
              </div>

              {sha256Groups.size > 0 && (
                <Badge tone="green">
                  发现 {sha256Groups.size} 组 SHA-256 完全一致的文件
                </Badge>
              )}
            </div>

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
              className={`rounded-xl transition ${dragOver ? "ring-2 ring-[var(--accent)]" : ""}`}
            >
              {fileResults.length === 0 ? (
                <EmptyState
                  icon={<ShieldCheck className="h-10 w-10" />}
                  title="尚未选择校验文件"
                  description={
                    native
                      ? "支持同时选择多个文件流式计算摘要，并自动标记 SHA-256 相同的文件"
                      : "拖拽一个或多个文件到此处，或点击“选择文件”在浏览器本地计算哈希"
                  }
                  action={
                    <Button variant="primary" onClick={() => void handlePickFiles()}>
                      <FilePlus className="h-4 w-4" />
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
                      <SectionCard
                        key={item.label}
                        title={basename(item.label)}
                        extra={
                          <div className="flex items-center gap-1.5">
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
                              onClick={() =>
                                setFileResults((prev) =>
                                  prev.filter((r) => r.label !== item.label),
                                )
                              }
                              className="rounded p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-rose-500"
                            >
                              <X className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        }
                      >
                        {item.label !== basename(item.label) && (
                          <p className="mb-2.5 truncate font-mono text-[11px] text-[var(--text-muted)]">
                            {item.label}
                          </p>
                        )}
                        {item.error ? (
                          <p className="rounded-lg border border-rose-500/30 bg-rose-500/5 px-3 py-2 text-[12px] text-rose-600 dark:text-rose-400">
                            计算失败: {item.error}
                          </p>
                        ) : (
                          renderHashTable(item)
                        )}
                      </SectionCard>
                    );
                  })}
                </div>
              )}
            </div>
          </div>
        ) : (
          <div className="space-y-4">
            <SectionCard
              title="待计算文本（实时计算）"
              extra={
                <div className="flex items-center gap-2 text-[11px] text-[var(--text-muted)]">
                  <span>{formatBytes(new TextEncoder().encode(textInput).length)}</span>
                  {textInput && (
                    <Button size="xs" variant="ghost" onClick={() => setTextInput("")}>
                      清空
                    </Button>
                  )}
                </div>
              }
            >
              <textarea
                rows={5}
                value={textInput}
                onChange={(e) => setTextInput(e.target.value)}
                placeholder="输入或粘贴任意 UTF-8 文本，实时生成摘要..."
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] leading-relaxed outline-none focus:border-[var(--accent)]"
              />
            </SectionCard>

            {textResult && (
              <SectionCard
                title="文本哈希结果"
                extra={
                  <div className="flex items-center gap-1.5">
                    {computingText && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin text-[var(--accent)]" />
                    )}
                    <Badge tone="neutral">{formatBytes(textResult.size)}</Badge>
                    <Badge tone="blue">{textResult.durationMs} ms</Badge>
                  </div>
                }
              >
                {renderHashTable(textResult)}
              </SectionCard>
            )}
          </div>
        )}
      </div>
    </ToolShell>
  );
}
