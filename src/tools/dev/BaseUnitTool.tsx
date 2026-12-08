import React, { useDeferredValue, useMemo, useState } from "react";
import { Badge, Button, CopyButton, SectionCard, SegmentedControl, ToolShell } from "@/components/ui";
import { groupRadixString, parseRadixBigInt } from "@/lib/devUtils";

type ConverterTab = "radix" | "storage" | "css";

// --- Storage unit definitions (in bits relative to 1 byte = 8 bits) ---
interface StorageUnit {
  id: string;
  label: string;
  bytes: number;
  standard: "common" | "si" | "iec";
}

const SI_UNITS: StorageUnit[] = [
  { id: "bit", label: "bit (位)", bytes: 1 / 8, standard: "common" },
  { id: "B", label: "B (字节)", bytes: 1, standard: "common" },
  { id: "KB", label: "KB (10³)", bytes: 1e3, standard: "si" },
  { id: "MB", label: "MB (10⁶)", bytes: 1e6, standard: "si" },
  { id: "GB", label: "GB (10⁹)", bytes: 1e9, standard: "si" },
  { id: "TB", label: "TB (10¹²)", bytes: 1e12, standard: "si" },
  { id: "PB", label: "PB (10¹⁵)", bytes: 1e15, standard: "si" },
];

const IEC_UNITS: StorageUnit[] = [
  { id: "bit", label: "bit (位)", bytes: 1 / 8, standard: "common" },
  { id: "B", label: "B (字节)", bytes: 1, standard: "common" },
  { id: "KiB", label: "KiB (2¹⁰)", bytes: 1024, standard: "iec" },
  { id: "MiB", label: "MiB (2²⁰)", bytes: 1024 ** 2, standard: "iec" },
  { id: "GiB", label: "GiB (2³⁰)", bytes: 1024 ** 3, standard: "iec" },
  { id: "TiB", label: "TiB (2⁴⁰)", bytes: 1024 ** 4, standard: "iec" },
  { id: "PiB", label: "PiB (2⁵⁰)", bytes: 1024 ** 5, standard: "iec" },
];

const ALL_STORAGE_UNITS: StorageUnit[] = [
  SI_UNITS[0],
  SI_UNITS[1],
  ...SI_UNITS.slice(2),
  ...IEC_UNITS.slice(2),
];

function formatNumberClean(val: number): string {
  if (!Number.isFinite(val)) return "—";
  if (val === 0) return "0";
  const abs = Math.abs(val);
  if (abs >= 1e15 || (abs > 0 && abs < 1e-6)) {
    return val.toExponential(6).replace(/\.?0+e/, "e");
  }
  const fixed = abs >= 1000 ? val.toFixed(4) : abs >= 1 ? val.toFixed(6) : val.toFixed(8);
  return fixed.replace(/\.?0+$/, "");
}

function widthBadgeText(bitLength: number, negative: boolean): string {
  const signedPrefix = negative ? "i" : "u";
  if (bitLength <= 8) return `${bitLength} bit (${signedPrefix}8)`;
  if (bitLength <= 16) return `${bitLength} bit (${signedPrefix}16)`;
  if (bitLength <= 32) return `${bitLength} bit (${signedPrefix}32)`;
  if (bitLength <= 64) return `${bitLength} bit (${signedPrefix}64)`;
  if (bitLength <= 128) return `${bitLength} bit (${signedPrefix}128)`;
  return `${bitLength} bit (BigInt)`;
}

type CssUnit = "px" | "rem" | "em" | "pt" | "vw" | "vh";

export default function BaseUnitTool() {
  const [tab, setTab] = useState<ConverterTab>("radix");

  // --- Radix state ---
  const [radixInput, setRadixInput] = useState("2026");
  const [fromBase, setFromBase] = useState(10);
  const [customToBase, setCustomToBase] = useState(36);
  const [grouped, setGrouped] = useState(true);
  const [uppercase, setUppercase] = useState(true);

  // --- Storage state ---
  const [storageVal, setStorageVal] = useState("1");
  const [storageUnit, setStorageUnit] = useState("GB");

  // --- CSS units state ---
  const [cssValue, setCssValue] = useState("16");
  const [cssUnit, setCssUnit] = useState<CssUnit>("px");
  const [rootFontSize, setRootFontSize] = useState(16);
  const [parentFontSize, setParentFontSize] = useState(16);
  const [viewportW, setViewportW] = useState(1440);
  const [viewportH, setViewportH] = useState(900);

  const deferredRadixInput = useDeferredValue(radixInput);

  const radixParsed = useMemo(() => {
    if (tab !== "radix") return null;
    const res = parseRadixBigInt(deferredRadixInput, fromBase);
    if (!res.ok) return res;
    const abs = res.value < 0n ? -res.value : res.value;
    const binAbs = abs.toString(2);
    const bitLength = abs === 0n ? 1 : binAbs.length;
    return {
      ok: true as const,
      value: res.value,
      abs,
      binAbs,
      negative: res.negative,
      bitLength,
    };
  }, [tab, deferredRadixInput, fromBase]);

  const radixRows = useMemo(() => {
    if (!radixParsed || !radixParsed.ok) return null;
    const { abs, binAbs, negative } = radixParsed;
    const fmt = (
      base: number,
      groupSize: number,
      sep: string,
      prefix = "",
      precomputedAbs?: string,
    ) => {
      const rawAbs = precomputedAbs ?? abs.toString(base);
      const casedAbs = uppercase ? rawAbs.toUpperCase() : rawAbs;
      const raw = negative ? `-${casedAbs}` : casedAbs;
      const display = grouped ? groupRadixString(raw, groupSize, sep) : raw;
      const prefixed =
        prefix && negative ? `-${prefix}${casedAbs}` : prefix ? `${prefix}${casedAbs}` : raw;
      return { raw, prefixed, display };
    };
    return {
      bin: fmt(2, 4, " ", "0b", binAbs),
      oct: fmt(8, 3, " ", "0o"),
      dec: fmt(10, 3, ","),
      hex: fmt(16, 4, " ", "0x"),
      custom: fmt(customToBase, 4, " "),
    };
  }, [radixParsed, customToBase, grouped, uppercase]);

  const totalBytes = useMemo(() => {
    const n = Number(storageVal);
    if (!storageVal.trim() || !Number.isFinite(n)) return null;
    const def = ALL_STORAGE_UNITS.find((u) => u.id === storageUnit);
    if (!def) return null;
    return n * def.bytes;
  }, [storageVal, storageUnit]);

  const cssPx = useMemo(() => {
    const n = Number(cssValue);
    if (!cssValue.trim() || !Number.isFinite(n)) return null;
    switch (cssUnit) {
      case "px":
        return n;
      case "rem":
        return n * (rootFontSize || 16);
      case "em":
        return n * (parentFontSize || 16);
      case "pt":
        return (n * 96) / 72;
      case "vw":
        return (n * (viewportW || 1440)) / 100;
      case "vh":
        return (n * (viewportH || 900)) / 100;
    }
  }, [cssValue, cssUnit, rootFontSize, parentFontSize, viewportW, viewportH]);

  const cssOutputs = useMemo(() => {
    if (cssPx === null) return null;
    return {
      px: formatNumberClean(cssPx),
      rem: formatNumberClean(cssPx / (rootFontSize || 16)),
      em: formatNumberClean(cssPx / (parentFontSize || 16)),
      pt: formatNumberClean((cssPx * 72) / 96),
      vw: formatNumberClean((cssPx * 100) / (viewportW || 1440)),
      vh: formatNumberClean((cssPx * 100) / (viewportH || 900)),
    };
  }, [cssPx, rootFontSize, parentFontSize, viewportW, viewportH]);

  return (
    <ToolShell
      title="进制 / 单位换算"
      description="任意精度 BigInt 进制转换（2–36）、存储单位 SI/IEC 对照与 CSS 单位实时换算"
      fullHeight
    >
      <div className="grid h-full min-h-0 grid-cols-1 gap-4 md:grid-cols-[340px_minmax(0,1fr)]">
        {/* Left: Mode switch + input controls & presets */}
        <div className="flex h-full min-h-0 flex-col gap-3">
          <div className="shrink-0">
            <SegmentedControl<ConverterTab>
              size="sm"
              fullWidth
              value={tab}
              onChange={setTab}
              ariaLabel="换算类型"
              options={[
                { value: "radix", label: "进制转换" },
                { value: "storage", label: "存储单位" },
                { value: "css", label: "CSS 单位" },
              ]}
            />
          </div>

          {tab === "radix" && (
            <SectionCard
              title="输入数值"
              description="支持负数、分隔符及 0x / 0b / 0o 前缀"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="min-h-0 flex-1 space-y-4 overflow-y-auto"
              extra={
                radixParsed?.ok && (
                  <Badge tone="blue">
                    {widthBadgeText(radixParsed.bitLength, radixParsed.negative)}
                  </Badge>
                )
              }
            >
              <div className="space-y-2.5">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">输入进制</label>
                  <select
                    value={fromBase}
                    onChange={(e) => setFromBase(Number(e.target.value))}
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-3 pr-8 text-[12.5px] font-medium text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  >
                    <option value={2}>2 进制 (BIN)</option>
                    <option value={8}>8 进制 (OCT)</option>
                    <option value={10}>10 进制 (DEC)</option>
                    <option value={16}>16 进制 (HEX)</option>
                    <option value={32}>32 进制</option>
                    <option value={36}>36 进制</option>
                    {Array.from({ length: 35 }, (_, i) => i + 2)
                      .filter((b) => ![2, 8, 10, 16, 32, 36].includes(b))
                      .map((b) => (
                        <option key={b} value={b}>
                          {b} 进制
                        </option>
                      ))}
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">数值</label>
                  <input
                    type="text"
                    value={radixInput}
                    onChange={(e) => setRadixInput(e.target.value)}
                    spellCheck={false}
                    placeholder="输入任意长度整数..."
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 font-mono text-[14px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  />
                </div>
                {radixInput.length > 4000 && radixParsed?.ok && (
                  <p className="text-[11px] text-amber-600 dark:text-amber-400">
                    超长整数（{radixInput.length.toLocaleString()} 字符），已启用延迟渲染以保持输入流畅
                  </p>
                )}
                {radixParsed && !radixParsed.ok && (
                  <p className="text-[12px] text-rose-500">{radixParsed.error}</p>
                )}
              </div>

              <div className="flex items-center gap-4 border-t border-[var(--border-subtle)] pt-3 text-[12px] text-[var(--text-secondary)]">
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={grouped}
                    onChange={(e) => setGrouped(e.target.checked)}
                  />
                  分组分隔
                </label>
                <label className="inline-flex cursor-pointer items-center gap-1.5">
                  <input
                    type="checkbox"
                    checked={uppercase}
                    onChange={(e) => setUppercase(e.target.checked)}
                  />
                  字母大写
                </label>
              </div>

              <div className="border-t border-[var(--border-subtle)] pt-3">
                <p className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">常用示例</p>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: "0xDEADBEEF", base: 16, val: "0xDEADBEEF" },
                    { label: "0o755", base: 8, val: "0o755" },
                    { label: "u64 max", base: 10, val: "18446744073709551615" },
                    { label: "u128 max", base: 16, val: "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF" },
                    { label: "-255", base: 10, val: "-255" },
                  ].map((ex) => (
                    <button
                      key={ex.label}
                      type="button"
                      onClick={() => {
                        setFromBase(ex.base);
                        setRadixInput(ex.val);
                      }}
                      className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    >
                      {ex.label}
                    </button>
                  ))}
                </div>
              </div>
            </SectionCard>
          )}

          {tab === "storage" && (
            <SectionCard
              title="输入存储容量"
              description="同步换算 SI 十进制与 IEC 二进制标准"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="min-h-0 flex-1 space-y-4 overflow-y-auto"
            >
              <div className="space-y-2.5">
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">容量数值</label>
                  <input
                    type="number"
                    value={storageVal}
                    onChange={(e) => setStorageVal(e.target.value)}
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3.5 font-mono text-[15px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-[11px] text-[var(--text-muted)]">源单位</label>
                  <select
                    value={storageUnit}
                    onChange={(e) => setStorageUnit(e.target.value)}
                    className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] pl-3 pr-8 font-mono text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                  >
                    {ALL_STORAGE_UNITS.map((u) => (
                      <option key={u.id} value={u.id}>
                        {u.label}
                      </option>
                    ))}
                  </select>
                </div>
              </div>

              <div className="border-t border-[var(--border-subtle)] pt-3">
                <p className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">快速预设</p>
                <div className="grid grid-cols-2 gap-1.5">
                  {[
                    ["1", "GB"],
                    ["1", "GiB"],
                    ["512", "MB"],
                    ["1024", "KiB"],
                  ].map(([v, u]) => (
                    <Button
                      key={`${v}${u}`}
                      size="xs"
                      onClick={() => {
                        setStorageVal(v);
                        setStorageUnit(u);
                      }}
                    >
                      {v} {u}
                    </Button>
                  ))}
                </div>
              </div>
            </SectionCard>
          )}

          {tab === "css" && (
            <SectionCard
              title="基准参数与速查"
              className="flex min-h-0 flex-1 flex-col"
              bodyClassName="min-h-0 flex-1 space-y-4 overflow-y-auto"
            >
              <div className="grid grid-cols-2 gap-2.5">
                {[
                  { label: "根字号 html (px)", val: rootFontSize, set: setRootFontSize },
                  { label: "父字号 em (px)", val: parentFontSize, set: setParentFontSize },
                  { label: "视口宽 vw (px)", val: viewportW, set: setViewportW },
                  { label: "视口高 vh (px)", val: viewportH, set: setViewportH },
                ].map((cfg) => (
                  <div key={cfg.label}>
                    <label className="mb-1 block text-[11px] text-[var(--text-muted)]">
                      {cfg.label}
                    </label>
                    <input
                      type="number"
                      min={1}
                      value={cfg.val}
                      onChange={(e) => cfg.set(Math.max(1, Number(e.target.value) || 1))}
                      className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 font-mono text-[13px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)] focus:bg-[var(--bg-surface)]"
                    />
                  </div>
                ))}
              </div>

              <div className="border-t border-[var(--border-subtle)] pt-3">
                <p className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">视口预设</p>
                <div className="flex flex-wrap gap-1.5">
                  {[
                    { label: "iPhone 390×844", w: 390, h: 844 },
                    { label: "iPad 768×1024", w: 768, h: 1024 },
                    { label: "Mac 1440×900", w: 1440, h: 900 },
                    { label: "FHD 1920×1080", w: 1920, h: 1080 },
                  ].map((vp) => (
                    <button
                      key={vp.label}
                      type="button"
                      onClick={() => {
                        setViewportW(vp.w);
                        setViewportH(vp.h);
                      }}
                      className="cursor-pointer rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2.5 py-1 text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                    >
                      {vp.label}
                    </button>
                  ))}
                </div>
              </div>

              <div className="border-t border-[var(--border-subtle)] pt-3">
                <p className="mb-1.5 text-[11px] font-medium text-[var(--text-muted)]">
                  常用 px ↔ rem（基于 {rootFontSize}px）
                </p>
                <div className="flex flex-wrap gap-1.5">
                  {[4, 8, 10, 12, 13, 14, 15, 16, 18, 20, 24, 28, 32, 36, 40, 48, 64].map((px) => {
                    const rem = formatNumberClean(px / (rootFontSize || 16));
                    return (
                      <button
                        key={px}
                        type="button"
                        onClick={() => {
                          setCssUnit("px");
                          setCssValue(String(px));
                        }}
                        className="cursor-pointer rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1 font-mono text-[11px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
                      >
                        <span className="font-semibold text-[var(--text-primary)]">{px}px</span>
                        <span className="mx-0.5 text-[var(--text-muted)]">=</span>
                        <span>{rem}rem</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            </SectionCard>
          )}
        </div>

        {/* Right: Full-height real-time conversion results */}
        {tab === "radix" && (
          <SectionCard
            title="各进制转换结果"
            className="flex h-full min-h-0 flex-col"
            bodyClassName="min-h-0 flex-1 overflow-y-auto"
          >
            {radixRows ? (
              <div className="space-y-2.5">
                {[
                  { base: 2, label: "二进制 (BIN)", data: radixRows.bin, prefix: "0b" },
                  { base: 8, label: "八进制 (OCT)", data: radixRows.oct, prefix: "0o" },
                  { base: 10, label: "十进制 (DEC)", data: radixRows.dec, prefix: "" },
                  { base: 16, label: "十六进制 (HEX)", data: radixRows.hex, prefix: "0x" },
                ].map((row) => (
                  <div
                    key={row.base}
                    className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5"
                  >
                    <div className="min-w-0 flex-1">
                      <div className="mb-0.5 flex items-center gap-2">
                        <span className="text-[11.5px] font-semibold text-[var(--text-secondary)]">
                          {row.label}
                        </span>
                        <span className="text-[10.5px] text-[var(--text-muted)]">
                          {row.data.raw.replace("-", "").length} 位
                        </span>
                      </div>
                      <p className="break-all font-mono text-[14.5px] font-medium text-[var(--text-primary)]">
                        {row.data.display}
                      </p>
                    </div>
                    <div className="flex shrink-0 items-center gap-1.5">
                      {row.prefix && (
                        <CopyButton
                          text={row.data.prefixed ?? row.data.raw}
                          label={`带 ${row.prefix}`}
                          size="xs"
                        />
                      )}
                      <CopyButton text={row.data.raw} size="xs" />
                    </div>
                  </div>
                ))}

                {/* Custom base row */}
                <div className="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-3.5 py-2.5">
                  <div className="min-w-0 flex-1">
                    <div className="mb-1 flex items-center gap-2">
                      <span className="text-[11.5px] font-semibold text-[var(--text-secondary)]">
                        自定义目标进制 (2–36)
                      </span>
                      <input
                        type="number"
                        min={2}
                        max={36}
                        value={customToBase}
                        onChange={(e) =>
                          setCustomToBase(Math.max(2, Math.min(36, Number(e.target.value) || 2)))
                        }
                        className="h-7 w-16 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 text-center font-mono text-[12px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                      />
                    </div>
                    <p className="break-all font-mono text-[14.5px] font-medium text-[var(--text-primary)]">
                      {radixRows.custom.display}
                    </p>
                  </div>
                  <CopyButton text={radixRows.custom.raw} size="xs" />
                </div>
              </div>
            ) : (
              <p className="text-[12px] text-[var(--text-muted)]">请在左侧输入合法的整数值以查看转换结果。</p>
            )}
          </SectionCard>
        )}

        {tab === "storage" && (
          <div className="grid h-full min-h-0 grid-cols-1 gap-3.5 overflow-y-auto xl:grid-cols-2 xl:overflow-hidden">
            <SectionCard
              title="SI 十进制标准（1 KB = 1,000 B）"
              className="flex min-h-0 flex-col xl:h-full"
              bodyClassName="min-h-0 flex-1 overflow-y-auto"
              extra={<Badge tone="blue">硬盘 / Finder / 网络</Badge>}
            >
              <div className="space-y-1.5">
                {SI_UNITS.map((u) => {
                  const val = totalBytes !== null ? formatNumberClean(totalBytes / u.bytes) : "—";
                  const active = storageUnit === u.id;
                  return (
                    <div
                      key={u.id}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                        active
                          ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                          : "border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                      }`}
                    >
                      <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                        {u.label}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[13px] tabular-nums text-[var(--text-primary)]">
                          {val} {u.id}
                        </span>
                        <CopyButton text={val} size="xs" disabled={totalBytes === null} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </SectionCard>

            <SectionCard
              title="IEC 二进制标准（1 KiB = 1,024 B）"
              className="flex min-h-0 flex-col xl:h-full"
              bodyClassName="min-h-0 flex-1 overflow-y-auto"
              extra={<Badge tone="green">内存 / Linux / Win</Badge>}
            >
              <div className="space-y-1.5">
                {IEC_UNITS.map((u) => {
                  const val = totalBytes !== null ? formatNumberClean(totalBytes / u.bytes) : "—";
                  const active = storageUnit === u.id;
                  return (
                    <div
                      key={u.id}
                      className={`flex items-center justify-between gap-2 rounded-lg border px-3 py-2 ${
                        active
                          ? "border-emerald-500/30 bg-emerald-500/10"
                          : "border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                      }`}
                    >
                      <span className="text-[12px] font-medium text-[var(--text-secondary)]">
                        {u.label}
                      </span>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-[13px] tabular-nums text-[var(--text-primary)]">
                          {val} {u.id}
                        </span>
                        <CopyButton text={val} size="xs" disabled={totalBytes === null} />
                      </div>
                    </div>
                  );
                })}
              </div>
            </SectionCard>
          </div>
        )}

        {tab === "css" && (
          <SectionCard
            title="双向实时换算（在任意卡片中直接输入）"
            className="flex h-full min-h-0 flex-col"
            bodyClassName="min-h-0 flex-1 overflow-y-auto"
          >
            <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 xl:grid-cols-3">
              {(
                [
                  ["px", "像素 (px)", "CSS 绝对参考像素"],
                  ["rem", "根相对 (rem)", `1rem = ${rootFontSize}px`],
                  ["em", "父相对 (em)", `1em = ${parentFontSize}px`],
                  ["pt", "印刷磅 (pt)", "1pt = 1.333px (96dpi)"],
                  ["vw", "视口宽 (vw)", `1vw = ${(viewportW / 100).toFixed(2)}px`],
                  ["vh", "视口高 (vh)", `1vh = ${(viewportH / 100).toFixed(2)}px`],
                ] as [CssUnit, string, string][]
              ).map(([u, title, hint]) => {
                const isSource = cssUnit === u;
                const display = isSource ? cssValue : cssOutputs ? cssOutputs[u] : "";
                const copyStr = display ? `${display}${u}` : "";
                return (
                  <div
                    key={u}
                    className={`rounded-xl border p-3 transition ${
                      isSource
                        ? "border-[var(--accent-border)] bg-[var(--accent-soft)]"
                        : "border-[var(--border-subtle)] bg-[var(--bg-subtle)]"
                    }`}
                  >
                    <div className="mb-2 flex items-center justify-between">
                      <div>
                        <p className="text-[12px] font-semibold text-[var(--text-primary)]">
                          {title}
                        </p>
                        <p className="text-[10.5px] text-[var(--text-muted)]">{hint}</p>
                      </div>
                      <CopyButton text={copyStr} label={u} size="xs" disabled={!copyStr} />
                    </div>
                    <input
                      type="number"
                      step="any"
                      value={display}
                      onFocus={() => {
                        if (!isSource && cssOutputs) {
                          setCssUnit(u);
                          setCssValue(cssOutputs[u]);
                        }
                      }}
                      onChange={(e) => {
                        setCssUnit(u);
                        setCssValue(e.target.value);
                      }}
                      className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-3 font-mono text-[14px] tabular-nums text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                    />
                  </div>
                );
              })}
            </div>
          </SectionCard>
        )}
      </div>
    </ToolShell>
  );
}
