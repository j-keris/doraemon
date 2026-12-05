import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeftRight, CheckCircle2, Plus, Trash2, XCircle } from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, ToolShell } from "@/components/ui";
import {
  bestTextColor,
  evaluateWcagContrast,
  formatCmyk,
  formatHsl,
  formatHsv,
  formatOklch,
  formatRgb,
  generateHarmonies,
  parseColor,
  rgbaToHex,
  type RgbaColor,
} from "@/lib/colorUtils";
import { copyText } from "@/lib/tauri";
import { useAppStore } from "@/store/useAppStore";

type StudioTab = "palette" | "gradient" | "contrast";

interface GradientStop {
  id: string;
  color: string;
  position: number;
}

const GRADIENT_PRESETS: { label: string; angle: number; stops: [string, number][] }[] = [
  { label: "海洋蓝", angle: 135, stops: [["#0071E3", 0], ["#06B6D4", 100]] },
  { label: "日落霞光", angle: 120, stops: [["#FF512F", 0], ["#F09819", 100]] },
  { label: "极光紫", angle: 135, stops: [["#6366F1", 0], ["#A855F7", 50], ["#EC4899", 100]] },
  { label: "翡翠绿", angle: 90, stops: [["#10B981", 0], ["#14B8A6", 100]] },
  { label: "暗夜金属", angle: 160, stops: [["#1E293B", 0], ["#0F172A", 100]] },
];

export default function ColorStudioTool() {
  const [rgba, setRgba] = useState<RgbaColor>({ r: 0, g: 113, b: 227, a: 1 });
  const [drafts, setDrafts] = useState<Record<string, string>>({});
  const [subTab, setSubTab] = useState<StudioTab>("palette");

  // Gradient state
  const [gradType, setGradType] = useState<"linear" | "radial">("linear");
  const [gradAngle, setGradAngle] = useState(135);
  const [gradStops, setGradStops] = useState<GradientStop[]>([
    { id: "s1", color: "#0071E3", position: 0 },
    { id: "s2", color: "#7C3AED", position: 55 },
    { id: "s3", color: "#EC4899", position: 100 },
  ]);

  // WCAG Contrast state
  const [fgHex, setFgHex] = useState("#FFFFFF");
  const [bgHex, setBgHex] = useState("#0071E3");

  const handoff = useAppStore((s) => s.handoff);
  const consumeHandoff = useAppStore((s) => s.consumeHandoff);
  const toast = useAppStore((s) => s.toast);

  useEffect(() => {
    const item = consumeHandoff("color-studio");
    if (item?.colorHex) {
      const parsed = parseColor(item.colorHex);
      if (parsed) {
        setRgba(parsed);
        setDrafts({});
        setBgHex(rgbaToHex(parsed));
        setFgHex(bestTextColor(rgbaToHex(parsed)));
        toast(`已载入颜色 ${rgbaToHex(parsed)}`, "info");
      }
    }
  }, [handoff, consumeHandoff, toast]);

  const hex = useMemo(() => rgbaToHex(rgba, false), [rgba]);
  const hexa = useMemo(() => rgbaToHex(rgba, true), [rgba]);

  const formatted = useMemo(
    () => ({
      hex: rgba.a < 0.999 ? hexa : hex,
      rgb: formatRgb(rgba),
      hsl: formatHsl(rgba),
      oklch: formatOklch(rgba),
      cmyk: formatCmyk(rgba),
      hsv: formatHsv(rgba),
    }),
    [rgba, hex, hexa],
  );

  const handleFieldEdit = (key: string, value: string) => {
    setDrafts((prev) => ({ ...prev, [key]: value }));
    const parsed = parseColor(value);
    if (parsed) {
      setRgba(parsed);
    }
  };

  const clearDraft = (key: string) => {
    setDrafts((prev) => {
      const next = { ...prev };
      delete next[key];
      return next;
    });
  };

  const pickHex = (nextHex: string) => {
    const parsed = parseColor(nextHex);
    if (parsed) {
      setRgba({ ...parsed, a: rgba.a });
      setDrafts({});
    }
  };

  const copySwatch = async (colorHex: string) => {
    try {
      await copyText(colorHex);
      toast(`已复制 ${colorHex}`, "success");
    } catch (e) {
      toast(`复制失败: ${String(e)}`, "error");
    }
  };

  const harmonies = useMemo(() => generateHarmonies(hex), [hex]);

  const shadesCssSnippet = useMemo(
    () =>
      `:root {\n${harmonies.shades.map((s) => `  --color-primary-${s.stop}: ${s.hex};`).join("\n")}\n}`,
    [harmonies.shades],
  );

  const gradientCss = useMemo(() => {
    const sorted = [...gradStops].sort((a, b) => a.position - b.position);
    const stopStr = sorted.map((s) => `${s.color} ${s.position}%`).join(", ");
    return gradType === "linear"
      ? `linear-gradient(${gradAngle}deg, ${stopStr})`
      : `radial-gradient(circle, ${stopStr})`;
  }, [gradType, gradAngle, gradStops]);

  const wcag = useMemo(() => evaluateWcagContrast(fgHex, bgHex), [fgHex, bgHex]);

  const formatCards: { key: keyof typeof formatted; label: string }[] = [
    { key: "hex", label: rgba.a < 0.999 ? "HEXA" : "HEX" },
    { key: "rgb", label: rgba.a < 0.999 ? "RGBA" : "RGB" },
    { key: "hsl", label: rgba.a < 0.999 ? "HSLA" : "HSL" },
    { key: "oklch", label: "OKLCH" },
    { key: "cmyk", label: "CMYK" },
    { key: "hsv", label: "HSV" },
  ];

  return (
    <ToolShell
      title="颜色工具"
      description="HEX / RGB / HSL / OKLCH / CMYK 实时互转、调色板色阶、CSS 渐变与 WCAG 对比度检测"
    >
      <div className="space-y-4">
        {/* Top picker + synced copyable cards */}
        <SectionCard>
          <div className="flex flex-col gap-4 md:flex-row">
            {/* Color swatch & native picker */}
            <div className="flex w-full shrink-0 flex-col gap-2.5 md:w-48">
              <label className="bg-checkerboard relative block h-28 w-full cursor-pointer overflow-hidden rounded-xl border border-[var(--border-color)] shadow-inner">
                <div
                  className="flex h-full w-full items-end justify-between p-2.5"
                  style={{
                    backgroundColor: `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${rgba.a})`,
                    color: bestTextColor(hex),
                  }}
                >
                  <span className="font-mono text-[13px] font-semibold drop-shadow-xs">
                    {rgba.a < 0.999 ? hexa : hex}
                  </span>
                  <span className="rounded bg-black/20 px-1.5 py-0.5 text-[10px] text-white backdrop-blur-xs">
                    点击拾色
                  </span>
                </div>
                <input
                  type="color"
                  value={hex}
                  onChange={(e) => pickHex(e.target.value)}
                  className="sr-only"
                />
              </label>

              <div>
                <div className="mb-1 flex justify-between text-[11px] text-[var(--text-muted)]">
                  <span>透明度 (Alpha)</span>
                  <span className="font-mono">{Math.round(rgba.a * 100)}%</span>
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={Math.round(rgba.a * 100)}
                  onChange={(e) => {
                    setRgba((prev) => ({ ...prev, a: Number(e.target.value) / 100 }));
                    setDrafts({});
                  }}
                  className="w-full"
                />
              </div>
            </div>

            {/* Editable format cards */}
            <div className="grid flex-1 grid-cols-1 gap-2.5 sm:grid-cols-2 xl:grid-cols-3">
              {formatCards.map((card) => {
                const isDrafting = card.key in drafts;
                const displayVal = isDrafting ? drafts[card.key] : formatted[card.key];
                const invalid = isDrafting && parseColor(displayVal) === null;
                return (
                  <div
                    key={card.key}
                    className={`rounded-xl border px-3 py-2 transition ${
                      invalid
                        ? "border-rose-500/60 bg-rose-500/5"
                        : "border-[var(--border-color)] bg-[var(--bg-subtle)]/70 focus-within:border-[var(--accent)]"
                    }`}
                  >
                    <div className="mb-1 flex items-center justify-between">
                      <span className="text-[10.5px] font-semibold tracking-wider text-[var(--text-muted)]">
                        {card.label}
                      </span>
                      <CopyButton text={formatted[card.key]} size="xs" />
                    </div>
                    <input
                      type="text"
                      value={displayVal}
                      onChange={(e) => handleFieldEdit(card.key, e.target.value)}
                      onBlur={() => clearDraft(card.key)}
                      spellCheck={false}
                      className="w-full bg-transparent font-mono text-[12.5px] text-[var(--text-primary)] outline-none"
                    />
                  </div>
                );
              })}
            </div>
          </div>
        </SectionCard>

        {/* Sub-tabs */}
        <div className="inline-flex flex-wrap gap-1 rounded-xl border border-[var(--border-color)] bg-[var(--bg-surface)] p-1">
          {(
            [
              ["palette", "调色板与色阶"],
              ["gradient", "CSS 渐变生成器"],
              ["contrast", "WCAG 对比度检测"],
            ] as const
          ).map(([t, label]) => (
            <button
              key={t}
              type="button"
              onClick={() => setSubTab(t)}
              className={`rounded-lg px-3.5 py-1.5 text-[12px] font-medium transition ${
                subTab === t
                  ? "bg-[var(--accent)] text-white shadow-xs"
                  : "text-[var(--text-secondary)] hover:text-[var(--text-primary)]"
              }`}
            >
              {label}
            </button>
          ))}
        </div>

        {/* Tab 1: Palette & 50..900 Shades */}
        {subTab === "palette" && (
          <div className="space-y-4">
            <SectionCard
              title="OKLCH 感知均匀色阶 (50–900 · 点击复制 HEX，双击设为当前色)"
              extra={<CopyButton text={shadesCssSnippet} label="复制 CSS 变量" size="xs" />}
            >
              <div className="grid grid-cols-5 gap-2 sm:grid-cols-10">
                {harmonies.shades.map((s) => {
                  const txt = bestTextColor(s.hex);
                  return (
                    <button
                      key={s.stop}
                      type="button"
                      onClick={() => void copySwatch(s.hex)}
                      onDoubleClick={() => pickHex(s.hex)}
                      title={`${s.stop}: ${s.hex}（单击复制 / 双击选中）`}
                      className="group flex h-20 flex-col items-center justify-between rounded-xl border border-black/10 p-2 transition hover:-translate-y-0.5 hover:shadow-md dark:border-white/10"
                      style={{ backgroundColor: s.hex, color: txt }}
                    >
                      <span className="font-mono text-[11px] font-semibold">{s.stop}</span>
                      <span className="font-mono text-[9.5px] opacity-85">{s.hex}</span>
                    </button>
                  );
                })}
              </div>
            </SectionCard>

            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {(
                [
                  ["互补色 (Complementary)", harmonies.complementary],
                  ["邻近色 (Analogous)", harmonies.analogous],
                  ["三角色 (Triadic)", harmonies.triadic],
                  ["分裂互补色 (Split-Complementary)", harmonies.splitComplementary],
                ] as const
              ).map(([title, list]) => (
                <SectionCard key={title} title={title}>
                  <div className="flex h-16 overflow-hidden rounded-xl border border-black/10 dark:border-white/10">
                    {list.map((c, idx) => (
                      <button
                        key={`${title}-${idx}`}
                        type="button"
                        onClick={() => void copySwatch(c)}
                        onDoubleClick={() => pickHex(c)}
                        title={`单击复制 ${c} / 双击设为当前色`}
                        className="flex flex-1 items-end justify-center p-2 font-mono text-[11px] font-medium transition hover:flex-[1.35]"
                        style={{ backgroundColor: c, color: bestTextColor(c) }}
                      >
                        {c}
                      </button>
                    ))}
                  </div>
                </SectionCard>
              ))}
            </div>
          </div>
        )}

        {/* Tab 2: CSS Gradient Generator */}
        {subTab === "gradient" && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-5">
            <SectionCard title="渐变配置" className="lg:col-span-2">
              <div className="space-y-4">
                <div className="flex items-center gap-2">
                  <div className="inline-flex rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-0.5">
                    {(
                      [
                        ["linear", "线性 Linear"],
                        ["radial", "径向 Radial"],
                      ] as const
                    ).map(([t, label]) => (
                      <button
                        key={t}
                        type="button"
                        onClick={() => setGradType(t)}
                        className={`rounded-md px-3 py-1 text-[12px] font-medium ${
                          gradType === t
                            ? "bg-[var(--bg-surface)] text-[var(--text-primary)] shadow-xs"
                            : "text-[var(--text-secondary)]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                {gradType === "linear" && (
                  <div>
                    <div className="mb-1 flex justify-between text-[11.5px]">
                      <span className="text-[var(--text-secondary)]">角度</span>
                      <span className="font-mono font-semibold">{gradAngle}°</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={360}
                      value={gradAngle}
                      onChange={(e) => setGradAngle(Number(e.target.value))}
                      className="w-full"
                    />
                    <div className="mt-1.5 flex gap-1">
                      {[0, 45, 90, 135, 180, 270].map((deg) => (
                        <button
                          key={deg}
                          type="button"
                          onClick={() => setGradAngle(deg)}
                          className="flex-1 rounded border border-[var(--border-color)] bg-[var(--bg-subtle)] py-0.5 font-mono text-[10.5px] text-[var(--text-secondary)] hover:border-[var(--accent)]"
                        >
                          {deg}°
                        </button>
                      ))}
                    </div>
                  </div>
                )}

                <div>
                  <div className="mb-2 flex items-center justify-between">
                    <span className="text-[11.5px] font-medium text-[var(--text-secondary)]">
                      色标 ({gradStops.length})
                    </span>
                    <Button
                      size="xs"
                      onClick={() =>
                        setGradStops((prev) => [
                          ...prev,
                          { id: `${Date.now()}`, color: hex, position: 50 },
                        ])
                      }
                    >
                      <Plus className="h-3 w-3" />
                      添加色标
                    </Button>
                  </div>
                  <div className="space-y-2">
                    {gradStops.map((stop) => (
                      <div key={stop.id} className="flex items-center gap-2">
                        <input
                          type="color"
                          value={stop.color}
                          onChange={(e) =>
                            setGradStops((prev) =>
                              prev.map((s) =>
                                s.id === stop.id ? { ...s, color: e.target.value.toUpperCase() } : s,
                              ),
                            )
                          }
                          className="h-8 w-8 shrink-0 cursor-pointer rounded border border-[var(--border-color)] bg-transparent p-0.5"
                        />
                        <input
                          type="text"
                          value={stop.color}
                          onChange={(e) =>
                            setGradStops((prev) =>
                              prev.map((s) =>
                                s.id === stop.id ? { ...s, color: e.target.value } : s,
                              ),
                            )
                          }
                          className="w-24 rounded-md border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-1 font-mono text-[11.5px]"
                        />
                        <input
                          type="range"
                          min={0}
                          max={100}
                          value={stop.position}
                          onChange={(e) =>
                            setGradStops((prev) =>
                              prev.map((s) =>
                                s.id === stop.id ? { ...s, position: Number(e.target.value) } : s,
                              ),
                            )
                          }
                          className="flex-1"
                        />
                        <span className="w-9 text-right font-mono text-[11px] text-[var(--text-muted)]">
                          {stop.position}%
                        </span>
                        <button
                          type="button"
                          disabled={gradStops.length <= 2}
                          onClick={() =>
                            setGradStops((prev) => prev.filter((s) => s.id !== stop.id))
                          }
                          className="rounded p-1 text-[var(--text-muted)] hover:text-rose-500 disabled:opacity-30"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    ))}
                  </div>
                </div>

                <div className="border-t border-[var(--border-color)] pt-3">
                  <p className="mb-1.5 text-[11px] text-[var(--text-muted)]">预设渐变</p>
                  <div className="flex flex-wrap gap-1.5">
                    {GRADIENT_PRESETS.map((p) => (
                      <button
                        key={p.label}
                        type="button"
                        onClick={() => {
                          setGradType("linear");
                          setGradAngle(p.angle);
                          setGradStops(
                            p.stops.map(([color, position], i) => ({
                              id: `${p.label}-${i}`,
                              color,
                              position,
                            })),
                          );
                        }}
                        className="inline-flex items-center gap-1.5 rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] px-2 py-1 text-[11px] text-[var(--text-secondary)] hover:border-[var(--accent)]"
                      >
                        <span
                          className="h-3.5 w-3.5 rounded-full"
                          style={{
                            background: `linear-gradient(${p.angle}deg, ${p.stops
                              .map(([c, pos]) => `${c} ${pos}%`)
                              .join(", ")})`,
                          }}
                        />
                        {p.label}
                      </button>
                    ))}
                  </div>
                </div>
              </div>
            </SectionCard>

            <SectionCard
              title="实时预览与 CSS 代码"
              className="lg:col-span-3"
              extra={<CopyButton text={`background: ${gradientCss};`} label="复制 CSS" size="xs" />}
            >
              <div
                className="h-60 w-full rounded-xl border border-black/10 shadow-inner dark:border-white/10"
                style={{ background: gradientCss }}
              />
              <pre className="mt-3 overflow-x-auto rounded-lg border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] text-[var(--text-primary)]">
                {`background: ${gradientCss};`}
              </pre>
            </SectionCard>
          </div>
        )}

        {/* Tab 3: WCAG Contrast Checker */}
        {subTab === "contrast" && (
          <div className="grid grid-cols-1 gap-4 lg:grid-cols-2">
            <SectionCard
              title="前景色 / 背景色对比"
              extra={
                <Button
                  size="xs"
                  onClick={() => {
                    setFgHex(bgHex);
                    setBgHex(fgHex);
                  }}
                >
                  <ArrowLeftRight className="h-3.5 w-3.5" />
                  互换
                </Button>
              }
            >
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span>文字前景色</span>
                    <button
                      type="button"
                      onClick={() => setFgHex(hex)}
                      className="text-[var(--accent)] hover:underline"
                    >
                      用当前色
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={parseColor(fgHex) ? rgbaToHex(parseColor(fgHex)!) : "#FFFFFF"}
                      onChange={(e) => setFgHex(e.target.value.toUpperCase())}
                      className="h-9 w-9 cursor-pointer rounded border border-[var(--border-color)] bg-transparent p-0.5"
                    />
                    <input
                      type="text"
                      value={fgHex}
                      onChange={(e) => setFgHex(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12.5px]"
                    />
                  </div>
                </div>

                <div className="rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] p-3">
                  <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                    <span>背景色</span>
                    <button
                      type="button"
                      onClick={() => setBgHex(hex)}
                      className="text-[var(--accent)] hover:underline"
                    >
                      用当前色
                    </button>
                  </div>
                  <div className="flex items-center gap-2">
                    <input
                      type="color"
                      value={parseColor(bgHex) ? rgbaToHex(parseColor(bgHex)!) : "#0071E3"}
                      onChange={(e) => setBgHex(e.target.value.toUpperCase())}
                      className="h-9 w-9 cursor-pointer rounded border border-[var(--border-color)] bg-transparent p-0.5"
                    />
                    <input
                      type="text"
                      value={bgHex}
                      onChange={(e) => setBgHex(e.target.value)}
                      className="w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 py-1.5 font-mono text-[12.5px]"
                    />
                  </div>
                </div>
              </div>

              <div className="mt-4 flex items-center justify-between rounded-xl border border-[var(--border-color)] bg-[var(--bg-subtle)] px-4 py-3">
                <div>
                  <p className="text-[11px] text-[var(--text-muted)]">WCAG 2.1 对比度</p>
                  <p className="font-mono text-[28px] font-bold tabular-nums text-[var(--text-primary)]">
                    {wcag.ratio.toFixed(2)} : 1
                  </p>
                </div>
                <Badge
                  tone={
                    wcag.label === "AAA"
                      ? "green"
                      : wcag.label === "AA"
                        ? "blue"
                        : wcag.label === "AA Large"
                          ? "amber"
                          : "red"
                  }
                  className="px-3 py-1 text-[13px]"
                >
                  {wcag.label}
                </Badge>
              </div>

              <div className="mt-3 grid grid-cols-2 gap-2">
                {[
                  { label: "AA 正文 (≥ 4.5)", pass: wcag.aaNormal },
                  { label: "AAA 正文 (≥ 7.0)", pass: wcag.aaaNormal },
                  { label: "AA 大字 (≥ 3.0)", pass: wcag.aaLarge },
                  { label: "AAA 大字 (≥ 4.5)", pass: wcag.aaaLarge },
                ].map((rule) => (
                  <div
                    key={rule.label}
                    className={`flex items-center justify-between rounded-lg border px-3 py-2 text-[12px] ${
                      rule.pass
                        ? "border-emerald-500/25 bg-emerald-500/8 text-emerald-700 dark:text-emerald-300"
                        : "border-rose-500/25 bg-rose-500/8 text-rose-700 dark:text-rose-300"
                    }`}
                  >
                    <span>{rule.label}</span>
                    {rule.pass ? (
                      <CheckCircle2 className="h-4 w-4" />
                    ) : (
                      <XCircle className="h-4 w-4" />
                    )}
                  </div>
                ))}
              </div>
            </SectionCard>

            <SectionCard title="实时排版可读性预览">
              <div
                className="flex min-h-[260px] flex-col justify-between rounded-xl border border-black/10 p-6 dark:border-white/10"
                style={{ backgroundColor: bgHex, color: fgHex }}
              >
                <div className="space-y-3">
                  <h3 className="text-[24px] font-bold tracking-tight">
                    大号标题文本 (24px Bold)
                  </h3>
                  <p className="text-[18px] font-semibold">
                    大字号标准示例 · Large Text (18.6px+ Bold)
                  </p>
                  <p className="text-[14px] leading-relaxed opacity-95">
                    普通正文可读性测试：好的配色不仅美观，更应该让文字在各种屏幕亮度和环境光下清晰易读。
                    The quick brown fox jumps over the lazy dog 0123456789.
                  </p>
                </div>
                <div className="mt-5 flex flex-wrap gap-2">
                  <span
                    className="rounded-lg border px-3 py-1.5 text-[12px] font-medium"
                    style={{ borderColor: fgHex }}
                  >
                    描边按钮示例
                  </span>
                  <span className="text-[12px] opacity-80 self-center">
                    小字标签 · Caption 12px
                  </span>
                </div>
              </div>
            </SectionCard>
          </div>
        )}
      </div>
    </ToolShell>
  );
}
