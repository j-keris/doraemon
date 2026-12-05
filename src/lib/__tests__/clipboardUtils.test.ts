import { describe, expect, it } from "vitest";
import {
  applyTextTransform,
  formatByteMetric,
  formatCardTimestamp,
  inferDisplayKind,
  parseColorString,
  previewTextTransform,
} from "@/lib/clipboardUtils";
import type { ClipboardItem } from "@/types/tools";

function makeItem(overrides: Partial<ClipboardItem>): ClipboardItem {
  return {
    id: "id-1",
    kind: "text",
    content: "",
    preview: "",
    hash: "h-1",
    pinned: false,
    charCount: 0,
    createdAt: 1_700_000_000_000,
    updatedAt: 1_700_000_000_000,
    ...overrides,
  };
}

describe("parseColorString & inferDisplayKind", () => {
  it("parses #RRGGBB, #RRGGBBAA, rgb/rgba, and hsl/hsla while rejecting short #RGB issue IDs", () => {
    expect(parseColorString("#417cdd")).toEqual({
      colorHex: "#417CDD",
      colorCss: "#417CDD",
      format: "hex",
    });
    expect(parseColorString("#417cdd80")?.format).toBe("hexa");
    expect(parseColorString("rgb(65, 124, 221)")?.colorHex).toBe("#417CDD");
    expect(parseColorString("rgba(255, 0, 0, 0.5)")?.colorHex).toBe("#FF000080");
    expect(parseColorString("hsl(0, 100%, 50%)")?.colorHex).toBe("#FF0000");
    expect(parseColorString("#123")).toBeNull();
    expect(parseColorString("rgb(300, 0, 0)")).toBeNull();
  });

  it("infers link, color, code, image, file, and plain text display kinds", () => {
    expect(inferDisplayKind(makeItem({ content: "https://example.com/docs" }))).toBe("link");
    expect(inferDisplayKind(makeItem({ content: "#4DAAA0" }))).toBe("color");
    expect(inferDisplayKind(makeItem({ kind: "code", content: "const a = 1;" }))).toBe("code");
    expect(inferDisplayKind(makeItem({ kind: "image" }))).toBe("image");
    expect(inferDisplayKind(makeItem({ kind: "file", content: "/tmp/a.png" }))).toBe("file");
    expect(inferDisplayKind(makeItem({ content: "hello world" }))).toBe("text");
  });
});

describe("formatCardTimestamp & formatByteMetric", () => {
  it("formats relative, today, yesterday, and calendar dates like devoo", () => {
    const base = new Date(2026, 11, 5, 22, 30, 0).getTime();
    expect(formatCardTimestamp(base - 5_000, base)).toBe("刚刚");
    expect(formatCardTimestamp(base - 45_000, base)).toBe("45秒前");
    expect(formatCardTimestamp(base - 12 * 60_000, base)).toBe("12分钟前");
    expect(formatCardTimestamp(new Date(2026, 11, 5, 9, 5, 0).getTime(), base)).toBe("今天 09:05");
    expect(formatCardTimestamp(new Date(2026, 11, 4, 18, 42, 0).getTime(), base)).toBe("昨天 18:42");
    expect(formatCardTimestamp(new Date(2026, 4, 1, 10, 0, 0).getTime(), base)).toBe("05月01日");
    expect(formatCardTimestamp(new Date(2025, 0, 2, 10, 0, 0).getTime(), base)).toBe("2025年01月02日");
  });

  it("formats byte sizes cleanly", () => {
    expect(formatByteMetric(0)).toBe("0 B");
    expect(formatByteMetric(512)).toBe("512 B");
    expect(formatByteMetric(1536)).toBe("1.5 KB");
    expect(formatByteMetric(24 * 1024)).toBe("24 KB");
    expect(formatByteMetric(2.5 * 1024 * 1024)).toBe("2.5 MB");
  });
});

describe("applyTextTransform & previewTextTransform", () => {
  it("runs core developer transforms and reports errors cleanly", () => {
    expect(applyTextTransform('{"a":1}', "json-pretty")).toBe('{\n  "a": 1\n}');
    expect(applyTextTransform('{\n  "a": 1\n}', "json-minify")).toBe('{"a":1}');
    const b64 = applyTextTransform("你好 Doraemon", "base64-encode");
    expect(applyTextTransform(b64, "base64-decode")).toBe("你好 Doraemon");
    expect(applyTextTransform("a b", "url-encode")).toBe("a%20b");
    expect(applyTextTransform("a%20b", "url-decode")).toBe("a b");
    expect(applyTextTransform("  hi  \n  there  ", "single-line")).toBe("hi there");
    expect(applyTextTransform("Abc", "uppercase")).toBe("ABC");
    expect(applyTextTransform("Abc", "lowercase")).toBe("abc");
    expect(previewTextTransform("{bad", "json-pretty").ok).toBe(false);
    expect(previewTextTransform("not-base64!", "base64-decode").ok).toBe(false);
  });
});
