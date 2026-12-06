import { describe, expect, it } from "vitest";
import {
  JsonlTranslationParser,
  buildTranslationBatches,
  clusterOcrBlocks,
  estimateBlockFontSize,
  resolveEffectiveTargetLang,
  sampleClusterColors,
  shouldSkipBlock,
} from "@/lib/screenTranslate";
import type { OcrBlock } from "@/types/tools";

describe("screenTranslate", () => {
  it("resolves auto target language across the page", () => {
    expect(resolveEffectiveTargetLang(["Settings", "Sign in to continue"], "auto")).toBe("zh-CN");
    expect(resolveEffectiveTargetLang(["系统偏好设置", "启用自动更新与云同步"], "auto")).toBe("en");
    // Japanese with kanji + kana should translate to Chinese, not English.
    expect(resolveEffectiveTargetLang(["設定を開く", "新しいファイルを作成する"], "auto")).toBe("zh-CN");
    expect(resolveEffectiveTargetLang(["系统设置"], "ja")).toBe("ja");
  });

  it("skips noise, urls, versions, and already-target blocks", () => {
    expect(shouldSkipBlock("12:45", "zh-CN", "auto")).toBe(true);
    expect(shouldSkipBlock("v2.14.0-beta.1", "zh-CN", "auto")).toBe(true);
    expect(shouldSkipBlock("https://example.com/docs", "zh-CN", "auto")).toBe(true);
    expect(shouldSkipBlock("打开 API 设置", "zh-CN", "auto")).toBe(true);
    expect(shouldSkipBlock("Open API settings", "zh-CN", "auto")).toBe(false);
    expect(shouldSkipBlock("GitHub", "en", "auto")).toBe(true);
    expect(shouldSkipBlock("Bonjour", "en", "en")).toBe(false);
  });

  it("splits distant horizontal columns while merging wrapped paragraph lines", () => {
    const blocks: OcrBlock[] = [
      // Left sidebar nav item
      { text: "Dashboard", x: 0.03, y: 0.1, width: 0.1, height: 0.03 },
      // Right main column heading (short)
      { text: "Overview", x: 0.3, y: 0.1, width: 0.11, height: 0.03 },
      // Right main column 2-line wrapped paragraph right under heading
      {
        text: "This guide explains how screen overlay transla-",
        x: 0.3,
        y: 0.145,
        width: 0.52,
        height: 0.03,
      },
      {
        text: "tion keeps your layout intact.",
        x: 0.3,
        y: 0.185,
        width: 0.36,
        height: 0.03,
      },
      // Bullet list item right below must stay separate
      { text: "• Supports multiple displays", x: 0.3, y: 0.225, width: 0.3, height: 0.03 },
    ];

    const { clusters, effectiveTarget } = clusterOcrBlocks(blocks, { aspectRatio: 16 / 9 });
    expect(effectiveTarget).toBe("zh-CN");
    expect(clusters.map((c) => c.text)).toEqual([
      "Dashboard",
      "Overview",
      "This guide explains how screen overlay translation keeps your layout intact.",
      "• Supports multiple displays",
    ]);
    expect(clusters[2].lineCount).toBe(2);
  });

  it("parses incremental JSONL chunks, ignores fences/unknown ids, and falls back on flush", () => {
    const parser = new JsonlTranslationParser([0, 1, 2]);
    expect(parser.push("```jsonl\n{\"id\":0,\"t\":\"仪表")).toEqual([]);
    expect(parser.push("盘\"}\n{\"id\":99,\"t\":\"ignored\"}\n")).toEqual([
      { id: 0, text: "仪表盘" },
    ]);
    expect(parser.push("{\"id\":1,\"translation\":\"概览\"},\n{\"id\":2,\"t\":\"完成\"}")).toEqual([
      { id: 1, text: "概览" },
    ]);
    expect(parser.flush()).toEqual([{ id: 2, text: "完成" }]);

    const arrayParser = new JsonlTranslationParser([0, 1]);
    arrayParser.push('```json\n[{"id":0,"t":"甲"},{"id":1,"t":"乙"}]\n```');
    expect(arrayParser.flush()).toEqual([
      { id: 0, text: "甲" },
      { id: 1, text: "乙" },
    ]);
    expect(arrayParser.getMissingIds()).toEqual([]);

    const partialParser = new JsonlTranslationParser([10, 11]);
    expect(partialParser.push('{"id":10,"t":"第一段"}\n')).toEqual([{ id: 10, text: "第一段" }]);
    expect(partialParser.flush()).toEqual([]);
    expect(partialParser.getMissingIds()).toEqual([11]);
  });

  it("splits active clusters into bounded batches excluding skipped blocks", () => {
    const { clusters } = clusterOcrBlocks([
      { text: "12345", x: 0.05, y: 0.05, width: 0.1, height: 0.03 },
      { text: "First item", x: 0.05, y: 0.2, width: 0.2, height: 0.03 },
      { text: "Second item", x: 0.05, y: 0.35, width: 0.2, height: 0.03 },
      { text: "Third item", x: 0.05, y: 0.5, width: 0.2, height: 0.03 },
    ]);
    const batches = buildTranslationBatches(clusters, 2, 5000);
    expect(batches).toHaveLength(2);
    expect(batches[0].map((c) => c.text)).toEqual(["First item", "Second item"]);
    expect(batches[1].map((c) => c.text)).toEqual(["Third item"]);
  });

  it("samples median perimeter background and adapts text contrast", () => {
    const w = 10;
    const h = 10;
    const dark = new Uint8ClampedArray(w * h * 4);
    for (let i = 0; i < w * h; i++) {
      dark[i * 4] = 24;
      dark[i * 4 + 1] = 28;
      dark[i * 4 + 2] = 36;
      dark[i * 4 + 3] = 255;
    }
    const res = sampleClusterColors(dark, w, h, { x: 0.3, y: 0.3, width: 0.4, height: 0.4 });
    expect(res.isDark).toBe(true);
    expect(res.bg).toBe("rgba(24, 28, 36, 0.96)");
    expect(res.fg).toBe("#F5F5F2");
  });

  it("shrinks font size for long translations and flags overflow at minimum size", () => {
    const short = estimateBlockFontSize({
      text: "设置",
      boxWidthPx: 120,
      boxHeightPx: 28,
      avgLineHeightPx: 20,
      lineCount: 1,
    });
    expect(short.overflows).toBe(false);
    expect(short.fontSize).toBeGreaterThanOrEqual(14);

    const cramped = estimateBlockFontSize({
      text: "这是一段非常非常长而且明显放不进很小按钮框里面的测试译文内容用于验证溢出标记",
      boxWidthPx: 60,
      boxHeightPx: 18,
      avgLineHeightPx: 14,
      lineCount: 1,
    });
    expect(cramped.fontSize).toBe(10);
    expect(cramped.overflows).toBe(true);
  });
});
