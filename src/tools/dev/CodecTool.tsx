import React, { useEffect, useMemo, useRef, useState } from "react";
import {
  ArrowLeftRight,
  CheckCircle2,
  Download,
  ImagePlus,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
  XCircle,
} from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, ToolShell, formatBytes } from "@/components/ui";
import {
  base64ToUtf8,
  decodeJwt,
  htmlEntitiesDecode,
  htmlEntitiesEncode,
  unicodeEscape,
  unicodeUnescape,
  utf8ToBase64,
  verifyJwtHs256,
} from "@/lib/devUtils";
import { api, isTauri, pickSavePath } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

type CodecTab = "base64" | "base64-image" | "url" | "unicode" | "html" | "jwt";

interface QueryRow {
  id: string;
  key: string;
  value: string;
  enabled: boolean;
}

function parseUrlParams(rawUrl: string): { base: string; rows: QueryRow[]; hash: string } {
  const hashIdx = rawUrl.indexOf("#");
  const hash = hashIdx >= 0 ? rawUrl.slice(hashIdx) : "";
  const withoutHash = hashIdx >= 0 ? rawUrl.slice(0, hashIdx) : rawUrl;
  const qIdx = withoutHash.indexOf("?");
  if (qIdx < 0) {
    return { base: withoutHash, rows: [], hash };
  }
  const base = withoutHash.slice(0, qIdx);
  const query = withoutHash.slice(qIdx + 1);
  if (!query) return { base, rows: [], hash };
  const rows: QueryRow[] = query.split("&").map((pair, idx) => {
    const eq = pair.indexOf("=");
    const rawKey = eq >= 0 ? pair.slice(0, eq) : pair;
    const rawVal = eq >= 0 ? pair.slice(eq + 1) : "";
    const safeDec = (s: string) => {
      try {
        return decodeURIComponent(s.replace(/\+/g, " "));
      } catch {
        return s;
      }
    };
    return {
      id: `${idx}-${rawKey}`,
      key: safeDec(rawKey),
      value: safeDec(rawVal),
      enabled: true,
    };
  });
  return { base, rows, hash };
}

function buildUrlFromParams(base: string, rows: QueryRow[], hash: string): string {
  const active = rows.filter((r) => r.enabled && (r.key !== "" || r.value !== ""));
  if (active.length === 0) return `${base}${hash}`;
  const qs = active
    .map((r) => `${encodeURIComponent(r.key)}=${encodeURIComponent(r.value)}`)
    .join("&");
  return `${base}?${qs}${hash}`;
}

function formatJwtEpoch(sec?: number): string {
  if (sec === undefined) return "—";
  return new Date(sec * 1000).toLocaleString("zh-CN", { hour12: false });
}

async function createSampleHs256Token(secret: string): Promise<string> {
  const now = Math.floor(Date.now() / 1000);
  const header = utf8ToBase64(JSON.stringify({ alg: "HS256", typ: "JWT" }), true);
  const payload = utf8ToBase64(
    JSON.stringify({
      sub: "usr_202601",
      name: "Doraemon 开发者",
      role: "admin",
      iat: now,
      exp: now + 3600 * 24,
    }),
    true,
  );
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sig = await globalThis.crypto.subtle.sign("HMAC", key, enc.encode(`${header}.${payload}`));
  const bytes = new Uint8Array(sig);
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  const b64Sig = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${header}.${payload}.${b64Sig}`;
}

const RASTER_SAVE_EXTS = new Set(["png", "jpg", "jpeg", "webp", "gif", "bmp"]);

function resolveImageDownloadMeta(dataUrl: string, originalName?: string): {
  isSvg: boolean;
  base64Body: string;
  ext: string;
  defaultName: string;
} {
  const match = dataUrl.match(/^data:(image\/[a-zA-Z0-9.+-]+);base64,([\s\S]*)$/i);
  const mime = match ? match[1].toLowerCase() : "image/png";
  const base64Body = match ? match[2] : "";
  const isSvg = mime === "image/svg+xml";

  let ext = "png";
  if (isSvg) {
    ext = "svg";
  } else if (mime === "image/jpeg") {
    ext = "jpg";
  } else if (mime === "image/bmp" || mime === "image/x-ms-bmp") {
    ext = "bmp";
  } else if (mime === "image/webp") {
    ext = "webp";
  } else if (mime === "image/gif") {
    ext = "gif";
  } else if (mime === "image/png") {
    ext = "png";
  }

  let defaultName = originalName?.trim() || `decoded-image.${ext}`;
  const dotIdx = defaultName.lastIndexOf(".");
  const currentExt = dotIdx >= 0 ? defaultName.slice(dotIdx + 1).toLowerCase() : "";
  const validExt = isSvg ? currentExt === "svg" : RASTER_SAVE_EXTS.has(currentExt);
  if (!validExt) {
    const stem = dotIdx > 0 ? defaultName.slice(0, dotIdx) : defaultName;
    defaultName = `${stem}.${ext}`;
  }

  return { isSvg, base64Body, ext, defaultName };
}

export default function CodecTool() {
  const toast = useAppStore((s) => s.toast);
  const [tab, setTab] = useState<CodecTab>("base64");

  // Base64 text
  const [b64Mode, setB64Mode] = useState<"encode" | "decode">("encode");
  const [b64UrlSafe, setB64UrlSafe] = useState(false);
  const [b64Input, setB64Input] = useState("Hello Doraemon! 你好世界 🚀");

  // Base64 image
  const [imgDataUrl, setImgDataUrl] = useState("");
  const [imgMeta, setImgMeta] = useState<{ name?: string; size?: number; w?: number; h?: number }>({});
  const fileInputRef = useRef<HTMLInputElement>(null);

  // URL codec & query editor
  const [urlInput, setUrlInput] = useState(
    "https://api.example.com/v1/search?q=%E5%93%86%E5%95%A6A%E6%A2%A6&page=1&sort=desc#top",
  );
  const [urlMode, setUrlMode] = useState<"component" | "uri">("component");
  const [urlDir, setUrlDir] = useState<"encode" | "decode">("decode");
  const [urlRows, setUrlRows] = useState<QueryRow[]>(() => parseUrlParams(urlInput).rows);
  const [urlBase, setUrlBase] = useState(() => parseUrlParams(urlInput).base);
  const [urlHash, setUrlHash] = useState(() => parseUrlParams(urlInput).hash);

  // Unicode
  const [uniDir, setUniDir] = useState<"encode" | "decode">("encode");
  const [uniInput, setUniInput] = useState("哆啦A梦 工具箱 ✨");

  // HTML entities
  const [htmlDir, setHtmlDir] = useState<"encode" | "decode">("encode");
  const [htmlInput, setHtmlInput] = useState(`<a href="https://example.com?a=1&b=2">'Doraemon'</a>`);

  // JWT
  const [jwtToken, setJwtToken] = useState("");
  const [jwtSecret, setJwtSecret] = useState("doraemon-secret");
  const [jwtVerifyState, setJwtVerifyState] = useState<{
    checked: boolean;
    valid: boolean;
    error?: string;
  }>({ checked: false, valid: false });

  const b64Output = useMemo(() => {
    if (!b64Input) return { text: "", error: "" };
    try {
      return {
        text: b64Mode === "encode" ? utf8ToBase64(b64Input, b64UrlSafe) : base64ToUtf8(b64Input),
        error: "",
      };
    } catch (e) {
      return { text: "", error: e instanceof Error ? e.message : String(e) };
    }
  }, [b64Input, b64Mode, b64UrlSafe]);

  const urlOutput = useMemo(() => {
    if (!urlInput) return { text: "", error: "" };
    try {
      if (urlDir === "encode") {
        return {
          text: urlMode === "component" ? encodeURIComponent(urlInput) : encodeURI(urlInput),
          error: "",
        };
      }
      return {
        text: urlMode === "component" ? decodeURIComponent(urlInput) : decodeURI(urlInput),
        error: "",
      };
    } catch (e) {
      return { text: "", error: `URL 解码失败: ${e instanceof Error ? e.message : String(e)}` };
    }
  }, [urlInput, urlDir, urlMode]);

  const syncFromRawUrl = (next: string) => {
    setUrlInput(next);
    const parsed = parseUrlParams(next);
    setUrlBase(parsed.base);
    setUrlRows(parsed.rows);
    setUrlHash(parsed.hash);
  };

  const updateQueryRows = (nextRows: QueryRow[]) => {
    setUrlRows(nextRows);
    setUrlInput(buildUrlFromParams(urlBase, nextRows, urlHash));
  };

  const uniOutput = useMemo(() => {
    if (!uniInput) return "";
    return uniDir === "encode" ? unicodeEscape(uniInput) : unicodeUnescape(uniInput);
  }, [uniInput, uniDir]);

  const htmlOutput = useMemo(() => {
    if (!htmlInput) return "";
    return htmlDir === "encode" ? htmlEntitiesEncode(htmlInput) : htmlEntitiesDecode(htmlInput);
  }, [htmlInput, htmlDir]);

  const jwtDecoded = useMemo(() => (jwtToken.trim() ? decodeJwt(jwtToken) : null), [jwtToken]);

  useEffect(() => {
    if (!jwtToken.trim() || !jwtSecret.trim()) {
      setJwtVerifyState({ checked: false, valid: false });
      return;
    }
    let active = true;
    void verifyJwtHs256(jwtToken, jwtSecret).then((res) => {
      if (!active) return;
      setJwtVerifyState({ checked: true, valid: res.valid, error: res.error });
    });
    return () => {
      active = false;
    };
  }, [jwtToken, jwtSecret]);

  const handleImageFile = (file: File) => {
    const reader = new FileReader();
    reader.onload = () => {
      if (typeof reader.result === "string") {
        setImgDataUrl(reader.result);
        setImgMeta({ name: file.name, size: file.size });
      }
    };
    reader.readAsDataURL(file);
  };

  const normalizedImgSrc = useMemo(() => {
    const trimmed = imgDataUrl.trim();
    if (!trimmed) return "";
    if (/^data:image\/[a-zA-Z0-9.+-]+;base64,/i.test(trimmed)) return trimmed;
    if (/^[A-Za-z0-9+/=\s]+$/.test(trimmed) && trimmed.length > 32) {
      return `data:image/png;base64,${trimmed.replace(/\s+/g, "")}`;
    }
    return "";
  }, [imgDataUrl]);

  const handleDownloadImage = async () => {
    if (!normalizedImgSrc) return;
    const { isSvg, base64Body, defaultName } = resolveImageDownloadMeta(
      normalizedImgSrc,
      imgMeta.name,
    );

    if (isTauri()) {
      try {
        const path = await pickSavePath({
          title: isSvg ? "保存 SVG 图片" : "保存图片",
          defaultPath: defaultName,
          filters: isSvg
            ? [{ name: "SVG 图片", extensions: ["svg"] }]
            : [{ name: "图片文件", extensions: ["png", "jpg", "jpeg", "webp", "gif", "bmp"] }],
        });
        if (!path) return;
        if (isSvg) {
          const svgText = base64ToUtf8(base64Body);
          await api.saveTextFile(path, svgText);
        } else {
          await api.saveDataUrlImage(normalizedImgSrc, path);
        }
        toast("图片已保存", "success");
      } catch (e) {
        toast(`保存图片失败: ${e instanceof Error ? e.message : String(e)}`, "error");
      }
      return;
    }

    const a = document.createElement("a");
    a.href = normalizedImgSrc;
    a.download = defaultName;
    a.click();
  };

  const tabs: { id: CodecTab; label: string }[] = [
    { id: "base64", label: "Base64 文本" },
    { id: "base64-image", label: "Base64 图片" },
    { id: "url", label: "URL 编解码" },
    { id: "unicode", label: "Unicode (\\uXXXX)" },
    { id: "html", label: "HTML 实体" },
    { id: "jwt", label: "JWT 解析" },
  ];

  return (
    <ToolShell
      title="编解码与 JWT"
      description="Base64（文本 / 图片）、URL 参数编辑、Unicode、HTML 实体与 JWT 解析校验"
    >
      <div className="mb-4 flex flex-wrap gap-1.5 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-1.5">
        {tabs.map((t) => (
          <button
            key={t.id}
            type="button"
            onClick={() => setTab(t.id)}
            className={`rounded-lg px-3 py-1.5 text-[12px] font-medium transition ${
              tab === t.id
                ? "bg-[var(--accent)] text-white shadow-xs"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            }`}
          >
            {t.label}
          </button>
        ))}
      </div>

      {tab === "base64" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-0.5">
                {(
                  [
                    ["encode", "编码 Encode"],
                    ["decode", "解码 Decode"],
                  ] as const
                ).map(([m, label]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setB64Mode(m)}
                    className={`rounded-md px-3 py-1 text-[12px] font-medium transition ${
                      b64Mode === m
                        ? "bg-[var(--accent)] text-white"
                        : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-[12px] text-[var(--text-secondary)]">
                <input
                  type="checkbox"
                  checked={b64UrlSafe}
                  onChange={(e) => setB64UrlSafe(e.target.checked)}
                  className="rounded"
                />
                URL-Safe（- / _ 且无 =）
              </label>
            </div>
            <div className="flex items-center gap-1.5">
              <Button
                size="xs"
                disabled={!b64Output.text}
                onClick={() => {
                  setB64Input(b64Output.text);
                  setB64Mode((m) => (m === "encode" ? "decode" : "encode"));
                }}
              >
                <ArrowLeftRight className="h-3.5 w-3.5" />
                反转并交换
              </Button>
              <Button size="xs" variant="ghost" onClick={() => setB64Input("")}>
                清空
              </Button>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SectionCard
              title={b64Mode === "encode" ? "明文 (UTF-8)" : "Base64 字符串"}
              extra={<CopyButton text={b64Input} size="xs" />}
            >
              <textarea
                value={b64Input}
                onChange={(e) => setB64Input(e.target.value)}
                rows={10}
                spellCheck={false}
                placeholder="输入待处理文本..."
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </SectionCard>
            <SectionCard
              title={b64Mode === "encode" ? "Base64 结果" : "解码明文 (UTF-8)"}
              extra={<CopyButton text={b64Output.text} size="xs" />}
            >
              <textarea
                readOnly
                value={b64Output.text}
                rows={10}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none"
              />
              {b64Output.error && (
                <p className="mt-2 text-[12px] text-rose-500">{b64Output.error}</p>
              )}
            </SectionCard>
          </div>
        </div>
      )}

      {tab === "base64-image" && (
        <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
          <SectionCard
            title="图片上传 / 预览"
            extra={
              normalizedImgSrc && (
                <Button size="xs" onClick={() => void handleDownloadImage()}>
                  <Download className="h-3.5 w-3.5" />
                  下载图片
                </Button>
              )
            }
          >
            <div
              onDragOver={(e) => e.preventDefault()}
              onDrop={(e) => {
                e.preventDefault();
                const file = e.dataTransfer.files?.[0];
                if (file && file.type.startsWith("image/")) handleImageFile(file);
              }}
              onClick={() => fileInputRef.current?.click()}
              className="flex cursor-pointer flex-col items-center justify-center rounded-xl border border-dashed border-[var(--border-color)] bg-[var(--bg-subtle)]/50 px-4 py-6 text-center transition hover:border-[var(--accent)]"
            >
              <ImagePlus className="mb-2 h-7 w-7 text-[var(--text-muted)]" />
              <p className="text-[13px] font-medium text-[var(--text-primary)]">
                点击选择或拖拽图片到此
              </p>
              <p className="mt-1 text-[11px] text-[var(--text-muted)]">
                支持 PNG / JPG / WebP / SVG / GIF，自动转为 Data URL
              </p>
              <input
                ref={fileInputRef}
                type="file"
                accept="image/*"
                className="hidden"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (f) handleImageFile(f);
                }}
              />
            </div>

            {normalizedImgSrc && (
              <div className="mt-4 space-y-2">
                <div className="bg-checkerboard flex max-h-[280px] items-center justify-center overflow-hidden rounded-xl border border-[var(--border-color)] p-3">
                  <img
                    src={normalizedImgSrc}
                    alt="Base64 预览"
                    onLoad={(e) => {
                      const img = e.currentTarget;
                      setImgMeta((prev) => ({
                        ...prev,
                        w: img.naturalWidth,
                        h: img.naturalHeight,
                      }));
                    }}
                    className="max-h-[250px] max-w-full rounded object-contain"
                  />
                </div>
                <div className="flex flex-wrap gap-2">
                  {imgMeta.w && imgMeta.h && (
                    <Badge tone="blue">
                      {imgMeta.w} × {imgMeta.h}
                    </Badge>
                  )}
                  {imgMeta.size !== undefined && (
                    <Badge tone="neutral">原始 {formatBytes(imgMeta.size)}</Badge>
                  )}
                  <Badge tone="neutral">Base64 {formatBytes(imgDataUrl.length)}</Badge>
                </div>
              </div>
            )}
          </SectionCard>

          <SectionCard
            title="Data URL / Base64 字符串"
            extra={
              <>
                <CopyButton text={normalizedImgSrc} label="复制 Data URL" size="xs" />
                <CopyButton
                  text={normalizedImgSrc ? `<img src="${normalizedImgSrc}" alt="" />` : ""}
                  label="<img>"
                  size="xs"
                />
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setImgDataUrl("");
                    setImgMeta({});
                  }}
                >
                  清空
                </Button>
              </>
            }
          >
            <textarea
              value={imgDataUrl}
              onChange={(e) => {
                setImgDataUrl(e.target.value);
                setImgMeta({});
              }}
              rows={13}
              spellCheck={false}
              placeholder="在此粘贴 data:image/png;base64,... 或纯 Base64 字符串即可实时预览..."
              className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[11.5px] break-all text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
          </SectionCard>
        </div>
      )}

      {tab === "url" && (
        <div className="space-y-4">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-0.5">
                {(
                  [
                    ["decode", "解码"],
                    ["encode", "编码"],
                  ] as const
                ).map(([d, l]) => (
                  <button
                    key={d}
                    type="button"
                    onClick={() => setUrlDir(d)}
                    className={`rounded-md px-3 py-1 text-[12px] font-medium ${
                      urlDir === d ? "bg-[var(--accent)] text-white" : "text-[var(--text-secondary)]"
                    }`}
                  >
                    {l}
                  </button>
                ))}
              </div>
              <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-0.5">
                {(
                  [
                    ["component", "encodeURIComponent"],
                    ["uri", "encodeURI"],
                  ] as const
                ).map(([m, l]) => (
                  <button
                    key={m}
                    type="button"
                    onClick={() => setUrlMode(m)}
                    className={`rounded-md px-2.5 py-1 font-mono text-[11px] ${
                      urlMode === m
                        ? "bg-[var(--bg-subtle)] font-semibold text-[var(--text-primary)]"
                        : "text-[var(--text-muted)]"
                    }`}
                  >
                    {l}
                  </button>
                ))}
              </div>
            </div>
            <Button
              size="xs"
              disabled={!urlOutput.text}
              onClick={() => {
                syncFromRawUrl(urlOutput.text);
                setUrlDir((d) => (d === "encode" ? "decode" : "encode"));
              }}
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
              交换
            </Button>
          </div>

          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SectionCard title="原始 URL / 文本" extra={<CopyButton text={urlInput} size="xs" />}>
              <textarea
                value={urlInput}
                onChange={(e) => syncFromRawUrl(e.target.value)}
                rows={5}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </SectionCard>
            <SectionCard
              title={urlDir === "encode" ? "编码结果" : "解码结果"}
              extra={<CopyButton text={urlOutput.text} size="xs" />}
            >
              <textarea
                readOnly
                value={urlOutput.text}
                rows={5}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] text-[var(--text-primary)] outline-none"
              />
              {urlOutput.error && (
                <p className="mt-1.5 text-[12px] text-rose-500">{urlOutput.error}</p>
              )}
            </SectionCard>
          </div>

          <SectionCard
            title="Query Parameters 实时编辑表"
            extra={
              <Button
                size="xs"
                onClick={() =>
                  updateQueryRows([
                    ...urlRows,
                    { id: `${Date.now()}-${Math.random()}`, key: "", value: "", enabled: true },
                  ])
                }
              >
                <Plus className="h-3.5 w-3.5" />
                添加参数
              </Button>
            }
          >
            {urlRows.length === 0 ? (
              <p className="text-[12px] text-[var(--text-muted)]">
                当前输入中暂无 Query 参数，点击“添加参数”或粘贴包含 <code>?key=value</code> 的 URL。
              </p>
            ) : (
              <div className="space-y-2">
                {urlRows.map((row) => (
                  <div key={row.id} className="flex items-center gap-2">
                    <input
                      type="checkbox"
                      checked={row.enabled}
                      onChange={(e) =>
                        updateQueryRows(
                          urlRows.map((r) =>
                            r.id === row.id ? { ...r, enabled: e.target.checked } : r,
                          ),
                        )
                      }
                    />
                    <input
                      type="text"
                      value={row.key}
                      placeholder="参数名 (key)"
                      onChange={(e) =>
                        updateQueryRows(
                          urlRows.map((r) => (r.id === row.id ? { ...r, key: e.target.value } : r)),
                        )
                      }
                      className="w-48 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <span className="text-[var(--text-muted)]">=</span>
                    <input
                      type="text"
                      value={row.value}
                      placeholder="参数值 (value)"
                      onChange={(e) =>
                        updateQueryRows(
                          urlRows.map((r) =>
                            r.id === row.id ? { ...r, value: e.target.value } : r,
                          ),
                        )
                      }
                      className="flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                    <button
                      type="button"
                      onClick={() => updateQueryRows(urlRows.filter((r) => r.id !== row.id))}
                      className="rounded-lg p-1.5 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        </div>
      )}

      {tab === "unicode" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-0.5">
              {(
                [
                  ["encode", "中文 / Emoji → \\uXXXX"],
                  ["decode", "\\uXXXX → 原文"],
                ] as const
              ).map(([d, label]) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setUniDir(d)}
                  className={`rounded-md px-3 py-1 text-[12px] font-medium ${
                    uniDir === d ? "bg-[var(--accent)] text-white" : "text-[var(--text-secondary)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <Button
              size="xs"
              disabled={!uniOutput}
              onClick={() => {
                setUniInput(uniOutput);
                setUniDir((d) => (d === "encode" ? "decode" : "encode"));
              }}
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
              交换
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SectionCard title="输入" extra={<CopyButton text={uniInput} size="xs" />}>
              <textarea
                value={uniInput}
                onChange={(e) => setUniInput(e.target.value)}
                rows={9}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </SectionCard>
            <SectionCard title="输出" extra={<CopyButton text={uniOutput} size="xs" />}>
              <textarea
                readOnly
                value={uniOutput}
                rows={9}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none"
              />
            </SectionCard>
          </div>
        </div>
      )}

      {tab === "html" && (
        <div className="space-y-4">
          <div className="flex items-center justify-between">
            <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-0.5">
              {(
                [
                  ["encode", "转义 HTML 实体"],
                  ["decode", "还原 HTML 实体"],
                ] as const
              ).map(([d, label]) => (
                <button
                  key={d}
                  type="button"
                  onClick={() => setHtmlDir(d)}
                  className={`rounded-md px-3 py-1 text-[12px] font-medium ${
                    htmlDir === d ? "bg-[var(--accent)] text-white" : "text-[var(--text-secondary)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
            <Button
              size="xs"
              disabled={!htmlOutput}
              onClick={() => {
                setHtmlInput(htmlOutput);
                setHtmlDir((d) => (d === "encode" ? "decode" : "encode"));
              }}
            >
              <ArrowLeftRight className="h-3.5 w-3.5" />
              交换
            </Button>
          </div>
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SectionCard title="输入" extra={<CopyButton text={htmlInput} size="xs" />}>
              <textarea
                value={htmlInput}
                onChange={(e) => setHtmlInput(e.target.value)}
                rows={9}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
              />
            </SectionCard>
            <SectionCard title="输出" extra={<CopyButton text={htmlOutput} size="xs" />}>
              <textarea
                readOnly
                value={htmlOutput}
                rows={9}
                spellCheck={false}
                className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] text-[var(--text-primary)] outline-none"
              />
            </SectionCard>
          </div>
        </div>
      )}

      {tab === "jwt" && (
        <div className="space-y-4">
          <SectionCard
            title="JWT 令牌（自动忽略 Bearer 前缀）"
            extra={
              <>
                <Button
                  size="xs"
                  onClick={() => {
                    void createSampleHs256Token(jwtSecret || "doraemon-secret").then((tok) => {
                      if (!jwtSecret) setJwtSecret("doraemon-secret");
                      setJwtToken(tok);
                    });
                  }}
                >
                  <Sparkles className="h-3.5 w-3.5" />
                  生成 HS256 示例
                </Button>
                <Button size="xs" variant="ghost" onClick={() => setJwtToken("")}>
                  清空
                </Button>
              </>
            }
          >
            <textarea
              value={jwtToken}
              onChange={(e) => setJwtToken(e.target.value)}
              rows={4}
              spellCheck={false}
              placeholder="eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9..."
              className="w-full resize-y rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] break-all text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
            />
            {jwtDecoded && !jwtDecoded.ok && (
              <p className="mt-2 text-[12px] text-rose-500">{jwtDecoded.error}</p>
            )}
          </SectionCard>

          {jwtDecoded && jwtDecoded.ok && (
            <>
              <div className="flex flex-wrap items-center gap-2">
                <Badge tone="blue">算法: {jwtDecoded.alg}</Badge>
                {jwtDecoded.isExpired ? (
                  <Badge tone="red" className="gap-1">
                    <XCircle className="h-3 w-3" />
                    已过期 (exp)
                  </Badge>
                ) : jwtDecoded.isNotYetValid ? (
                  <Badge tone="amber">尚未生效 (nbf)</Badge>
                ) : jwtDecoded.expiresAt !== undefined ? (
                  <Badge tone="green" className="gap-1">
                    <CheckCircle2 className="h-3 w-3" />
                    在有效期内
                  </Badge>
                ) : (
                  <Badge tone="neutral">无过期时间</Badge>
                )}
                <Badge tone="neutral">签发 iat: {formatJwtEpoch(jwtDecoded.issuedAt)}</Badge>
                <Badge tone="neutral">过期 exp: {formatJwtEpoch(jwtDecoded.expiresAt)}</Badge>
                {jwtDecoded.notBefore !== undefined && (
                  <Badge tone="neutral">生效 nbf: {formatJwtEpoch(jwtDecoded.notBefore)}</Badge>
                )}
              </div>

              <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
                <SectionCard
                  title="Header"
                  extra={
                    <CopyButton text={JSON.stringify(jwtDecoded.header, null, 2)} size="xs" />
                  }
                >
                  <pre className="overflow-auto rounded-lg bg-[var(--bg-subtle)] p-3 font-mono text-[12px] text-rose-600 dark:text-rose-300">
                    {JSON.stringify(jwtDecoded.header, null, 2)}
                  </pre>
                </SectionCard>
                <SectionCard
                  title="Payload"
                  extra={
                    <CopyButton text={JSON.stringify(jwtDecoded.payload, null, 2)} size="xs" />
                  }
                >
                  <pre className="overflow-auto rounded-lg bg-[var(--bg-subtle)] p-3 font-mono text-[12px] text-purple-600 dark:text-purple-300">
                    {JSON.stringify(jwtDecoded.payload, null, 2)}
                  </pre>
                </SectionCard>
              </div>

              <SectionCard title="HS256 签名验证（本地 Web Crypto HMAC-SHA256，不上传密钥）">
                <div className="flex flex-wrap items-center gap-3">
                  <input
                    type="text"
                    value={jwtSecret}
                    onChange={(e) => setJwtSecret(e.target.value)}
                    placeholder="输入 HMAC-SHA256 Secret..."
                    className="min-w-[240px] flex-1 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  />
                  {jwtVerifyState.checked &&
                    (jwtVerifyState.valid ? (
                      <Badge tone="green" className="gap-1 px-2.5 py-1 text-[12px]">
                        <ShieldCheck className="h-3.5 w-3.5" />
                        签名有效
                      </Badge>
                    ) : (
                      <Badge tone="red" className="gap-1 px-2.5 py-1 text-[12px]">
                        <ShieldAlert className="h-3.5 w-3.5" />
                        {jwtVerifyState.error ?? "签名不匹配"}
                      </Badge>
                    ))}
                </div>
              </SectionCard>
            </>
          )}
        </div>
      )}
    </ToolShell>
  );
}
