import React, { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import QRCode from "qrcode";
import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  ClipboardPaste,
  Copy,
  Eye,
  EyeOff,
  ImagePlus,
  KeySquare,
  Loader2,
  Minus,
  Plus,
  QrCode,
  Scissors,
  ShieldCheck,
  Sparkles,
  Trash2,
} from "lucide-react";
import {
  AlertBanner,
  Badge,
  Button,
  EmptyState,
  SectionCard,
  SegmentedControl,
  ToolShell,
} from "@/components/ui";
import {
  buildOtpAuthUri,
  formatOtpCode,
  generateHotp,
  generateTotp,
  maskSecret,
  parseOtpInput,
  type OtpAccount,
  type OtpAlgorithm,
  type OtpType,
} from "@/lib/otpUtils";
import { api, copySensitiveText, isTauri, pickFiles } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

interface BarcodeDetectorLike {
  detect(source: ImageBitmapSource): Promise<Array<{ rawValue?: string }>>;
}

interface BarcodeDetectorCtor {
  new (options?: { formats?: string[] }): BarcodeDetectorLike;
}

const SAMPLE_INPUT = [
  "otpauth://totp/GitHub:dev%40doraemon.app?secret=JBSWY3DPEHPK3PXP&issuer=GitHub&algorithm=SHA1&digits=6&period=30",
  "otpauth://hotp/AWS:ops-token?secret=GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ&issuer=AWS&algorithm=SHA1&digits=6&counter=0",
].join("\n");

const SOURCE_LABELS: Record<OtpAccount["source"], string> = {
  otpauth: "otpauth",
  migration: "Google 迁移",
  raw: "手动密钥",
};

function fileToDataUrl(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => resolve(String(reader.result ?? ""));
    reader.onerror = () => reject(new Error("读取图片失败"));
    reader.readAsDataURL(file);
  });
}

async function decodeQrInBrowser(dataUrl: string): Promise<string[]> {
  // shortcut: browser preview relies on native BarcodeDetector; Tauri desktop uses offline Rust QR decoding.
  const ctor = (window as unknown as { BarcodeDetector?: BarcodeDetectorCtor }).BarcodeDetector;
  if (!ctor) {
    throw new Error("当前浏览器不支持 BarcodeDetector，请在桌面端使用离线二维码识别");
  }
  const img = await new Promise<HTMLImageElement>((resolve, reject) => {
    const el = new Image();
    el.onload = () => resolve(el);
    el.onerror = () => reject(new Error("无法加载待识别图片"));
    el.src = dataUrl;
  });
  const detector = new ctor({ formats: ["qr_code"] });
  const detected = await detector.detect(img);
  return detected.map((d) => d.rawValue?.trim() ?? "").filter(Boolean);
}

function getTotpProgress(nowMs: number, period: number): {
  remaining: number;
  ratio: number;
  step: number;
} {
  const periodMs = period * 1000;
  const elapsedMs = ((nowMs % periodMs) + periodMs) % periodMs;
  const remainingMs = periodMs - elapsedMs;
  const epochSec = Math.floor(nowMs / 1000);
  const step = Math.floor(epochSec / period);
  const elapsedSec = ((epochSec % period) + period) % period;
  return {
    remaining: period - elapsedSec,
    ratio: Math.max(0, Math.min(1, remainingMs / periodMs)),
    step,
  };
}

function SensitiveCopyButton({
  text,
  label = "复制",
  copiedLabel = "已复制",
  toastLabel,
  onCopied,
  disabled = false,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  toastLabel: string;
  onCopied: (value: string, label: string) => Promise<boolean>;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleClick = async () => {
    if (!text || disabled) return;
    const ok = await onCopied(text, toastLabel);
    if (!ok) return;
    setCopied(true);
    if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    timerRef.current = window.setTimeout(() => setCopied(false), 1400);
  };

  return (
    <button
      type="button"
      onClick={() => void handleClick()}
      disabled={disabled || !text}
      className="inline-flex h-7 shrink-0 cursor-pointer items-center justify-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--btn-secondary-bg)] px-3 text-[11.5px] font-medium text-[var(--text-secondary)] [box-shadow:var(--btn-secondary-shadow)] transition-colors hover:border-[var(--border-strong)] hover:bg-[var(--btn-secondary-hover)] hover:text-[var(--text-primary)] active:scale-[0.98] disabled:cursor-not-allowed disabled:opacity-40 disabled:active:scale-100"
    >
      {copied ? (
        <Check className="h-3.5 w-3.5 text-emerald-500" />
      ) : (
        <Copy className="h-3.5 w-3.5 opacity-80" />
      )}
      <span>{copied ? copiedLabel : label}</span>
    </button>
  );
}

// Shared 250ms clock with visibilitychange pause across all active TOTP countdown panels
const totpClockListeners = new Set<() => void>();
let totpClockNowMs = Date.now();
let totpClockTimer: number | null = null;
let totpVisibilityBound = false;

function stopTotpClockTimer() {
  if (totpClockTimer !== null) {
    window.clearInterval(totpClockTimer);
    totpClockTimer = null;
  }
}

function tickTotpClock() {
  totpClockNowMs = Date.now();
  for (const listener of totpClockListeners) listener();
}

function startTotpClockTimerIfNeeded() {
  if (totpClockListeners.size === 0 || (typeof document !== "undefined" && document.hidden)) {
    stopTotpClockTimer();
    return;
  }
  if (totpClockTimer === null) {
    totpClockNowMs = Date.now();
    totpClockTimer = window.setInterval(tickTotpClock, 250);
  }
}

function handleTotpClockVisibility() {
  if (typeof document !== "undefined" && document.hidden) {
    stopTotpClockTimer();
  } else if (totpClockListeners.size > 0) {
    tickTotpClock();
    startTotpClockTimerIfNeeded();
  }
}

function subscribeTotpClock(listener: () => void): () => void {
  totpClockListeners.add(listener);
  if (!totpVisibilityBound && typeof document !== "undefined") {
    document.addEventListener("visibilitychange", handleTotpClockVisibility);
    totpVisibilityBound = true;
  }
  startTotpClockTimerIfNeeded();
  return () => {
    totpClockListeners.delete(listener);
    if (totpClockListeners.size === 0) {
      stopTotpClockTimer();
      if (totpVisibilityBound && typeof document !== "undefined") {
        document.removeEventListener("visibilitychange", handleTotpClockVisibility);
        totpVisibilityBound = false;
      }
    }
  };
}

function getTotpClockSnapshot(): number {
  return totpClockNowMs;
}

function useSharedTotpClock(): number {
  return useSyncExternalStore(subscribeTotpClock, getTotpClockSnapshot, getTotpClockSnapshot);
}

const TotpLivePanel = React.memo(function TotpLivePanel({
  account,
  onCopyCode,
}: {
  account: OtpAccount;
  onCopyCode: (value: string, label: string) => Promise<boolean>;
}) {
  const nowMs = useSharedTotpClock();
  const [copiedKey, setCopiedKey] = useState<"code" | "next" | null>(null);
  const copyTimerRef = useRef<number | null>(null);
  const [codeState, setCodeState] = useState<{
    code: string;
    nextCode: string;
    error?: string;
  }>({ code: "", nextCode: "" });

  useEffect(() => {
    return () => {
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
    };
  }, []);

  const totpTiming = getTotpProgress(nowMs, account.period);
  const totpStep = totpTiming.step;

  useEffect(() => {
    let cancelled = false;
    if (account.unsupportedReason || account.algorithm === "MD5") {
      setCodeState({ code: "", nextCode: "", error: account.unsupportedReason });
      return;
    }

    const algorithm = account.algorithm;
    void (async () => {
      try {
        const res = await generateTotp(
          account.secretBytes,
          totpStep * account.period * 1000,
          { algorithm, digits: account.digits, period: account.period },
        );
        if (!cancelled) {
          setCodeState({ code: res.code, nextCode: res.nextCode });
        }
      } catch (err) {
        if (!cancelled) {
          setCodeState({
            code: "",
            nextCode: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    account.algorithm,
    account.digits,
    account.period,
    account.secretBytes,
    account.unsupportedReason,
    totpStep,
  ]);

  const handleQuickCopy = (value: string, key: "code" | "next", label: string) => {
    if (!value) return;
    void onCopyCode(value, label).then((ok) => {
      if (!ok) return;
      setCopiedKey(key);
      if (copyTimerRef.current !== null) window.clearTimeout(copyTimerRef.current);
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        setCopiedKey((prev) => (prev === key ? null : prev));
      }, 1200);
    });
  };

  if (codeState.error) {
    return (
      <AlertBanner tone="warning" className="mt-3">
        {codeState.error}
      </AlertBanner>
    );
  }

  const expiringSoon = totpTiming.remaining <= 5;

  return (
    <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <button
          type="button"
          onClick={() => handleQuickCopy(codeState.code, "code", "验证码")}
          title="点击复制纯数字验证码"
          className="group inline-flex cursor-pointer items-center gap-2.5 rounded-full text-left transition active:scale-[0.99]"
        >
          <span
            className={`font-mono text-[30px] leading-none font-bold tracking-[0.06em] tabular-nums ${
              expiringSoon
                ? "text-rose-600 dark:text-rose-400"
                : "text-[var(--text-primary)]"
            }`}
          >
            {codeState.code ? formatOtpCode(codeState.code) : "••••••"}
          </span>
          <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition group-hover:text-[var(--text-primary)]">
            {copiedKey === "code" ? (
              <>
                <Check className="h-3 w-3 text-emerald-500" />
                已复制
              </>
            ) : (
              <>
                <Copy className="h-3 w-3 opacity-80" />
                复制
              </>
            )}
          </span>
        </button>

        <div className="flex items-center gap-3">
          {codeState.nextCode && (
            <button
              type="button"
              onClick={() => handleQuickCopy(codeState.nextCode, "next", "下一周期验证码")}
              title="点击复制下一周期验证码"
              className="cursor-pointer rounded-full border border-transparent px-3 py-1 text-right transition hover:border-[var(--border-color)] hover:bg-[var(--bg-surface)]"
            >
              <div className="text-[10px] text-[var(--text-muted)]">
                {copiedKey === "next" ? "已复制下一码" : "下一周期"}
              </div>
              <div className="font-mono text-[12px] font-medium text-[var(--text-secondary)] tabular-nums">
                {formatOtpCode(codeState.nextCode)}
              </div>
            </button>
          )}
          <div className="min-w-[44px] text-right">
            <div className="text-[10px] text-[var(--text-muted)]">剩余</div>
            <div
              className={`font-mono text-[15px] font-semibold tabular-nums ${
                expiringSoon
                  ? "text-rose-600 dark:text-rose-400"
                  : "text-[var(--accent)]"
              }`}
            >
              {totpTiming.remaining}s
            </div>
          </div>
        </div>
      </div>

      <div className="mt-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[var(--border-color)]">
        <div
          className={`h-full rounded-full transition-[width] duration-200 ease-linear ${
            expiringSoon ? "bg-rose-500" : "bg-[var(--accent)]"
          }`}
          style={{ width: `${(totpTiming.ratio * 100).toFixed(1)}%` }}
        />
      </div>
    </div>
  );
});

const OtpAccountCard = React.memo(function OtpAccountCard({
  account,
  defaultExpanded,
  onCopyCode,
}: {
  account: OtpAccount;
  defaultExpanded: boolean;
  onCopyCode: (value: string, label: string) => Promise<boolean>;
}) {
  const [expanded, setExpanded] = useState(defaultExpanded);
  const [showSecret, setShowSecret] = useState(false);
  const [showQr, setShowQr] = useState(false);
  const [qrDataUrl, setQrDataUrl] = useState("");
  const [copiedHotp, setCopiedHotp] = useState(false);
  const hotpCopyTimerRef = useRef<number | null>(null);
  const [hotpCounter, setHotpCounter] = useState<bigint>(account.counter);
  const [hotpState, setHotpState] = useState<{ code: string; error?: string }>({ code: "" });

  useEffect(() => {
    return () => {
      if (hotpCopyTimerRef.current !== null) window.clearTimeout(hotpCopyTimerRef.current);
    };
  }, []);

  // Reset per-account HOTP counter when the underlying account changes.
  useEffect(() => {
    setHotpCounter(account.counter);
  }, [account.counter, account.secretBase32, account.type]);

  useEffect(() => {
    if (account.type !== "hotp") return;
    let cancelled = false;
    if (account.unsupportedReason || account.algorithm === "MD5") {
      setHotpState({ code: "", error: account.unsupportedReason });
      return;
    }

    const algorithm = account.algorithm;
    void (async () => {
      try {
        const code = await generateHotp(account.secretBytes, hotpCounter, {
          algorithm,
          digits: account.digits,
        });
        if (!cancelled) {
          setHotpState({ code });
        }
      } catch (err) {
        if (!cancelled) {
          setHotpState({
            code: "",
            error: err instanceof Error ? err.message : String(err),
          });
        }
      }
    })();

    return () => {
      cancelled = true;
    };
  }, [
    account.algorithm,
    account.digits,
    account.secretBytes,
    account.type,
    account.unsupportedReason,
    hotpCounter,
  ]);

  const canonicalUri = useMemo(
    () =>
      buildOtpAuthUri({
        ...account,
        counter: account.type === "hotp" ? hotpCounter : account.counter,
      }),
    [account, hotpCounter],
  );

  useEffect(() => {
    if (!showQr) {
      setQrDataUrl("");
      return;
    }
    let cancelled = false;
    void QRCode.toDataURL(canonicalUri, {
      width: 200,
      margin: 2,
      errorCorrectionLevel: "M",
      color: { dark: "#111827", light: "#ffffff" },
    })
      .then((url) => {
        if (!cancelled) setQrDataUrl(url);
      })
      .catch(() => {
        if (!cancelled) setQrDataUrl("");
      });
    return () => {
      cancelled = true;
    };
  }, [showQr, canonicalUri]);

  const handleQuickCopyHotp = (value: string) => {
    if (!value) return;
    void onCopyCode(value, "验证码").then((ok) => {
      if (!ok) return;
      setCopiedHotp(true);
      if (hotpCopyTimerRef.current !== null) window.clearTimeout(hotpCopyTimerRef.current);
      hotpCopyTimerRef.current = window.setTimeout(() => {
        hotpCopyTimerRef.current = null;
        setCopiedHotp(false);
      }, 1200);
    });
  };

  const handleInterceptCopy = (e: React.ClipboardEvent<HTMLElement>, fallbackText: string, label: string) => {
    if (!isTauri()) return;
    e.preventDefault();
    const selected = window.getSelection()?.toString() ?? "";
    const payload = selected || fallbackText;
    if (payload) {
      void onCopyCode(payload, label);
    }
  };

  const hasUnsupportedError = Boolean(account.unsupportedReason || account.algorithm === "MD5");
  const titleText = account.issuer || account.account;
  const subtitleText = account.issuer && account.account !== account.issuer ? account.account : "";

  return (
    <div className="overflow-hidden rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] [box-shadow:var(--card-shadow)] transition hover:border-[var(--border-strong)]">
      <div className="p-4">
        {/* Card header */}
        <div className="flex flex-wrap items-start justify-between gap-2">
          <div className="min-w-0">
            <div className="flex items-center gap-2">
              <h3 className="truncate text-[14px] font-semibold tracking-[-0.012em] text-[var(--text-primary)]">
                {titleText}
              </h3>
              <Badge tone={account.type === "totp" ? "blue" : "amber"}>
                {account.type.toUpperCase()}
              </Badge>
              <Badge tone="neutral">{SOURCE_LABELS[account.source]}</Badge>
            </div>
            {subtitleText && (
              <p className="mt-0.5 truncate text-[12px] text-[var(--text-secondary)]">
                {subtitleText}
              </p>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Badge tone={account.algorithm === "MD5" ? "amber" : "neutral"}>
              {account.algorithm}
            </Badge>
            <Badge tone="neutral">{account.digits} 位</Badge>
            {account.type === "totp" && <Badge tone="neutral">{account.period}s</Badge>}
          </div>
        </div>

        {/* Live OTP code area */}
        {account.type === "totp" ? (
          hasUnsupportedError ? (
            <AlertBanner tone="warning" className="mt-3">
              {account.unsupportedReason}
            </AlertBanner>
          ) : (
            <TotpLivePanel account={account} onCopyCode={onCopyCode} />
          )
        ) : hotpState.error ? (
          <AlertBanner tone="warning" className="mt-3">
            {hotpState.error}
          </AlertBanner>
        ) : (
          <div className="mt-3 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <button
                type="button"
                onClick={() => handleQuickCopyHotp(hotpState.code)}
                title="点击复制纯数字验证码"
                className="group inline-flex cursor-pointer items-center gap-2.5 rounded-full text-left transition active:scale-[0.99]"
              >
                <span className="font-mono text-[30px] leading-none font-bold tracking-[0.06em] tabular-nums text-[var(--text-primary)]">
                  {hotpState.code ? formatOtpCode(hotpState.code) : "••••••"}
                </span>
                <span className="inline-flex items-center gap-1 rounded-full border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1 text-[11px] font-medium text-[var(--text-secondary)] transition group-hover:text-[var(--text-primary)]">
                  {copiedHotp ? (
                    <>
                      <Check className="h-3 w-3 text-emerald-500" />
                      已复制
                    </>
                  ) : (
                    <>
                      <Copy className="h-3 w-3 opacity-80" />
                      复制
                    </>
                  )}
                </span>
              </button>

              <div className="flex items-center gap-1.5">
                <span className="mr-1 font-mono text-[12px] text-[var(--text-secondary)] tabular-nums">
                  计数: {hotpCounter.toString()}
                </span>
                <Button
                  size="xs"
                  variant="secondary"
                  disabled={hotpCounter === 0n}
                  onClick={() => setHotpCounter((c) => (c > 0n ? c - 1n : 0n))}
                  title="计数器减 1"
                >
                  <Minus className="h-3 w-3" />
                </Button>
                <Button
                  size="xs"
                  variant="primary"
                  onClick={() => setHotpCounter((c) => c + 1n)}
                  title="计数器加 1 生成下一口令"
                >
                  <Plus className="h-3 w-3" />
                  +1
                </Button>
              </div>
            </div>
          </div>
        )}

        {/* Warnings */}
        {account.warnings.length > 0 && !hasUnsupportedError && !hotpState.error && (
          <div className="mt-2.5 space-y-1">
            {account.warnings.map((msg) => (
              <div
                key={msg}
                className="flex items-center gap-1.5 text-[11px] text-amber-700 dark:text-amber-300"
              >
                <AlertTriangle className="h-3 w-3 shrink-0" />
                <span>{msg}</span>
              </div>
            ))}
          </div>
        )}

        {/* Action footer */}
        <div className="mt-3 flex flex-wrap items-center justify-between gap-2">
          <div className="flex flex-wrap items-center gap-1.5">
            <SensitiveCopyButton
              text={account.secretBase32}
              label="复制密钥"
              toastLabel="密钥"
              onCopied={onCopyCode}
            />
            <SensitiveCopyButton
              text={canonicalUri}
              label="复制 otpauth URI"
              toastLabel="otpauth URI"
              onCopied={onCopyCode}
            />
            <Button
              size="xs"
              variant={showQr ? "primary" : "secondary"}
              onClick={() => {
                const next = !showQr;
                setShowQr(next);
                if (next) setExpanded(true);
              }}
            >
              <QrCode className="h-3 w-3" />
              {showQr ? "隐藏二维码" : "导出二维码"}
            </Button>
          </div>
          <Button
            size="xs"
            variant="ghost"
            onClick={() => setExpanded((prev) => !prev)}
          >
            {expanded ? (
              <>
                <ChevronUp className="h-3.5 w-3.5" />
                收起详情
              </>
            ) : (
              <>
                <ChevronDown className="h-3.5 w-3.5" />
                参数详情
              </>
            )}
          </Button>
        </div>
      </div>

      {/* Collapsible detail panel */}
      {expanded && (
        <div className="border-t border-[var(--border-subtle)] bg-[var(--bg-subtle)]/55 p-4">
          <div className={showQr ? "grid gap-4 md:grid-cols-[minmax(0,1fr)_184px]" : "space-y-3"}>
            <div className="space-y-3 min-w-0">
              <div className="grid grid-cols-2 gap-2.5 sm:grid-cols-3">
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <div className="text-[10.5px] text-[var(--text-muted)]">发行方 (Issuer)</div>
                  <div className="mt-0.5 truncate text-[12px] font-medium text-[var(--text-primary)]">
                    {account.issuer || "—"}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <div className="text-[10.5px] text-[var(--text-muted)]">账户名</div>
                  <div className="mt-0.5 truncate text-[12px] font-medium text-[var(--text-primary)]">
                    {account.account}
                  </div>
                </div>
                <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                  <div className="text-[10.5px] text-[var(--text-muted)]">密钥长度</div>
                  <div className="mt-0.5 font-mono text-[12px] font-medium text-[var(--text-primary)]">
                    {account.secretBytes.length * 8} bit ({account.secretBytes.length} B)
                  </div>
                </div>
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                <div className="flex items-center justify-between gap-2">
                  <span className="text-[10.5px] text-[var(--text-muted)]">Base32 密钥</span>
                  <button
                    type="button"
                    onClick={() => setShowSecret((prev) => !prev)}
                    className="inline-flex cursor-pointer items-center gap-1 text-[11px] text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
                  >
                    {showSecret ? (
                      <>
                        <EyeOff className="h-3 w-3" />
                        隐藏
                      </>
                    ) : (
                      <>
                        <Eye className="h-3 w-3" />
                        显示
                      </>
                    )}
                  </button>
                </div>
                <div
                  onCopy={(e) =>
                    handleInterceptCopy(
                      e,
                      showSecret ? account.secretBase32 : maskSecret(account.secretBase32),
                      "密钥",
                    )
                  }
                  className="mt-1 font-mono text-[12px] break-all text-[var(--text-primary)] select-all"
                >
                  {showSecret ? account.secretBase32 : maskSecret(account.secretBase32)}
                </div>
              </div>

              <div className="rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                <div className="text-[10.5px] text-[var(--text-muted)]">标准 otpauth:// URI</div>
                <div
                  onCopy={(e) =>
                    handleInterceptCopy(
                      e,
                      showSecret
                        ? canonicalUri
                        : canonicalUri.replace(
                            /secret=[^&]+/i,
                            `secret=${encodeURIComponent(maskSecret(account.secretBase32))}`,
                          ),
                      "otpauth URI",
                    )
                  }
                  className="mt-1 font-mono text-[11.5px] break-all text-[var(--text-secondary)] select-all"
                >
                  {showSecret
                    ? canonicalUri
                    : canonicalUri.replace(
                        /secret=[^&]+/i,
                        `secret=${encodeURIComponent(maskSecret(account.secretBase32))}`,
                      )}
                </div>
              </div>
            </div>

            {showQr && (
              <div className="flex flex-col items-center justify-center rounded-xl border border-[var(--border-color)] bg-white p-3">
                {qrDataUrl ? (
                  <img
                    src={qrDataUrl}
                    alt={`${titleText} 2FA 二维码`}
                    className="h-40 w-40 object-contain"
                  />
                ) : (
                  <div className="flex h-40 w-40 items-center justify-center text-[11px] text-neutral-400">
                    生成中...
                  </div>
                )}
                <span className="mt-1.5 text-[10.5px] text-neutral-500">可供其他验证器扫码导入</span>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
});

export default function TwoFaTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const fileInputRef = useRef<HTMLInputElement>(null);

  const [rawInput, setRawInput] = useState("");
  const rawInputRef = useRef(rawInput);
  rawInputRef.current = rawInput;
  const [rawType, setRawType] = useState<OtpType>("totp");
  const [rawAlgorithm, setRawAlgorithm] = useState<OtpAlgorithm>("SHA1");
  const [rawDigits, setRawDigits] = useState<number>(6);
  const [rawPeriod, setRawPeriod] = useState<number>(30);
  const [rawCounter, setRawCounter] = useState<string>("0");

  const [decodingQr, setDecodingQr] = useState(false);
  const [dragOver, setDragOver] = useState(false);

  const parsed = useMemo(() => {
    const parsedCounter = /^\d+$/.test(rawCounter.trim()) ? BigInt(rawCounter.trim()) : 0n;
    return parseOtpInput(rawInput, {
      type: rawType,
      algorithm: rawAlgorithm,
      digits: rawDigits,
      period: rawPeriod,
      counter: parsedCounter,
    });
  }, [rawInput, rawType, rawAlgorithm, rawDigits, rawPeriod, rawCounter]);

  const hasRawAccount = useMemo(
    () => parsed.accounts.some((item) => item.source === "raw"),
    [parsed.accounts],
  );

  const appendDecodedLines = useCallback(
    (values: string[]) => {
      const cleaned = values.map((v) => v.trim()).filter(Boolean);
      if (cleaned.length === 0) {
        toast("未在图片中检测到二维码", "info");
        return;
      }
      const prev = rawInputRef.current;
      const existingLines = new Set(
        prev
          .split(/\r?\n/)
          .map((l) => l.trim())
          .filter(Boolean),
      );
      const fresh = cleaned.filter((line) => !existingLines.has(line));
      if (fresh.length === 0) {
        toast("该二维码内容已在输入列表中", "info");
        return;
      }
      const next = prev.trim() ? `${prev.trimEnd()}\n${fresh.join("\n")}` : fresh.join("\n");
      rawInputRef.current = next;
      setRawInput(next);
      toast(`已识别并导入 ${fresh.length} 条二维码内容`, "success");
    },
    [toast],
  );

  const decodeImageDataUrl = useCallback(
    async (dataUrl: string) => {
      setDecodingQr(true);
      try {
        const items = native
          ? await api.decodeQrImage({ imageDataUrl: dataUrl })
          : await decodeQrInBrowser(dataUrl);
        appendDecodedLines(items);
      } catch (err) {
        toast(`识别二维码失败: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setDecodingQr(false);
      }
    },
    [appendDecodedLines, native, toast],
  );

  const decodeNativePath = useCallback(
    async (imagePath: string) => {
      setDecodingQr(true);
      try {
        const items = await api.decodeQrImage({ imagePath });
        appendDecodedLines(items);
      } catch (err) {
        toast(`识别二维码失败: ${err instanceof Error ? err.message : String(err)}`, "error");
      } finally {
        setDecodingQr(false);
      }
    },
    [appendDecodedLines, toast],
  );

  // Consume incoming handoff targeting "two-fa".
  useEffect(() => {
    if (!handoff || handoff.target !== "two-fa") return;
    const item = consumeHandoff("two-fa");
    if (!item) return;
    if (item.text) {
      appendDecodedLines([item.text]);
    } else if (item.imageDataUrl) {
      void decodeImageDataUrl(item.imageDataUrl);
    }
  }, [handoff, consumeHandoff, appendDecodedLines, decodeImageDataUrl]);

  // Support pasting QR screenshots with Cmd+V / Ctrl+V anywhere in this tool.
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const items = e.clipboardData?.items;
      if (!items) return;
      for (const item of Array.from(items)) {
        if (item.type.startsWith("image/")) {
          const file = item.getAsFile();
          if (file) {
            e.preventDefault();
            void fileToDataUrl(file).then((url) => decodeImageDataUrl(url));
          }
          return;
        }
      }
    };
    window.addEventListener("paste", onPaste);
    return () => window.removeEventListener("paste", onPaste);
  }, [decodeImageDataUrl]);

  const handlePickImage = async () => {
    if (native) {
      const picked = await pickFiles({
        multiple: false,
        title: "选择 2FA 二维码图片",
        filters: [{ name: "图片文件", extensions: ["png", "jpg", "jpeg", "webp", "bmp", "gif"] }],
      });
      if (picked?.[0]) await decodeNativePath(picked[0]);
      return;
    }
    fileInputRef.current?.click();
  };

  const handlePasteText = async () => {
    try {
      const text = await navigator.clipboard.readText();
      if (!text.trim()) {
        toast("剪贴板中没有文本内容", "info");
        return;
      }
      setRawInput(text);
    } catch {
      toast("无法读取剪贴板，请直接在输入框按 Cmd+V 粘贴", "info");
    }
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

  const handleCopyCode = useCallback(
    async (value: string, label: string): Promise<boolean> => {
      try {
        const concealed = await copySensitiveText(value);
        if (native && concealed) {
          toast(`已安全复制${label}（不写入剪贴板历史）`, "success");
        } else if (native) {
          toast(`已复制${label}`, "info");
        } else {
          toast(`已复制${label}`, "success");
        }
        return true;
      } catch (err) {
        toast(`复制失败: ${String(err)}`, "error");
        return false;
      }
    },
    [native, toast],
  );

  const allCanonicalUris = useMemo(
    () => parsed.accounts.map((acc) => buildOtpAuthUri(acc)).join("\n"),
    [parsed.accounts],
  );

  return (
    <ToolShell
      title="2FA / OTP 解析"
      description="解析 otpauth://、Google Authenticator 批量迁移码与 Base32 密钥，实时离线生成 TOTP / HOTP 动态口令"
      fullHeight
      actions={
        <Badge tone="green" className="gap-1.5 px-2.5 py-1 text-[11.5px]">
          <ShieldCheck className="h-3.5 w-3.5" />
          <span>纯离线内存解析，不明文落盘</span>
        </Badge>
      }
    >
      <div className="grid h-full min-h-0 grid-cols-1 gap-4 md:grid-cols-[360px_minmax(0,1fr)]">
        <input
          ref={fileInputRef}
          type="file"
          accept="image/*"
          className="hidden"
          onChange={(e) => {
            const file = e.target.files?.[0];
            if (file) void fileToDataUrl(file).then((url) => decodeImageDataUrl(url));
            e.target.value = "";
          }}
        />

        {/* Left: Full-height Input / QR Import / Raw Options */}
        <SectionCard
          title="输入密钥、URI 或导入二维码"
          className="flex h-full min-h-0 flex-col"
          bodyClassName="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto"
        >
          <div className="flex shrink-0 flex-wrap items-center gap-1.5">
            <Button size="xs" variant="secondary" onClick={() => void handlePasteText()}>
              <ClipboardPaste className="h-3.5 w-3.5" />
              粘贴
            </Button>
            <Button
              size="xs"
              variant="secondary"
              onClick={() => void handlePickImage()}
              disabled={decodingQr}
            >
              {decodingQr ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <ImagePlus className="h-3.5 w-3.5" />
              )}
              识别二维码
            </Button>
            {native && (
              <Button
                size="xs"
                variant="secondary"
                onClick={() => void handleCaptureQr()}
                title="截图扫码识别后可在二维码工具中一键转入 2FA 解析"
              >
                <Scissors className="h-3.5 w-3.5" />
                截图扫码
              </Button>
            )}
            <Button size="xs" variant="ghost" onClick={() => setRawInput(SAMPLE_INPUT)}>
              <Sparkles className="h-3.5 w-3.5" />
              示例
            </Button>
            {rawInput && (
              <Button size="xs" variant="ghost" onClick={() => setRawInput("")}>
                <Trash2 className="h-3.5 w-3.5" />
                清空
              </Button>
            )}
          </div>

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
                void fileToDataUrl(file).then((url) => decodeImageDataUrl(url));
              }
            }}
            className={`flex min-h-[160px] flex-1 flex-col rounded-xl transition ${dragOver ? "ring-2 ring-[var(--accent)]" : ""}`}
          >
            <textarea
              value={rawInput}
              onChange={(e) => setRawInput(e.target.value)}
              onCopy={(e) => {
                if (!native) return;
                const el = e.currentTarget;
                const start = el.selectionStart ?? 0;
                const end = el.selectionEnd ?? 0;
                if (end <= start) return;
                e.preventDefault();
                void handleCopyCode(el.value.slice(start, end), "密钥内容");
              }}
              spellCheck={false}
              placeholder={
                "支持单条或多行批量粘贴：\n• otpauth://totp/GitHub:alice?secret=JBSWY3DPEHPK3PXP&issuer=GitHub\n• otpauth-migration://offline?data=...（Google Authenticator 导出二维码）\n• 纯 Base32 密钥（如 JBSW Y3DP EHPK 3PXP）\n也可直接拖拽二维码图片到此处，或按 Cmd+V 粘贴二维码截图"
              }
              className="min-h-[160px] w-full flex-1 resize-none rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 py-2.5 font-mono text-[12px] leading-relaxed text-[var(--text-primary)] placeholder:font-sans placeholder:text-[var(--text-muted)] outline-none transition focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
            />
          </div>

          {/* Inline options only when raw Base32 secret is present */}
          {hasRawAccount && (
            <div className="shrink-0 space-y-2.5 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 text-[12px]">
              <div className="flex items-center justify-between gap-2">
                <span className="font-medium text-[var(--text-secondary)]">纯密钥默认参数</span>
                <SegmentedControl<OtpType>
                  size="xs"
                  value={rawType}
                  onChange={setRawType}
                  ariaLabel="OTP 类型"
                  options={[
                    { value: "totp", label: "TOTP" },
                    { value: "hotp", label: "HOTP" },
                  ]}
                />
              </div>
              <div className="grid grid-cols-2 gap-2">
                <label className="flex flex-col gap-1 text-[11px] text-[var(--text-muted)]">
                  算法
                  <select
                    value={rawAlgorithm}
                    onChange={(e) => setRawAlgorithm(e.target.value as OtpAlgorithm)}
                    className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-2.5 pr-8 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  >
                    <option value="SHA1">SHA1</option>
                    <option value="SHA256">SHA256</option>
                    <option value="SHA512">SHA512</option>
                  </select>
                </label>
                <label className="flex flex-col gap-1 text-[11px] text-[var(--text-muted)]">
                  位数
                  <select
                    value={rawDigits}
                    onChange={(e) => setRawDigits(Number(e.target.value))}
                    className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] pl-2.5 pr-8 text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                  >
                    <option value={6}>6 位</option>
                    <option value={7}>7 位</option>
                    <option value={8}>8 位</option>
                  </select>
                </label>
                {rawType === "totp" ? (
                  <label className="col-span-2 flex flex-col gap-1 text-[11px] text-[var(--text-muted)]">
                    周期 (秒)
                    <input
                      type="number"
                      min={1}
                      max={300}
                      value={rawPeriod}
                      onChange={(e) => {
                        const val = Number(e.target.value);
                        if (Number.isFinite(val)) {
                          setRawPeriod(Math.max(1, Math.min(300, Math.round(val))));
                        }
                      }}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </label>
                ) : (
                  <label className="col-span-2 flex flex-col gap-1 text-[11px] text-[var(--text-muted)]">
                    初始计数
                    <input
                      type="text"
                      inputMode="numeric"
                      value={rawCounter}
                      onChange={(e) => setRawCounter(e.target.value.replace(/[^\d]/g, ""))}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </label>
                )}
              </div>
            </div>
          )}

          {/* Parse errors */}
          {parsed.errors.length > 0 && (
            <div className="shrink-0 space-y-1.5">
              {parsed.errors.map((err) => (
                <AlertBanner key={`${err.line}-${err.message}`} tone="error">
                  <span className="break-all">
                    第 {err.line} 行：{err.message}
                  </span>
                </AlertBanner>
              ))}
            </div>
          )}
        </SectionCard>

        {/* Right: Full-height scrollable OTP account cards */}
        <SectionCard
          title="实时动态口令"
          className="flex h-full min-h-0 flex-col"
          bodyClassName="flex min-h-0 flex-1 flex-col overflow-y-auto"
          extra={
            <div className="flex items-center gap-2">
              {parsed.accounts.length > 0 && (
                <Badge tone="green">{parsed.accounts.length} 个账户</Badge>
              )}
              {parsed.accounts.length > 1 && (
                <SensitiveCopyButton
                  text={allCanonicalUris}
                  label="复制全部 URI"
                  toastLabel="全部 otpauth:// URI"
                  onCopied={handleCopyCode}
                />
              )}
            </div>
          }
        >
          {parsed.accounts.length === 0 ? (
            <EmptyState
              className="my-auto flex-1 justify-center border-0 bg-transparent"
              icon={<KeySquare className="h-6 w-6" />}
              title="等待输入 2FA 密钥或二维码"
              description="支持标准 otpauth:// 链接、Google Authenticator 批量迁移导出码（otpauth-migration://）及纯 Base32 密钥；支持多图连续导入"
              action={
                <div className="flex flex-wrap items-center justify-center gap-2">
                  <Button variant="primary" onClick={() => void handlePickImage()}>
                    <ImagePlus className="h-4 w-4" />
                    选择二维码图片
                  </Button>
                  <Button variant="secondary" onClick={() => setRawInput(SAMPLE_INPUT)}>
                    <Sparkles className="h-4 w-4" />
                    载入示例
                  </Button>
                </div>
              }
            />
          ) : (
            <div className="grid grid-cols-1 gap-3 xl:grid-cols-2">
              {parsed.accounts.map((account) => (
                <OtpAccountCard
                  key={`${account.id}-${account.secretBase32}`}
                  account={account}
                  defaultExpanded={parsed.accounts.length === 1}
                  onCopyCode={handleCopyCode}
                />
              ))}
            </div>
          )}
        </SectionCard>
      </div>
    </ToolShell>
  );
}
