import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import QRCode from "qrcode";
import {
  ArrowLeftRight,
  Braces,
  Copy,
  Download,
  ExternalLink,
  ImagePlus,
  KeySquare,
  Languages,
  Loader2,
  QrCode,
  ScanLine,
  Scissors,
  Trash2,
  Wifi,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  CopyButton,
  EmptyState,
  PermissionNotice,
  SectionCard,
  SegmentedControl,
  ToolShell,
} from "@/components/ui";
import {
  api,
  copyImageDataUrl,
  isTauri,
  openExternalUrl,
  pickFiles,
  pickSavePath,
} from "@/lib/tauri";
import { isOtpUri } from "@/lib/otpUtils";
import { useAppStore } from "@/store/useAppStore";

type TabMode = "generate" | "decode";
type ContentMode = "text" | "wifi";
type EcLevel = "L" | "M" | "Q" | "H";
type WifiEncryption = "WPA" | "WEP" | "nopass";

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

const UTF8_ENCODER = new TextEncoder();

const EC_LEVELS: { value: EcLevel; label: string; hint: string }[] = [
  { value: "L", label: "L", hint: "7%" },
  { value: "M", label: "M", hint: "15%" },
  { value: "Q", label: "Q", hint: "25%" },
  { value: "H", label: "H", hint: "30%" },
];

const COLOR_PRESETS: { name: string; fg: string; bg: string }[] = [
  { name: "经典黑", fg: "#111827", bg: "#ffffff" },
  { name: "深海蓝", fg: "#0055cc", bg: "#f8fafc" },
  { name: "翡翠绿", fg: "#047857", bg: "#ffffff" },
  { name: "暗夜紫", fg: "#5b21b6", bg: "#faf5ff" },
  { name: "反色暗", fg: "#f4f4f5", bg: "#18181b" },
];

function escapeWifiField(val: string): string {
  return val.replace(/([\\;,:"])/g, "\\$1");
}

function buildWifiPayload(ssid: string, password: string, enc: WifiEncryption, hidden: boolean): string {
  if (!ssid.trim()) return "";
  const escapedSsid = escapeWifiField(ssid);
  const escapedPass = enc === "nopass" ? "" : escapeWifiField(password);
  const hiddenPart = hidden ? "H:true;" : "";
  return `WIFI:T:${enc};S:${escapedSsid};P:${escapedPass};${hiddenPart};`;
}

function isHttpUrl(val: string): boolean {
  return /^https?:\/\/\S+$/i.test(val.trim());
}

function isJsonText(val: string): boolean {
  const trimmed = val.trim();
  if (!(trimmed.startsWith("{") || trimmed.startsWith("["))) return false;
  try {
    JSON.parse(trimmed);
    return true;
  } catch {
    return false;
  }
}

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

async function decodeInBrowser(dataUrl: string): Promise<{ results: string[]; error?: string }> {
  // shortcut: browser preview uses native BarcodeDetector when available; desktop Tauri backend provides offline decoding.
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (!ctor) {
    return {
      results: [],
      error: "当前浏览器不支持 BarcodeDetector API，请在桌面端使用离线二维码识别。",
    };
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("无法加载待识别图片"));
    el.src = dataUrl;
  });
  const detector = new ctor({ formats: ["qr_code"] });
  const detected = await detector.detect(img);
  const values = detected
    .map((d) => d.rawValue?.trim() ?? "")
    .filter((v) => v.length > 0);
  return { results: values };
}

export default function QrCodeTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const sendHandoff = useAppStore((s) => s.sendHandoff);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [tab, setTab] = useState<TabMode>("generate");

  // Generator state
  const [contentMode, setContentMode] = useState<ContentMode>("text");
  const [text, setText] = useState("https://github.com");
  const [wifiSsid, setWifiSsid] = useState("");
  const [wifiPass, setWifiPass] = useState("");
  const [wifiEnc, setWifiEnc] = useState<WifiEncryption>("WPA");
  const [wifiHidden, setWifiHidden] = useState(false);

  const [fgColor, setFgColor] = useState("#111827");
  const [bgColor, setBgColor] = useState("#ffffff");
  const [ecLevel, setEcLevel] = useState<EcLevel>("M");
  const [size, setSize] = useState(384);
  const [margin, setMargin] = useState(2);

  const [svgMarkup, setSvgMarkup] = useState("");
  const [genError, setGenError] = useState<string | null>(null);

  // Decoder state
  const decodeSeqRef = useRef(0);
  const [decodePreview, setDecodePreview] = useState<string | null>(null);
  const [decodedItems, setDecodedItems] = useState<string[]>([]);
  const [decoding, setDecoding] = useState(false);
  const [decodeError, setDecodeError] = useState<string | null>(null);
  const [dragOver, setDragOver] = useState(false);

  const payload = useMemo(
    () =>
      contentMode === "wifi"
        ? buildWifiPayload(wifiSsid, wifiPass, wifiEnc, wifiHidden)
        : text,
    [contentMode, text, wifiSsid, wifiPass, wifiEnc, wifiHidden],
  );

  const textByteLength = useMemo(() => UTF8_ENCODER.encode(text).length, [text]);

  const svgPreviewDataUrl = useMemo(
    () => (svgMarkup ? `data:image/svg+xml;charset=utf-8,${encodeURIComponent(svgMarkup)}` : ""),
    [svgMarkup],
  );

  // Debounced live QR preview generation (SVG only; PNG is rasterized on demand when copying/saving)
  useEffect(() => {
    let cancelled = false;
    if (!payload.trim()) {
      setSvgMarkup("");
      setGenError(null);
      return;
    }
    const timer = window.setTimeout(() => {
      void (async () => {
        try {
          const clientSvg = await QRCode.toString(payload, {
            type: "svg",
            width: size,
            margin,
            errorCorrectionLevel: ecLevel,
            color: { dark: fgColor, light: bgColor },
          });
          if (cancelled) return;
          setSvgMarkup(clientSvg);
          setGenError(null);
        } catch (err) {
          if (cancelled) return;
          setSvgMarkup("");
          setGenError(err instanceof Error ? err.message : String(err));
        }
      })();
    }, 100);
    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [payload, size, margin, ecLevel, fgColor, bgColor]);

  const runDecodeDataUrl = useCallback(
    async (dataUrl: string) => {
      const seq = ++decodeSeqRef.current;
      setDecodePreview(dataUrl);
      setDecodedItems([]);
      setDecodeError(null);
      setDecoding(true);
      try {
        if (native) {
          const items = await api.decodeQrImage({ imageDataUrl: dataUrl });
          if (seq !== decodeSeqRef.current) return;
          setDecodedItems(items);
          if (items.length === 0) setDecodeError("未在图片中检测到二维码");
        } else {
          const res = await decodeInBrowser(dataUrl);
          if (seq !== decodeSeqRef.current) return;
          setDecodedItems(res.results);
          if (res.error) setDecodeError(res.error);
          else if (res.results.length === 0) setDecodeError("未在图片中检测到二维码");
        }
      } catch (err) {
        if (seq !== decodeSeqRef.current) return;
        setDecodeError(`识别失败: ${String(err)}`);
      } finally {
        if (seq === decodeSeqRef.current) setDecoding(false);
      }
    },
    [native],
  );

  const runDecodeNativePath = useCallback(async (imagePath: string) => {
    const seq = ++decodeSeqRef.current;
    setDecodePreview(convertFileSrc(imagePath));
    setDecodedItems([]);
    setDecodeError(null);
    setDecoding(true);
    try {
      const items = await api.decodeQrImage({ imagePath });
      if (seq !== decodeSeqRef.current) return;
      setDecodedItems(items);
      if (items.length === 0) setDecodeError("未在图片中检测到二维码");
    } catch (err) {
      if (seq !== decodeSeqRef.current) return;
      setDecodeError(`识别失败: ${String(err)}`);
    } finally {
      if (seq === decodeSeqRef.current) setDecoding(false);
    }
  }, []);

  // Consume tool handoff targeting "qrcode"
  useEffect(() => {
    if (!handoff || handoff.target !== "qrcode") return;
    const item = consumeHandoff("qrcode");
    if (!item) return;
    if (item.imageDataUrl) {
      setTab("decode");
      void runDecodeDataUrl(item.imageDataUrl);
    } else if (item.text) {
      setTab("generate");
      setContentMode("text");
      setText(item.text);
    }
  }, [handoff, consumeHandoff, runDecodeDataUrl]);

  // Paste image shortcut (Cmd+V / Ctrl+V) on decode tab
  useEffect(() => {
    if (tab !== "decode") return;
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (!file) continue;
          e.preventDefault();
          void fileToDataUrl(file).then((url) => runDecodeDataUrl(url));
          return;
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [tab, runDecodeDataUrl]);

  const renderTargetPngDataUrl = useCallback(async () => {
    return QRCode.toDataURL(payload, {
      width: size,
      margin,
      errorCorrectionLevel: ecLevel,
      color: { dark: fgColor, light: bgColor },
    });
  }, [bgColor, ecLevel, fgColor, margin, payload, size]);

  const handleCopyPng = async () => {
    if (!payload.trim() || !svgMarkup) return;
    try {
      const pngDataUrl = await renderTargetPngDataUrl();
      await copyImageDataUrl(pngDataUrl);
      toast("已复制二维码 PNG 到剪贴板", "success");
    } catch (err) {
      toast(`复制图片失败: ${String(err)}`, "error");
    }
  };

  const handleSavePng = async () => {
    if (!payload.trim() || !svgMarkup) return;
    try {
      const pngDataUrl = await renderTargetPngDataUrl();
      if (native) {
        const path = await pickSavePath({
          title: "保存二维码 PNG",
          defaultPath: "qrcode.png",
          filters: [{ name: "PNG 图片", extensions: ["png"] }],
        });
        if (!path) return;
        await api.saveDataUrlImage(pngDataUrl, path);
        toast("已保存 PNG 二维码", "success");
      } else {
        const res = await fetch(pngDataUrl);
        downloadBlob(await res.blob(), "qrcode.png");
      }
    } catch (err) {
      toast(`保存 PNG 失败: ${String(err)}`, "error");
    }
  };

  const handleDownloadSvg = async () => {
    if (!payload.trim() || !svgMarkup) return;
    try {
      if (native) {
        const path = await pickSavePath({
          title: "保存二维码 SVG",
          defaultPath: "qrcode.svg",
          filters: [{ name: "SVG 矢量图", extensions: ["svg"] }],
        });
        if (!path) return;
        await api.saveTextFile(path, svgMarkup);
        toast("已导出 SVG 二维码", "success");
      } else {
        downloadBlob(new Blob([svgMarkup], { type: "image/svg+xml;charset=utf-8" }), "qrcode.svg");
        toast("已导出 SVG 二维码", "success");
      }
    } catch (err) {
      toast(`导出 SVG 失败: ${String(err)}`, "error");
    }
  };

  const handlePickDecodeImage = async () => {
    if (native) {
      const picked = await pickFiles({
        multiple: false,
        title: "选择二维码图片",
        filters: [{ name: "图片文件", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }],
      });
      if (picked?.[0]) await runDecodeNativePath(picked[0]);
      return;
    }
    fileInputRef.current?.click();
  };

  const handleCaptureQr = async () => {
    if (!native) {
      toast("截图扫码需要在桌面端使用", "info");
      return;
    }
    try {
      await api.openCaptureWindow("qr");
    } catch (err) {
      toast(`启动截图扫码失败: ${String(err)}`, "error");
    }
  };

  return (
    <ToolShell
      title="二维码工具"
      description="自定义样式生成 SVG / PNG 二维码，支持拖图、粘贴或截图识别扫码"
      fullHeight
      actions={
        <SegmentedControl<TabMode>
          ariaLabel="二维码工具模式"
          size="sm"
          value={tab}
          onChange={setTab}
          options={[
            { value: "generate", label: "生成二维码", icon: <QrCode className="h-3.5 w-3.5" /> },
            { value: "decode", label: "识别二维码", icon: <ScanLine className="h-3.5 w-3.5" /> },
          ]}
        />
      }
    >
      {tab === "generate" ? (
        <div className="grid h-full min-h-0 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-[minmax(0,1fr)_340px] md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
          {/* Left: Input & Style */}
          <div className="flex h-full min-h-0 flex-col gap-4 overflow-y-auto">
            <SectionCard
              title="二维码内容"
              className="shrink-0"
              extra={
                <SegmentedControl<ContentMode>
                  ariaLabel="二维码内容类型"
                  size="xs"
                  value={contentMode}
                  onChange={setContentMode}
                  options={[
                    { value: "text", label: "文本 / URL" },
                    { value: "wifi", label: "Wi-Fi 快捷", icon: <Wifi className="h-3 w-3" /> },
                  ]}
                />
              }
            >
              {contentMode === "text" ? (
                <div>
                  <textarea
                    rows={5}
                    value={text}
                    onChange={(e) => setText(e.target.value)}
                    placeholder="输入网址、文本、JSON 或任意内容..."
                    className="w-full resize-y rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  />
                  <div className="mt-2 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span>{textByteLength} 字节 · {text.length} 字符</span>
                    {text && (
                      <Button size="xs" variant="ghost" onClick={() => setText("")}>
                        清空
                      </Button>
                    )}
                  </div>
                </div>
              ) : (
                <div className="space-y-3">
                  <div className="grid gap-3 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        网络名称 (SSID)
                      </label>
                      <input
                        type="text"
                        value={wifiSsid}
                        onChange={(e) => setWifiSsid(e.target.value)}
                        placeholder="MyOffice-5G"
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        加密方式
                      </label>
                      <select
                        value={wifiEnc}
                        onChange={(e) => setWifiEnc(e.target.value as WifiEncryption)}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-3 pr-8 text-[12px] text-[var(--text-primary)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                      >
                        <option value="WPA">WPA / WPA2 / WPA3</option>
                        <option value="WEP">WEP</option>
                        <option value="nopass">无密码（开放网络）</option>
                      </select>
                    </div>
                  </div>
                  {wifiEnc !== "nopass" && (
                    <div>
                      <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                        Wi-Fi 密码
                      </label>
                      <input
                        type="text"
                        value={wifiPass}
                        onChange={(e) => setWifiPass(e.target.value)}
                        placeholder="输入密码..."
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[12px] text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                      />
                    </div>
                  )}
                  <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={wifiHidden}
                      onChange={(e) => setWifiHidden(e.target.checked)}
                      className="rounded accent-[var(--accent)]"
                    />
                    隐藏网络 (SSID 不广播)
                  </label>
                  {payload && (
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 font-mono text-[11px] break-all text-[var(--text-muted)]">
                      {payload}
                    </div>
                  )}
                </div>
              )}
            </SectionCard>

            <SectionCard title="外观与容错" className="flex-1 shrink-0">
              <div className="space-y-4">
                {/* Color pickers */}
                <div className="flex flex-wrap items-end gap-3">
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      前景色
                    </label>
                    <div className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2">
                      <input
                        type="color"
                        value={fgColor}
                        onChange={(e) => setFgColor(e.target.value)}
                        className="h-5 w-5 cursor-pointer rounded border-0 bg-transparent p-0"
                      />
                      <input
                        type="text"
                        value={fgColor}
                        onChange={(e) => setFgColor(e.target.value)}
                        className="w-20 bg-transparent font-mono text-[12px] text-[var(--text-primary)] outline-none"
                      />
                    </div>
                  </div>
                  <Button
                    size="sm"
                    variant="ghost"
                    title="互换前景色与背景色"
                    onClick={() => {
                      setFgColor(bgColor);
                      setBgColor(fgColor);
                    }}
                  >
                    <ArrowLeftRight className="h-3.5 w-3.5" />
                  </Button>
                  <div>
                    <label className="mb-1 block text-[12px] font-medium text-[var(--text-secondary)]">
                      背景色
                    </label>
                    <div className="flex h-8 items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2">
                      <input
                        type="color"
                        value={bgColor}
                        onChange={(e) => setBgColor(e.target.value)}
                        className="h-5 w-5 cursor-pointer rounded border-0 bg-transparent p-0"
                      />
                      <input
                        type="text"
                        value={bgColor}
                        onChange={(e) => setBgColor(e.target.value)}
                        className="w-20 bg-transparent font-mono text-[12px] text-[var(--text-primary)] outline-none"
                      />
                    </div>
                  </div>
                </div>

                {/* Quick color presets */}
                <div className="flex flex-wrap gap-1.5">
                  {COLOR_PRESETS.map((preset) => {
                    const isActive =
                      fgColor.toLowerCase() === preset.fg.toLowerCase() &&
                      bgColor.toLowerCase() === preset.bg.toLowerCase();
                    return (
                      <button
                        key={preset.name}
                        type="button"
                        onClick={() => {
                          setFgColor(preset.fg);
                          setBgColor(preset.bg);
                        }}
                        className={`inline-flex cursor-pointer items-center gap-1.5 rounded-full border px-3 py-1 text-[11.5px] font-medium transition-colors ${
                          isActive
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--accent-text)]"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <span
                          className="h-3 w-3 rounded-full border border-black/15 dark:border-white/15"
                          style={{ backgroundColor: preset.fg }}
                        />
                        {preset.name}
                      </button>
                    );
                  })}
                </div>

                {/* Error correction */}
                <div>
                  <label className="mb-1.5 block text-[12px] font-medium text-[var(--text-secondary)]">
                    容错级别 (ECC)
                  </label>
                  <SegmentedControl<EcLevel>
                    ariaLabel="容错级别"
                    size="sm"
                    fullWidth
                    value={ecLevel}
                    onChange={setEcLevel}
                    options={EC_LEVELS.map((lv) => ({
                      value: lv.value,
                      label: (
                        <>
                          {lv.label} <span className="opacity-70">({lv.hint})</span>
                        </>
                      ),
                    }))}
                  />
                </div>

                {/* Size & margin */}
                <div className="grid gap-4 sm:grid-cols-2">
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[12px]">
                      <span className="text-[var(--text-secondary)]">导出尺寸</span>
                      <span className="font-mono text-[var(--text-primary)]">{size} px</span>
                    </div>
                    <input
                      type="range"
                      min={160}
                      max={1024}
                      step={16}
                      value={size}
                      onChange={(e) => setSize(Number(e.target.value))}
                      className="w-full accent-[var(--accent)]"
                    />
                  </div>
                  <div>
                    <div className="mb-1 flex items-center justify-between text-[12px]">
                      <span className="text-[var(--text-secondary)]">留白边距</span>
                      <span className="font-mono text-[var(--text-primary)]">{margin}</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={8}
                      step={1}
                      value={margin}
                      onChange={(e) => setMargin(Number(e.target.value))}
                      className="w-full accent-[var(--accent)]"
                    />
                  </div>
                </div>
              </div>
            </SectionCard>
          </div>

          {/* Right: Live Preview */}
          <SectionCard
            title="实时预览"
            extra={payload.trim() ? <Badge tone="blue">{size}×{size} · {ecLevel}</Badge> : undefined}
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex flex-1 min-h-0 flex-col justify-between gap-4 overflow-y-auto"
          >
            <div className="bg-checkerboard flex min-h-[240px] flex-1 items-center justify-center rounded-xl border border-[var(--border-color)] p-6">
              {genError ? (
                <p className="text-center text-[12px] text-rose-500">{genError}</p>
              ) : svgPreviewDataUrl ? (
                <img
                  src={svgPreviewDataUrl}
                  alt="QR Code Preview"
                  decoding="async"
                  className="h-56 w-56 rounded-lg shadow-sm"
                  style={{ imageRendering: "pixelated" }}
                />
              ) : (
                <p className="text-[12px] text-[var(--text-muted)]">
                  {contentMode === "wifi" ? "请输入 Wi-Fi 名称 (SSID)" : "输入内容以实时生成二维码"}
                </p>
              )}
            </div>

            <div className="grid shrink-0 grid-cols-2 gap-2">
              <Button size="sm" variant="primary" onClick={() => void handleCopyPng()} disabled={!svgMarkup}>
                <Copy className="h-3.5 w-3.5" />
                复制 PNG
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void handleSavePng()} disabled={!svgMarkup}>
                <Download className="h-3.5 w-3.5" />
                保存 PNG
              </Button>
              <Button size="sm" variant="secondary" onClick={() => void handleDownloadSvg()} disabled={!svgMarkup}>
                <Download className="h-3.5 w-3.5" />
                下载 SVG
              </Button>
              <CopyButton text={svgMarkup} label="复制 SVG" size="sm" className="justify-center" />
            </div>
          </SectionCard>
        </div>
      ) : (
        <div className="flex h-full min-h-0 flex-col">
          <PermissionNotice
            kind="screen_recording"
            className="mb-3 shrink-0"
            message="未授予 macOS「屏幕录制」权限，「截图扫码」可能无法捕获屏幕（本地/粘贴图片不受影响）。"
          />
          <input
            ref={fileInputRef}
            type="file"
            accept="image/*"
            className="hidden"
            onChange={(e) => {
              const file = e.target.files?.[0];
              if (file) void fileToDataUrl(file).then((url) => runDecodeDataUrl(url));
              e.target.value = "";
            }}
          />

          <div className="grid min-h-0 flex-1 grid-cols-1 gap-4 overflow-y-auto md:grid-cols-2 md:grid-rows-[minmax(0,1fr)] md:overflow-hidden">
            {/* Left: Dropzone / Image Preview */}
            <SectionCard
              title="导入二维码图片"
              className="flex h-full min-h-0 flex-col"
              bodyClassName="flex flex-1 min-h-0 flex-col"
              extra={
                <div className="flex items-center gap-1.5">
                  <Button
                    size="xs"
                    variant="primary"
                    onClick={() => void handleCaptureQr()}
                    disabled={!native}
                    title={native ? "框选屏幕区域直接识别二维码" : "需在桌面端使用"}
                  >
                    <Scissors className="h-3.5 w-3.5" />
                    截图扫码
                  </Button>
                  <Button size="xs" variant="secondary" onClick={() => void handlePickDecodeImage()}>
                    <ImagePlus className="h-3.5 w-3.5" />
                    选择图片
                  </Button>
                  {decodePreview && (
                    <Button
                      size="xs"
                      variant="ghost"
                      onClick={() => {
                        decodeSeqRef.current += 1;
                        setDecoding(false);
                        setDecodePreview(null);
                        setDecodedItems([]);
                        setDecodeError(null);
                      }}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      清除
                    </Button>
                  )}
                </div>
              }
            >
              <div
                onDragOver={(e) => {
                  e.preventDefault();
                  setDragOver(true);
                }}
                onDragLeave={() => setDragOver(false)}
                onDrop={(e) => {
                  e.preventDefault();
                  setDragOver(false);
                  const file = e.dataTransfer.files?.[0];
                  if (file && file.type.startsWith("image/")) {
                    void fileToDataUrl(file).then((url) => runDecodeDataUrl(url));
                  }
                }}
                className={`flex min-h-0 flex-1 flex-col rounded-xl transition-all ${
                  dragOver && decodePreview ? "ring-2 ring-[var(--accent)]/60" : ""
                }`}
              >
                {!decodePreview ? (
                  <div
                    className={`flex flex-1 flex-col items-center justify-center rounded-xl border border-dashed px-6 py-10 text-center transition-colors ${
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
                      <ScanLine className="h-5 w-5" />
                    </div>
                    <p className="m-0 text-[13.5px] font-semibold text-[var(--text-primary)]">
                      拖拽图片到此处，或按 Cmd+V 粘贴截图
                    </p>
                    <p className="mt-1.5 max-w-md text-[12px] leading-relaxed text-[var(--text-muted)]">
                      支持同时识别单张图片中的多个二维码；桌面端支持全屏框选截图扫码
                    </p>
                    <div className="mt-4 flex items-center gap-2">
                      <Button size="sm" variant="primary" onClick={() => void handlePickDecodeImage()}>
                        <ImagePlus className="h-3.5 w-3.5" />
                        选择图片
                      </Button>
                      {native && (
                        <Button size="sm" variant="secondary" onClick={() => void handleCaptureQr()}>
                          <Scissors className="h-3.5 w-3.5" />
                          截图扫码
                        </Button>
                      )}
                    </div>
                  </div>
                ) : (
                  <div className="bg-checkerboard flex min-h-0 flex-1 items-center justify-center overflow-hidden rounded-xl border border-[var(--border-color)] p-4">
                    <img
                      src={decodePreview}
                      alt="待识别二维码"
                      className="max-h-full max-w-full rounded-lg object-contain"
                    />
                  </div>
                )}
              </div>
            </SectionCard>

            {/* Right: Decoded Results */}
            <SectionCard
              title="识别结果"
              className="flex h-full min-h-0 flex-col"
              bodyClassName="flex flex-1 min-h-0 flex-col overflow-y-auto"
              extra={
                decodedItems.length > 0 ? (
                  <Badge tone="green">共 {decodedItems.length} 条</Badge>
                ) : undefined
              }
            >
              {!decodePreview ? (
                <EmptyState
                  className="flex-1"
                  icon={<QrCode className="h-5 w-5" />}
                  title="等待识别二维码"
                  description="在左侧拖入图片、按 Cmd+V 粘贴截图，或使用「截图扫码」提取内容"
                />
              ) : decoding ? (
                <div className="flex flex-1 items-center justify-center gap-2 text-[13px] text-[var(--text-secondary)]">
                  <Loader2 className="h-4 w-4 animate-spin text-[var(--accent)]" />
                  正在识别二维码...
                </div>
              ) : decodeError ? (
                <AlertBanner tone="warning">{decodeError}</AlertBanner>
              ) : (
                <div className="space-y-3">
                  {decodedItems.map((val, idx) => {
                    const urlLike = isHttpUrl(val);
                    const jsonLike = isJsonText(val);
                    const otpLike = isOtpUri(val);
                    return (
                      <div
                        key={`${idx}-${val.slice(0, 24)}`}
                        className="rounded-xl border border-emerald-500/30 bg-emerald-500/8 p-3.5"
                      >
                        <div className="mb-2 flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-1.5">
                            <Badge tone="green">
                              {decodedItems.length > 1 ? `结果 #${idx + 1}` : "识别成功"}
                            </Badge>
                            {urlLike && <Badge tone="blue">URL</Badge>}
                            {jsonLike && <Badge tone="blue">JSON</Badge>}
                            {otpLike && <Badge tone="blue">2FA / OTP</Badge>}
                            {val.startsWith("WIFI:") && <Badge tone="neutral">Wi-Fi</Badge>}
                          </div>
                          <div className="flex flex-wrap items-center gap-1.5">
                            <CopyButton text={val} size="xs" />
                            {otpLike && (
                              <Button
                                size="xs"
                                variant="primary"
                                onClick={() => sendHandoff({ target: "two-fa", text: val })}
                              >
                                <KeySquare className="h-3 w-3" />
                                2FA 解析
                              </Button>
                            )}
                            {urlLike && (
                              <Button
                                size="xs"
                                variant="secondary"
                                onClick={() => void openExternalUrl(val.trim())}
                              >
                                <ExternalLink className="h-3 w-3" />
                                打开链接
                              </Button>
                            )}
                            <Button
                              size="xs"
                              variant={jsonLike ? "primary" : "ghost"}
                              onClick={() => sendHandoff({ target: "json-tool", text: val })}
                            >
                              <Braces className="h-3 w-3" />
                              JSON 工具
                            </Button>
                            <Button
                              size="xs"
                              variant="ghost"
                              onClick={() => sendHandoff({ target: "translator", text: val })}
                            >
                              <Languages className="h-3 w-3" />
                              翻译
                            </Button>
                          </div>
                        </div>
                        <pre className="max-h-60 overflow-auto rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] p-2.5 font-mono text-[12px] whitespace-pre-wrap break-all text-[var(--text-primary)]">
                          {val}
                        </pre>
                      </div>
                    );
                  })}
                </div>
              )}
            </SectionCard>
          </div>
        </div>
      )}
    </ToolShell>
  );
}
