import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import {
  ClipboardPaste,
  ImagePlus,
  Languages,
  Loader2,
  RefreshCw,
  ScanText,
  Scissors,
  StickyNote,
  Trash2,
  WrapText,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  CopyButton,
  NativeOnlyNotice,
  PermissionNotice,
  ToolShell,
} from "@/components/ui";
import { api, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";
import type { OcrResult } from "@/types/tools";

const OCR_LANGUAGES = [
  { code: "zh-Hans", label: "简体中文" },
  { code: "zh-Hant", label: "繁體中文" },
  { code: "en-US", label: "English" },
  { code: "ja-JP", label: "日本語" },
  { code: "ko-KR", label: "한국어" },
] as const;

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result));
    reader.onerror = () => reject(reader.error ?? new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function mergeBrokenLines(raw: string): string {
  const paragraphs = raw.split(/\r?\n\s*\r?\n/);
  return paragraphs
    .map((p) => {
      const lines = p
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      let out = "";
      for (const line of lines) {
        if (!out) {
          out = line;
          continue;
        }
        const prevChar = out[out.length - 1];
        const nextChar = line[0];
        const isCjk =
          /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af，。！？；：、）】》]/.test(prevChar) &&
          /[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af（【《]/.test(nextChar);
        if (prevChar === "-") {
          out = out.slice(0, -1) + line;
        } else {
          out += isCjk ? line : ` ${line}`;
        }
      }
      return out;
    })
    .join("\n\n");
}

export default function OcrTool() {
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const pendingAction = useAppStore((s) => s.pendingAction);
  const consumeAction = useAppStore((s) => s.consumeAction);
  const platformOs = useAppStore((s) => s.platformInfo?.os ?? "");
  const isMac = platformOs ? platformOs === "macos" : /Mac|iPhone|iPad/i.test(navigator.platform);
  const pasteShortcut = isMac ? "⌘V" : "Ctrl+V";
  const toast = useAppStore((s) => s.toast);

  const [imageDataUrl, setImageDataUrl] = useState<string | null>(null);
  const [languages, setLanguages] = useState<string[]>(["zh-Hans", "en-US"]);
  const [rawText, setRawText] = useState("");
  const [editedText, setEditedText] = useState("");
  const [mergeLines, setMergeLines] = useState(false);
  const [meta, setMeta] = useState<Pick<OcrResult, "engine" | "durationMs"> | null>(null);
  const [running, setRunning] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const reqIdRef = useRef(0);
  const languagesRef = useRef(languages);
  languagesRef.current = languages;

  const executeOcr = useCallback(
    async (dataUrl: string, langs?: string[]) => {
      const reqId = ++reqIdRef.current;
      setImageDataUrl(dataUrl);
      setErrorMsg(null);
      if (!isTauri()) {
        setRunning(false);
        setMeta({ engine: "Preview Stub", durationMs: 0 });
        setRawText("");
        setEditedText("");
        setErrorMsg("离线 OCR 引擎（Apple Vision / Windows.Media.Ocr / Tesseract）需在 Tauri 桌面端运行。");
        return;
      }
      setRunning(true);
      try {
        const res = await api.runOcr({
          imageDataUrl: dataUrl,
          languages: langs ?? languagesRef.current,
        });
        if (reqId !== reqIdRef.current) return;
        setRawText(res.text);
        setEditedText(mergeLines ? mergeBrokenLines(res.text) : res.text);
        setMeta({ engine: res.engine, durationMs: res.durationMs });
        if (!res.text.trim()) {
          toast("未在图片中识别到文字", "info");
        } else {
          toast(`识别完成 (${res.durationMs} ms)`, "success");
        }
      } catch (e) {
        if (reqId !== reqIdRef.current) return;
        const msg = String(e);
        setErrorMsg(msg);
        toast(`OCR 识别失败: ${msg}`, "error");
      } finally {
        if (reqId === reqIdRef.current) {
          setRunning(false);
        }
      }
    },
    [mergeLines, toast],
  );

  const handleToggleMerge = () => {
    const next = !mergeLines;
    setMergeLines(next);
    if (rawText) {
      setEditedText(next ? mergeBrokenLines(rawText) : rawText);
    } else if (editedText && next) {
      setEditedText(mergeBrokenLines(editedText));
    }
  };

  const toggleLanguage = (code: string) => {
    setLanguages((prev) => {
      if (prev.includes(code)) {
        return prev.length === 1 ? prev : prev.filter((c) => c !== code);
      }
      return [...prev, code];
    });
  };

  const handleOverlayOcr = useCallback(async () => {
    if (!isTauri()) {
      toast("截图 OCR 需在桌面端运行", "info");
      return;
    }
    try {
      await api.openCaptureWindow("ocr");
    } catch (e) {
      toast(`打开 OCR 截图失败: ${String(e)}`, "error");
    }
  }, [toast]);

  const handleInteractiveOcr = async () => {
    if (!isTauri()) {
      toast("交互截图需在桌面端运行", "info");
      return;
    }
    try {
      const snap = await api.captureScreen("interactive");
      if (snap?.dataUrl) {
        await executeOcr(snap.dataUrl);
      }
    } catch (e) {
      toast(`截图失败: ${String(e)}`, "error");
    }
  };

  const handlePasteBtn = async () => {
    try {
      if (isTauri()) {
        const url = await api.getCurrentClipboardImage();
        if (!url) {
          toast("剪贴板中暂无图片", "info");
          return;
        }
        await executeOcr(url);
        return;
      }
      toast("请按 ⌘V / Ctrl+V 直接粘贴图片，或拖入本地图片", "info");
    } catch (e) {
      toast(`读取剪贴板失败: ${String(e)}`, "error");
    }
  };

  // Auto-run OCR when receiving image handoff
  useEffect(() => {
    const incoming = consumeHandoff("ocr");
    if (incoming?.imageDataUrl) {
      void executeOcr(incoming.imageDataUrl);
    }
  }, [handoff, consumeHandoff, executeOcr]);

  useEffect(() => {
    if (consumeAction("ocr")) {
      void handleOverlayOcr();
    }
  }, [pendingAction, consumeAction, handleOverlayOcr]);

  // Cmd/Ctrl+V paste listener
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target?.tagName === "TEXTAREA" || target?.tagName === "INPUT") return;
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void fileToDataUrl(file).then((url) => executeOcr(url));
            return;
          }
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [executeOcr]);

  const stats = useMemo(() => {
    const chars = editedText.length;
    const lines = editedText ? editedText.split(/\r?\n/).length : 0;
    return { chars, lines };
  }, [editedText]);

  return (
    <ToolShell
      title="OCR 文字识别"
      description="离线提取截图或图片中的多语言文字（macOS Apple Vision / Windows.Media.Ocr / Tesseract）"
      fullHeight
      actions={
        <>
          <Button variant="primary" size="sm" onClick={() => void handleOverlayOcr()}>
            <Scissors className="h-3.5 w-3.5" />
            截图并识别
          </Button>
          {isTauri() && isMac && (
            <Button variant="secondary" size="sm" onClick={() => void handleInteractiveOcr()}>
              交互截图 OCR
            </Button>
          )}
          <Button variant="secondary" size="sm" onClick={() => void handlePasteBtn()}>
            <ClipboardPaste className="h-3.5 w-3.5" />
            粘贴图片
          </Button>
          <Button variant="secondary" size="sm" onClick={() => fileInputRef.current?.click()}>
            <ImagePlus className="h-3.5 w-3.5" />
            上传图片
          </Button>
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            onChange={(e) => {
              const f = e.target.files?.[0];
              e.target.value = "";
              if (f) void fileToDataUrl(f).then((url) => executeOcr(url));
            }}
            className="hidden"
          />
        </>
      }
    >
      <div className="flex h-full min-h-0 flex-col gap-3">
        {!isTauri() && (
          <div className="shrink-0 [&>div]:mb-0">
            <NativeOnlyNotice message="浏览器预览模式不支持调用本地 OCR 引擎；通过 pnpm tauri dev 启动桌面端即可完全离线高精度识别。" />
          </div>
        )}
        <PermissionNotice
          kind="screen_recording"
          message="未授予 macOS「屏幕录制」权限，截图 OCR 可能失败（粘贴或上传本地图片不受影响）。"
          className="shrink-0"
        />

        {/* Language multi-select bar */}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] px-3.5 py-2 [box-shadow:var(--card-shadow)]">
          <div className="flex flex-wrap items-center gap-1.5">
            <span className="mr-1 text-[11.5px] font-medium text-[var(--text-muted)]">
              识别语言:
            </span>
            {OCR_LANGUAGES.map((lang) => {
              const active = languages.includes(lang.code);
              return (
                <button
                  key={lang.code}
                  type="button"
                  aria-pressed={active}
                  onClick={() => toggleLanguage(lang.code)}
                  className={`cursor-pointer rounded-full border px-3 py-1 text-[11.5px] font-medium transition-colors ${
                    active
                      ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                      : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                  }`}
                >
                  {lang.label}
                </button>
              );
            })}
          </div>
          {meta && (
            <div className="flex items-center gap-1.5">
              <Badge tone="blue">{meta.engine}</Badge>
              {meta.durationMs > 0 && (
                <Badge tone="neutral" className="font-mono tabular-nums">
                  {meta.durationMs} ms
                </Badge>
              )}
            </div>
          )}
        </div>

        {/* Split view: image left, editable text right */}
        <div className="grid min-h-0 flex-1 grid-cols-1 gap-3.5 md:grid-cols-2">
          {/* Left: Source image */}
          <div
            onDragOver={(e) => {
              e.preventDefault();
              setDragOver(true);
            }}
            onDragLeave={() => setDragOver(false)}
            onDrop={(e) => {
              e.preventDefault();
              setDragOver(false);
              const f = e.dataTransfer.files?.[0];
              if (f && f.type.startsWith("image/")) {
                void fileToDataUrl(f).then((url) => executeOcr(url));
              }
            }}
            className={`flex min-h-0 flex-col overflow-hidden rounded-xl border bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] transition-colors ${
              dragOver
                ? "border-[var(--accent)] ring-2 ring-[var(--accent-soft)]"
                : "border-[var(--border-color)]"
            }`}
          >
            <div className="flex shrink-0 items-center justify-between border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2">
              <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">源图片</span>
              {imageDataUrl && (
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="secondary"
                    disabled={running}
                    onClick={() => void executeOcr(imageDataUrl)}
                  >
                    <RefreshCw className={`h-3 w-3 ${running ? "animate-spin" : ""}`} />
                    重新识别
                  </Button>
                  <Button
                    size="xs"
                    variant="ghost"
                    aria-label="清空图片"
                    title="清空图片"
                    onClick={() => {
                      reqIdRef.current += 1;
                      setRunning(false);
                      setImageDataUrl(null);
                      setRawText("");
                      setEditedText("");
                      setMeta(null);
                      setErrorMsg(null);
                    }}
                  >
                    <Trash2 className="h-3 w-3" />
                  </Button>
                </div>
              )}
            </div>

            <div className="bg-checkerboard flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
              {imageDataUrl ? (
                <img
                  src={imageDataUrl}
                  alt="待识别图片"
                  className="max-h-full max-w-full rounded-lg object-contain shadow-sm"
                />
              ) : (
                <div className="flex flex-col items-center px-6 text-center">
                  <div className="mb-3 flex h-11 w-11 items-center justify-center rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] text-[var(--text-muted)]">
                    <ScanText className="h-5 w-5" />
                  </div>
                  <p className="m-0 text-[13.5px] font-semibold text-[var(--text-primary)]">
                    拖放图片到此处，或按 {pasteShortcut} 粘贴截图
                  </p>
                  <p className="mt-1.5 text-[12px] text-[var(--text-muted)]">
                    点击右上角「截图并识别」可直接框选屏幕任意区域自动提取文字
                  </p>
                  <Button
                    size="sm"
                    variant="secondary"
                    className="mt-4"
                    onClick={() => fileInputRef.current?.click()}
                  >
                    <ImagePlus className="h-3.5 w-3.5" />
                    选择本地图片
                  </Button>
                </div>
              )}
            </div>
          </div>

          {/* Right: Extracted text editor */}
          <div className="flex min-h-0 flex-col overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)]">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-2">
              <div className="flex items-center gap-2">
                <span className="text-[12.5px] font-semibold text-[var(--text-primary)]">
                  识别结果
                </span>
                {running && (
                  <span className="inline-flex items-center gap-1 text-[11.5px] text-[var(--accent)]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    识别中…
                  </span>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1.5">
                <Button
                  size="xs"
                  variant={mergeLines ? "primary" : "secondary"}
                  onClick={handleToggleMerge}
                  title="智能合并段落内断行"
                >
                  <WrapText className="h-3 w-3" />
                  合并换行
                </Button>
                <CopyButton text={editedText} size="xs" />
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!editedText.trim()}
                  onClick={() => sendHandoff({ target: "translator", text: editedText })}
                >
                  <Languages className="h-3 w-3" />
                  翻译
                </Button>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={!editedText.trim()}
                  onClick={() => sendHandoff({ target: "sticky-notes", text: editedText })}
                >
                  <StickyNote className="h-3 w-3" />
                  存便签
                </Button>
              </div>
            </div>

            {errorMsg && (
              <div className="shrink-0 px-3.5 pt-3">
                <AlertBanner tone="warning">{errorMsg}</AlertBanner>
              </div>
            )}

            <textarea
              value={editedText}
              onChange={(e) => setEditedText(e.target.value)}
              placeholder="识别出的文字将显示在这里，可直接编辑、合并换行、复制或发送到翻译/便签…"
              className="min-h-0 flex-1 resize-none bg-transparent p-4 text-[13px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] focus:outline-none"
            />

            <div className="flex shrink-0 items-center justify-between border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 px-3.5 py-1.5 font-mono text-[11px] text-[var(--text-muted)] tabular-nums">
              <span>
                {stats.chars} 字符 · {stats.lines} 行
              </span>
              <span>离线本地处理，图片不上传云端</span>
            </div>
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
