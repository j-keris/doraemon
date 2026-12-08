import React, { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Check, Copy, RefreshCw, ShieldCheck } from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, SegmentedControl, ToolShell } from "@/components/ui";
import {
  DEFAULT_NANOID_ALPHABET,
  calcPasswordEntropyBits,
  generateNanoId,
  generateRandomBase64Key,
  generateRandomHexKey,
  generateSecurePassword,
  generateUlid,
  generateUuidV4,
  generateUuidV7,
  getPasswordPool,
} from "@/lib/devUtils";
import { copySensitiveText, copyText, isTauri } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

type MainTab = "id" | "password";
type IdKind = "uuidv4" | "uuidv7" | "ulid" | "nanoid";

const NANO_ALPHABETS = [
  { label: "默认 (64)", value: DEFAULT_NANOID_ALPHABET },
  { label: "字母数字", value: "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz" },
  { label: "无混淆字符", value: "23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz" },
  { label: "纯数字", value: "0123456789" },
  { label: "十六进制", value: "0123456789abcdef" },
];

function strengthMeta(bits: number): { label: string; color: string; pct: number; tone: "red" | "amber" | "blue" | "green" } {
  const pct = Math.min(100, Math.round((bits / 128) * 100));
  if (bits < 40) return { label: "极弱", color: "bg-rose-500", pct: Math.max(8, pct), tone: "red" };
  if (bits < 60) return { label: "较弱", color: "bg-amber-500", pct, tone: "amber" };
  if (bits < 80) return { label: "一般", color: "bg-yellow-500", pct, tone: "amber" };
  if (bits < 110) return { label: "强", color: "bg-[var(--accent)]", pct, tone: "blue" };
  return { label: "极强", color: "bg-emerald-500", pct: 100, tone: "green" };
}

function SensitiveCopyButton({
  text,
  label = "复制",
  copiedLabel = "已复制",
  disabled = false,
}: {
  text: string;
  label?: string;
  copiedLabel?: string;
  disabled?: boolean;
}) {
  const [copied, setCopied] = useState(false);
  const timerRef = useRef<number | null>(null);
  const toast = useAppStore((s) => s.toast);
  const native = isTauri();

  useEffect(() => {
    return () => {
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
    };
  }, []);

  const handleCopy = async () => {
    if (!text || disabled) return;
    try {
      const concealed = await copySensitiveText(text);
      setCopied(true);
      if (native) {
        toast(
          concealed ? "已安全复制（不写入剪贴板历史）" : "已复制",
          concealed ? "success" : "info",
        );
      }
      if (timerRef.current !== null) window.clearTimeout(timerRef.current);
      timerRef.current = window.setTimeout(() => setCopied(false), 1400);
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  return (
    <button
      type="button"
      onClick={() => void handleCopy()}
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

export default function IdPasswordTool() {
  const native = isTauri();
  const toast = useAppStore((s) => s.toast);
  const [tab, setTab] = useState<MainTab>("id");

  // ID Generator state
  const [idKind, setIdKind] = useState<IdKind>("uuidv7");
  const [idCount, setIdCount] = useState(10);
  const [uppercase, setUppercase] = useState(false);
  const [stripHyphens, setStripHyphens] = useState(false);
  const [nanoSize, setNanoSize] = useState(21);
  const [nanoAlphabet, setNanoAlphabet] = useState(DEFAULT_NANOID_ALPHABET);
  const [idSeed, setIdSeed] = useState(0);

  // Password / API key state
  const [pwdLength, setPwdLength] = useState(20);
  const [pwdCount, setPwdCount] = useState(6);
  const [useUpper, setUseUpper] = useState(true);
  const [useLower, setUseLower] = useState(true);
  const [useDigits, setUseDigits] = useState(true);
  const [useSymbols, setUseSymbols] = useState(true);
  const [excludeAmbiguous, setExcludeAmbiguous] = useState(true);
  const [customSymbols, setCustomSymbols] = useState("!@#$%^&*()-_=+[]{}");
  const [pwdSeed, setPwdSeed] = useState(0);
  const [secretPresetOutput, setSecretPresetOutput] = useState<{ label: string; values: string[] } | null>(null);

  const quickCopy = useCallback(
    async (value: string) => {
      try {
        await copyText(value);
        toast("已复制到剪贴板", "success");
      } catch (e) {
        toast(`复制失败: ${String(e)}`, "error");
      }
    },
    [toast],
  );

  const handleInterceptSecretCopy = useCallback(
    (e: React.ClipboardEvent<HTMLElement>, fallbackText: string) => {
      if (!native) return;
      e.preventDefault();
      const selected = window.getSelection()?.toString() ?? "";
      const payload = selected || fallbackText;
      if (!payload) return;
      void copySensitiveText(payload)
        .then((concealed: boolean) =>
          toast(
            concealed ? "已安全复制（不写入剪贴板历史）" : "已复制",
            concealed ? "success" : "info",
          ),
        )
        .catch((err: unknown) => toast(`复制失败: ${String(err)}`, "error"));
    },
    [native, toast],
  );

  const generatedIds = useMemo<{ items: string[]; error?: string }>(() => {
    void idSeed;
    const count = Math.max(1, Math.min(100, idCount));
    try {
      const items = Array.from({ length: count }, () => {
        let raw = "";
        if (idKind === "uuidv4") raw = generateUuidV4();
        else if (idKind === "uuidv7") raw = generateUuidV7();
        else if (idKind === "ulid") raw = generateUlid();
        else raw = generateNanoId(nanoSize, nanoAlphabet);

        if (idKind === "uuidv4" || idKind === "uuidv7") {
          if (stripHyphens) raw = raw.replace(/-/g, "");
          if (uppercase) raw = raw.toUpperCase();
        } else if (idKind === "ulid" && !uppercase) {
          // ULID is traditionally uppercase Crockford Base32; allow user toggle cleanly
          raw = raw.toUpperCase();
        }
        return raw;
      });
      return { items };
    } catch (e) {
      return { items: [], error: e instanceof Error ? e.message : String(e) };
    }
  }, [idKind, idCount, uppercase, stripHyphens, nanoSize, nanoAlphabet, idSeed]);

  const pwdPool = useMemo(
    () =>
      getPasswordPool({
        length: 16,
        uppercase: useUpper,
        lowercase: useLower,
        numbers: useDigits,
        symbols: useSymbols,
        excludeAmbiguous,
        customSymbols,
      }),
    [useUpper, useLower, useDigits, useSymbols, excludeAmbiguous, customSymbols],
  );

  const entropyBits = useMemo(
    () => calcPasswordEntropyBits(pwdLength, pwdPool.pool.length),
    [pwdLength, pwdPool.pool.length],
  );
  const strength = strengthMeta(entropyBits);

  const generatedPasswords = useMemo(() => {
    void pwdSeed;
    if (pwdPool.pool.length === 0) return [];
    const count = Math.max(1, Math.min(50, pwdCount));
    return Array.from({ length: count }, () =>
      generateSecurePassword({
        length: pwdLength,
        uppercase: useUpper,
        lowercase: useLower,
        numbers: useDigits,
        symbols: useSymbols,
        excludeAmbiguous,
        customSymbols,
      }),
    );
  }, [
    pwdSeed,
    pwdPool.pool.length,
    pwdCount,
    pwdLength,
    useUpper,
    useLower,
    useDigits,
    useSymbols,
    excludeAmbiguous,
    customSymbols,
  ]);

  const activePasswordList = secretPresetOutput ? secretPresetOutput.values : generatedPasswords;
  const allIdsText = useMemo(() => generatedIds.items.join("\n"), [generatedIds.items]);
  const allPasswordsText = useMemo(() => activePasswordList.join("\n"), [activePasswordList]);

  return (
    <ToolShell
      title="UUID / 密码生成"
      description="基于 Web Crypto 安全随机数批量生成 UUID v4/v7、ULID、NanoID 与高熵密码 / API 密钥"
      fullHeight
      actions={
        <Button
          size="sm"
          variant="primary"
          onClick={() => {
            if (tab === "id") setIdSeed((s) => s + 1);
            else {
              setSecretPresetOutput(null);
              setPwdSeed((s) => s + 1);
            }
          }}
        >
          <RefreshCw className="h-3.5 w-3.5" />
          重新生成
        </Button>
      }
    >
      <div className="grid h-full min-h-0 grid-cols-1 gap-4 md:grid-cols-[340px_minmax(0,1fr)]">
        {/* Left: Mode switch + full-height scrollable config */}
        <div className="flex h-full min-h-0 flex-col gap-3">
          <div className="shrink-0">
            <SegmentedControl<MainTab>
              size="sm"
              fullWidth
              value={tab}
              onChange={setTab}
              ariaLabel="生成模式"
              options={[
                { value: "id", label: "ID 生成" },
                { value: "password", label: "密码 / API 密钥" },
              ]}
            />
          </div>

          {tab === "id" ? (
            <SectionCard
              title="生成配置"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="min-h-0 flex-1 overflow-y-auto"
            >
              <div className="space-y-4">
                <div>
                  <label className="mb-1.5 block text-[11.5px] font-medium text-[var(--text-secondary)]">
                    ID 类型
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["uuidv4", "UUID v4", "随机 122-bit"],
                        ["uuidv7", "UUID v7", "RFC 9562 时序"],
                        ["ulid", "ULID", "26 位可排序"],
                        ["nanoid", "NanoID", "短小自定义"],
                      ] as const
                    ).map(([kind, title, sub]) => (
                      <button
                        key={kind}
                        type="button"
                        onClick={() => setIdKind(kind)}
                        className={`cursor-pointer rounded-lg border px-3 py-2 text-left transition ${
                          idKind === kind
                            ? "border-[var(--accent-border)] bg-[var(--accent-soft)] text-[var(--text-primary)]"
                            : "border-[var(--border-subtle)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-color)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        <div className="text-[12.5px] font-semibold">{title}</div>
                        <div className="text-[10.5px] text-[var(--text-muted)]">{sub}</div>
                      </button>
                    ))}
                  </div>
                </div>

                <div>
                  <div className="mb-1 flex justify-between text-[11.5px]">
                    <span className="text-[var(--text-secondary)]">批量数量</span>
                    <span className="font-mono font-semibold text-[var(--text-primary)]">
                      {idCount}
                    </span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={100}
                    value={idCount}
                    onChange={(e) => setIdCount(Number(e.target.value))}
                    className="w-full"
                  />
                  <div className="mt-1.5 flex gap-1">
                    {[1, 5, 10, 25, 50, 100].map((n) => (
                      <button
                        key={n}
                        type="button"
                        onClick={() => setIdCount(n)}
                        className={`flex-1 cursor-pointer rounded-full border py-1 font-mono text-[11px] font-medium transition ${
                          idCount === n
                            ? "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                            : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--border-strong)] hover:text-[var(--text-primary)]"
                        }`}
                      >
                        {n}
                      </button>
                    ))}
                  </div>
                </div>

                {(idKind === "uuidv4" || idKind === "uuidv7") && (
                  <div className="space-y-2 border-t border-[var(--border-subtle)] pt-3">
                    <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={uppercase}
                        onChange={(e) => setUppercase(e.target.checked)}
                      />
                      全部大写 (UPPERCASE)
                    </label>
                    <label className="flex cursor-pointer items-center gap-2 text-[12px] text-[var(--text-secondary)]">
                      <input
                        type="checkbox"
                        checked={stripHyphens}
                        onChange={(e) => setStripHyphens(e.target.checked)}
                      />
                      去除连字符 (32 位紧凑格式)
                    </label>
                  </div>
                )}

                {idKind === "nanoid" && (
                  <div className="space-y-3 border-t border-[var(--border-subtle)] pt-3">
                    <div>
                      <div className="mb-1 flex justify-between text-[11.5px]">
                        <span className="text-[var(--text-secondary)]">长度</span>
                        <span className="font-mono font-semibold">{nanoSize}</span>
                      </div>
                      <input
                        type="range"
                        min={4}
                        max={64}
                        value={nanoSize}
                        onChange={(e) => setNanoSize(Number(e.target.value))}
                        className="w-full"
                      />
                    </div>
                    <div>
                      <label className="mb-1 block text-[11.5px] text-[var(--text-secondary)]">
                        自定义字符集
                      </label>
                      <input
                        type="text"
                        value={nanoAlphabet}
                        onChange={(e) => setNanoAlphabet(e.target.value)}
                        spellCheck={false}
                        className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                      />
                      <div className="mt-1.5 flex flex-wrap gap-1">
                        {NANO_ALPHABETS.map((p) => (
                          <button
                            key={p.label}
                            type="button"
                            onClick={() => setNanoAlphabet(p.value)}
                            className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[10.5px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                          >
                            {p.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  </div>
                )}
              </div>
            </SectionCard>
          ) : (
            <SectionCard
              title="密码 / 密钥选项"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="min-h-0 flex-1 overflow-y-auto"
            >
              <div className="space-y-4">
                <div>
                  <div className="mb-1 flex items-center justify-between text-[11.5px]">
                    <span className="text-[var(--text-secondary)]">密码长度 (6–128)</span>
                    <input
                      type="number"
                      min={6}
                      max={128}
                      value={pwdLength}
                      onChange={(e) => {
                        setSecretPresetOutput(null);
                        setPwdLength(Math.max(6, Math.min(128, Number(e.target.value) || 6)));
                      }}
                      className="h-8 w-16 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 text-right font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    />
                  </div>
                  <input
                    type="range"
                    min={6}
                    max={128}
                    value={pwdLength}
                    onChange={(e) => {
                      setSecretPresetOutput(null);
                      setPwdLength(Number(e.target.value));
                    }}
                    className="w-full"
                  />
                </div>

                <div className="space-y-2">
                  <label className="flex cursor-pointer items-center justify-between text-[12px] text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={useUpper}
                        onChange={(e) => {
                          setSecretPresetOutput(null);
                          setUseUpper(e.target.checked);
                        }}
                      />
                      大写字母 (A–Z)
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-center justify-between text-[12px] text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={useLower}
                        onChange={(e) => {
                          setSecretPresetOutput(null);
                          setUseLower(e.target.checked);
                        }}
                      />
                      小写字母 (a–z)
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-center justify-between text-[12px] text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={useDigits}
                        onChange={(e) => {
                          setSecretPresetOutput(null);
                          setUseDigits(e.target.checked);
                        }}
                      />
                      数字 (0–9)
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-center justify-between text-[12px] text-[var(--text-secondary)]">
                    <span className="inline-flex items-center gap-2">
                      <input
                        type="checkbox"
                        checked={useSymbols}
                        onChange={(e) => {
                          setSecretPresetOutput(null);
                          setUseSymbols(e.target.checked);
                        }}
                      />
                      特殊符号
                    </span>
                  </label>
                  {useSymbols && (
                    <input
                      type="text"
                      value={customSymbols}
                      onChange={(e) => {
                        setSecretPresetOutput(null);
                        setCustomSymbols(e.target.value);
                      }}
                      spellCheck={false}
                      className="h-8 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    />
                  )}
                  <label className="flex cursor-pointer items-center gap-2 border-t border-[var(--border-subtle)] pt-2 text-[12px] text-[var(--text-secondary)]">
                    <input
                      type="checkbox"
                      checked={excludeAmbiguous}
                      onChange={(e) => {
                        setSecretPresetOutput(null);
                        setExcludeAmbiguous(e.target.checked);
                      }}
                    />
                    排除易混淆字符 (<code className="font-mono">0O1lI</code>)
                  </label>
                </div>

                <div>
                  <div className="mb-1 flex justify-between text-[11.5px]">
                    <span className="text-[var(--text-secondary)]">生成数量</span>
                    <span className="font-mono font-semibold">{pwdCount}</span>
                  </div>
                  <input
                    type="range"
                    min={1}
                    max={30}
                    value={pwdCount}
                    onChange={(e) => setPwdCount(Number(e.target.value))}
                    className="w-full"
                  />
                </div>

                {/* API Key quick presets */}
                <div className="border-t border-[var(--border-subtle)] pt-3">
                  <p className="mb-1.5 text-[11px] font-medium text-[var(--text-secondary)]">
                    快速生成 API 密钥
                  </p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {[
                      { label: "Hex 128-bit", gen: () => generateRandomHexKey(16) },
                      { label: "Hex 256-bit", gen: () => generateRandomHexKey(32) },
                      { label: "Base64URL 256", gen: () => generateRandomBase64Key(32, true) },
                      { label: "Base64 512-bit", gen: () => generateRandomBase64Key(64, false) },
                    ].map((p) => (
                      <Button
                        key={p.label}
                        size="xs"
                        onClick={() =>
                          setSecretPresetOutput({
                            label: p.label,
                            values: Array.from({ length: Math.min(10, pwdCount) }, () => p.gen()),
                          })
                        }
                      >
                        {p.label}
                      </Button>
                    ))}
                  </div>
                </div>
              </div>
            </SectionCard>
          )}
        </div>

        {/* Right: Full-height scrollable results */}
        {tab === "id" ? (
          <SectionCard
            title={`生成结果 (${generatedIds.items.length})`}
            className="flex h-full min-h-0 flex-col"
            bodyClassName="min-h-0 flex-1 overflow-y-auto"
            extra={
              <>
                <Button size="xs" variant="ghost" onClick={() => setIdSeed((s) => s + 1)}>
                  <RefreshCw className="h-3.5 w-3.5" />
                  刷新
                </Button>
                <CopyButton
                  text={allIdsText}
                  label="复制全部"
                  size="xs"
                  disabled={generatedIds.items.length === 0}
                />
              </>
            }
          >
            {generatedIds.error ? (
              <p className="text-[12px] text-rose-500">{generatedIds.error}</p>
            ) : (
              <div className="space-y-1.5">
                {generatedIds.items.map((id, idx) => (
                  <div
                    key={`${idx}-${id}`}
                    onClick={() => void quickCopy(id)}
                    title="点击复制"
                    className="group flex cursor-pointer items-center justify-between gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2 transition hover:border-[var(--accent)]"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="w-6 shrink-0 font-mono text-[11px] text-[var(--text-muted)]">
                        {String(idx + 1).padStart(2, "0")}
                      </span>
                      <span className="truncate font-mono text-[13px] text-[var(--text-primary)]">
                        {id}
                      </span>
                    </div>
                    <span className="shrink-0 text-[11px] text-[var(--text-muted)] opacity-0 transition group-hover:opacity-100">
                      点击复制
                    </span>
                  </div>
                ))}
              </div>
            )}
          </SectionCard>
        ) : (
          <SectionCard
            title={
              secretPresetOutput
                ? `API 密钥 · ${secretPresetOutput.label}`
                : `随机密码结果 (${activePasswordList.length})`
            }
            className="flex h-full min-h-0 flex-col"
            bodyClassName="flex min-h-0 flex-1 flex-col gap-3 overflow-hidden"
            extra={
              <>
                {secretPresetOutput && (
                  <Button size="xs" variant="ghost" onClick={() => setSecretPresetOutput(null)}>
                    返回密码模式
                  </Button>
                )}
                <Button
                  size="xs"
                  variant="ghost"
                  onClick={() => {
                    setSecretPresetOutput(null);
                    setPwdSeed((s) => s + 1);
                  }}
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  刷新
                </Button>
                <SensitiveCopyButton
                  text={allPasswordsText}
                  label="复制全部"
                  disabled={activePasswordList.length === 0}
                />
              </>
            }
          >
            {/* Strength analysis header inside right card */}
            {!secretPresetOutput && (
              <div className="shrink-0 rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                <div className="flex flex-wrap items-center justify-between gap-2 text-[12px]">
                  <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                    <ShieldCheck className="h-3.5 w-3.5 text-emerald-500" />
                    信息熵强度
                    <span className="text-[11px] font-normal text-[var(--text-muted)]">
                      · 字符池 {pwdPool.pool.length} 个字符
                    </span>
                  </span>
                  <Badge tone={strength.tone}>
                    {strength.label} · {entropyBits.toFixed(1)} bits
                  </Badge>
                </div>
                <div className="mt-2 h-2 w-full overflow-hidden rounded-full bg-[var(--border-color)]">
                  <div
                    className={`h-full rounded-full transition-all ${strength.color}`}
                    style={{ width: `${strength.pct}%` }}
                  />
                </div>
              </div>
            )}

            <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
              {activePasswordList.length === 0 ? (
                <p className="text-[12px] text-rose-500">请至少勾选一种字符类型</p>
              ) : (
                <div className="space-y-2">
                  {activePasswordList.map((pwd, idx) => (
                    <div
                      key={`${idx}-${pwd}`}
                      className="flex items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3 py-2"
                    >
                      <code
                        onCopy={(e) => handleInterceptSecretCopy(e, pwd)}
                        className="min-w-0 flex-1 break-all font-mono text-[13.5px] tracking-wide text-[var(--text-primary)]"
                      >
                        {pwd}
                      </code>
                      <SensitiveCopyButton text={pwd} />
                    </div>
                  ))}
                </div>
              )}
            </div>
          </SectionCard>
        )}
      </div>
    </ToolShell>
  );
}
