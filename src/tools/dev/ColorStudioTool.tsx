import React, { useEffect, useMemo, useState } from "react";
import { ArrowLeftRight, CheckCircle2, Plus, Trash2, XCircle } from "lucide-react";
import { Badge, Button, CopyButton, SectionCard, SegmentedControl, ToolShell } from "@/components/ui";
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

  const swatchTextColor = useMemo(() => bestTextColor(hex), [hex]);

  const harmonies = useMemo(
    () => (subTab === "palette" ? generateHarmonies(hex) : null),
    [subTab, hex],
  );

  const shadesCssSnippet = useMemo(
    () =>
      harmonies
        ? `:root {\n${harmonies.shades.map((s) => `  --color-primary-${s.stop}: ${s.hex};`).join("\n")}\n}`
        : "",
    [harmonies],
  );

  const gradientCss = useMemo(() => {
    if (subTab !== "gradient") return "";
    const sorted = [...gradStops].sort((a, b) => a.position - b.position);
    const stopStr = sorted.map((s) => `${s.color} ${s.position}%`).join(", ");
    return gradType === "linear"
      ? `linear-gradient(${gradAngle}deg, ${stopStr})`
      : `radial-gradient(circle, ${stopStr})`;
  }, [subTab, gradType, gradAngle, gradStops]);

  const fgPickerHex = useMemo(() => {
    const parsed = parseColor(fgHex);
    return parsed ? rgbaToHex(parsed) : "#FFFFFF";
  }, [fgHex]);

  const bgPickerHex = useMemo(() => {
    const parsed = parseColor(bgHex);
    return parsed ? rgbaToHex(parsed) : "#0071E3";
  }, [bgHex]);

  const wcag = useMemo(
    () => (subTab === "contrast" ? evaluateWcagContrast(fgHex, bgHex) : null),
    [subTab, fgHex, bgHex],
  );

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
      fullHeight
    >
      <div className="grid h-full min-h-0 grid-cols-1 gap-4 md:grid-cols-[340px_minmax(0,1fr)]">
        {/* Left: Full-height color picker + 6 editable formats */}
        <SectionCard
          title="取色器与格式换算"
          className="flex h-full min-h-0 flex-col"
          bodyClassName="min-h-0 flex-1 space-y-3.5 overflow-y-auto"
        >
          {/* Color swatch & native picker */}
          <div className="space-y-2.5">
            <label className="bg-checkerboard relative block h-28 w-full cursor-pointer overflow-hidden rounded-xl border border-[var(--border-color)] shadow-inner">
              <div
                className="flex h-full w-full items-end justify-between p-2.5"
                style={{
                  backgroundColor: `rgba(${rgba.r}, ${rgba.g}, ${rgba.b}, ${rgba.a})`,
                  color: swatchTextColor,
                }}
              >
                <span className="font-mono text-[13px] font-semibold drop-shadow-xs">
                  {rgba.a < 0.999 ? hexa : hex}
                </span>
                <span className="rounded-md bg-black/25 px-1.5 py-0.5 text-[10px] text-white backdrop-blur-xs">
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

          {/* 6 Editable format rows */}
          <div className="space-y-2">
            {formatCards.map((card) => {
              const isDrafting = card.key in drafts;
              const displayVal = isDrafting ? drafts[card.key] : formatted[card.key];
              const invalid = isDrafting && parseColor(displayVal) === null;
              return (
                <div
                  key={card.key}
                  className={`rounded-lg border px-3 py-2 transition-[border-color,box-shadow,background-color] duration-150 ${
                    invalid
                      ? "border-rose-500/60 bg-rose-500/8"
                      : "border-[var(--border-subtle)] bg-[var(--bg-subtle)] hover:border-[var(--border-color)] focus-within:border-[var(--accent)] focus-within:bg-[var(--bg-surface)] focus-within:shadow-[0_0_0_3px_var(--accent-soft)]"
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
        </SectionCard>

        {/* Right: Full-height studio workspace (Palette / Gradient / Contrast) */}
        <div className="flex h-full min-h-0 flex-col gap-3">
          <div className="shrink-0">
            <SegmentedControl<StudioTab>
              size="sm"
              value={subTab}
              onChange={setSubTab}
              ariaLabel="颜色工作台功能"
              options={[
                { value: "palette", label: "调色板与色阶" },
                { value: "gradient", label: "CSS 渐变生成器" },
                { value: "contrast", label: "WCAG 对比度检测" },
              ]}
            />
          </div>

          <div className="min-h-0 flex-1 overflow-y-auto pr-0.5">
            {/* Tab 1: Palette & 50..900 Shades */}
            {subTab === "palette" && harmonies && (
              <div className="space-y-3.5">
                <SectionCard
                  title="OKLCH 感知均匀色阶 (50–900 · 点击复制 HEX，双击设为当前色)"
                  extra={<CopyButton text={shadesCssSnippet} label="复制 CSS 变量" size="xs" />}
                >
                  <div className="grid grid-cols-5 gap-2 xl:grid-cols-10">
                    {harmonies.shades.map((s) => {
                      const txt = bestTextColor(s.hex);
                      return (
                        <button
                          key={s.stop}
                          type="button"
                          onClick={() => void copySwatch(s.hex)}
                          onDoubleClick={() => pickHex(s.hex)}
                          title={`${s.stop}: ${s.hex}（单击复制 / 双击选中）`}
                          className="group flex h-20 cursor-pointer flex-col items-center justify-between rounded-xl border border-black/10 p-2 transition hover:-translate-y-0.5 hover:shadow-md dark:border-white/10"
                          style={{ backgroundColor: s.hex, color: txt }}
                        >
                          <span className="font-mono text-[11px] font-semibold">{s.stop}</span>
                          <span className="font-mono text-[9.5px] opacity-85">{s.hex}</span>
                        </button>
                      );
                    })}
                  </div>
                </SectionCard>

                <div className="grid grid-cols-1 gap-3.5 lg:grid-cols-2">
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
                            className="flex flex-1 cursor-pointer items-end justify-center p-2 font-mono text-[11px] font-medium transition hover:flex-[1.35]"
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
              <div className="grid min-h-full grid-cols-1 gap-3.5 xl:grid-cols-5">
                <SectionCard title="渐变配置" className="xl:col-span-2">
                  <div className="space-y-4">
                    <div className="flex items-center gap-2">
                      <SegmentedControl<"linear" | "radial">
                        size="sm"
                        value={gradType}
                        onChange={setGradType}
                        ariaLabel="渐变类型"
                        options={[
                          { value: "linear", label: "线性 Linear" },
                          { value: "radial", label: "径向 Radial" },
                        ]}
                      />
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
                              className={`flex-1 cursor-pointer rounded-full border py-1 font-mono text-[11px] font-medium transition ${
                                gradAngle === deg
                                  ? "border-transparent bg-[var(--cta-bg)] text-[var(--cta-fg)] [box-shadow:var(--cta-shadow)]"
                                  : "border-[var(--border-color)] bg-[var(--bg-subtle)] text-[var(--text-secondary)] hover:border-[var(--accent)] hover:text-[var(--text-primary)]"
                              }`}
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
                          <div
                            key={stop.id}
                            className="flex items-center gap-2 rounded-lg border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-1.5"
                          >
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
                              className="h-8 w-8 shrink-0 cursor-pointer rounded-lg border border-[var(--border-color)] bg-transparent p-0.5"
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
                              className="h-8 w-24 rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2 font-mono text-[11.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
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
                              className="inline-flex h-7 w-7 cursor-pointer items-center justify-center rounded-full text-[var(--text-muted)] transition hover:bg-[var(--bg-hover)] hover:text-rose-500 disabled:cursor-not-allowed disabled:opacity-30"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        ))}
                      </div>
                    </div>

                    <div className="border-t border-[var(--border-subtle)] pt-3">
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
                            className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-color)] bg-[var(--bg-subtle)] px-3 py-1 text-[11.5px] text-[var(--text-secondary)] transition hover:border-[var(--accent)] hover:bg-[var(--bg-surface)] hover:text-[var(--text-primary)]"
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
                  className="flex flex-col xl:col-span-3"
                  bodyClassName="flex flex-1 flex-col gap-3"
                  extra={<CopyButton text={`background: ${gradientCss};`} label="复制 CSS" size="xs" />}
                >
                  <div
                    className="min-h-[220px] w-full flex-1 rounded-xl border border-black/10 shadow-inner dark:border-white/10"
                    style={{ background: gradientCss }}
                  />
                  <pre className="shrink-0 overflow-x-auto rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3 font-mono text-[12px] text-[var(--text-primary)]">
                    {`background: ${gradientCss};`}
                  </pre>
                </SectionCard>
              </div>
            )}

            {/* Tab 3: WCAG Contrast Checker */}
            {subTab === "contrast" && wcag && (
              <div className="grid min-h-full grid-cols-1 gap-3.5 xl:grid-cols-2">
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
                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <span>文字前景色</span>
                        <button
                          type="button"
                          onClick={() => setFgHex(hex)}
                          className="cursor-pointer text-[var(--accent)] hover:underline"
                        >
                          用当前色
                        </button>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          value={fgPickerHex}
                          onChange={(e) => setFgHex(e.target.value.toUpperCase())}
                          className="h-9 w-9 shrink-0 cursor-pointer rounded-lg border border-[var(--border-color)] bg-transparent p-0.5"
                        />
                        <input
                          type="text"
                          value={fgHex}
                          onChange={(e) => setFgHex(e.target.value)}
                          className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    </div>

                    <div className="rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-3">
                      <div className="mb-1.5 flex items-center justify-between text-[11px] text-[var(--text-muted)]">
                        <span>背景色</span>
                        <button
                          type="button"
                          onClick={() => setBgHex(hex)}
                          className="cursor-pointer text-[var(--accent)] hover:underline"
                        >
                          用当前色
                        </button>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="color"
                          value={bgPickerHex}
                          onChange={(e) => setBgHex(e.target.value.toUpperCase())}
                          className="h-9 w-9 shrink-0 cursor-pointer rounded-lg border border-[var(--border-color)] bg-transparent p-0.5"
                        />
                        <input
                          type="text"
                          value={bgHex}
                          onChange={(e) => setBgHex(e.target.value)}
                          className="h-9 w-full rounded-lg border border-[var(--border-color)] bg-[var(--bg-surface)] px-2.5 font-mono text-[12.5px] text-[var(--text-primary)] outline-none focus:border-[var(--accent)]"
                        />
                      </div>
                    </div>
                  </div>

                  <div className="mt-4 flex items-center justify-between rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-4 py-3">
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

                <SectionCard
                  title="实时排版可读性预览"
                  className="flex flex-col"
                  bodyClassName="flex flex-1 flex-col"
                >
                  <div
                    className="flex min-h-[240px] flex-1 flex-col justify-between rounded-xl border border-black/10 p-6 dark:border-white/10"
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
                      <span className="self-center text-[12px] opacity-80">
                        小字标签 · Caption 12px
                      </span>
                    </div>
                  </div>
                </SectionCard>
              </div>
            )}
          </div>
        </div>
      </div>
    </ToolShell>
  );
}
