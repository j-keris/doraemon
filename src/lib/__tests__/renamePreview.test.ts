import { describe, expect, it } from "vitest";
import {
  DEFAULT_RENAME_RULE,
  computeRenamePreview,
  pathToFileEntry,
  transformCase,
  type RenameRule,
} from "@/lib/renamePreview";
import type { FileEntryInfo } from "@/types/tools";

function makeEntry(name: string, dir = "/tmp/photos"): FileEntryInfo {
  const sep = dir.includes("\\") ? "\\" : "/";
  const full = dir.endsWith(sep) ? `${dir}${name}` : `${dir}${sep}${name}`;
  return pathToFileEntry(full, 1024);
}

function withRule(partial: Partial<RenameRule>): RenameRule {
  return { ...DEFAULT_RENAME_RULE, ...partial };
}

describe("computeRenamePreview", () => {
  it("applies prefix and suffix while preserving extension", () => {
    const entries = [makeEntry("sunset.jpg"), makeEntry("README")];
    const result = computeRenamePreview(
      entries,
      withRule({ prefix: "2026_", suffix: "_final" }),
    );
    expect(result.regexError).toBeNull();
    expect(result.changedCount).toBe(2);
    expect(result.conflictCount).toBe(0);
    expect(result.rows[0].newName).toBe("2026_sunset_final.jpg");
    expect(result.rows[0].newPath).toBe("/tmp/photos/2026_sunset_final.jpg");
    expect(result.rows[1].newName).toBe("2026_README_final");
  });

  it("supports literal find/replace without interpreting $1 capture syntax", () => {
    const entries = [makeEntry("foo_foo_bar.txt")];
    const firstOnly = computeRenamePreview(
      entries,
      withRule({ find: "FOO", replace: "$1", useRegex: false, caseSensitive: false, replaceAll: false }),
    );
    expect(firstOnly.rows[0].newName).toBe("$1_foo_bar.txt");

    const caseSensitive = computeRenamePreview(
      entries,
      withRule({ find: "FOO", replace: "baz", useRegex: false, caseSensitive: true, replaceAll: true }),
    );
    expect(caseSensitive.rows[0].newName).toBe("foo_foo_bar.txt");
    expect(caseSensitive.rows[0].changed).toBe(false);
  });

  it("supports regex capture group replacement ($1, $2)", () => {
    const entries = [
      makeEntry("IMG_20260501_tokyo.png"),
      makeEntry("IMG_20260502_kyoto.png"),
    ];
    const result = computeRenamePreview(
      entries,
      withRule({
        find: "^IMG_(\\d{4})(\\d{2})(\\d{2})_(.+)$",
        replace: "$1-$2-$3-$4",
        useRegex: true,
        caseSensitive: true,
      }),
    );
    expect(result.errorCount).toBe(0);
    expect(result.rows[0].newName).toBe("2026-05-01-tokyo.png");
    expect(result.rows[1].newName).toBe("2026-05-02-kyoto.png");
  });

  it("supports sequential numbering in prefix, suffix, and replace modes with padding", () => {
    const entries = [makeEntry("a.jpg"), makeEntry("b.jpg"), makeEntry("c.jpg")];

    const prefixRes = computeRenamePreview(
      entries,
      withRule({
        seqEnabled: true,
        seqMode: "prefix",
        seqStart: 1,
        seqStep: 1,
        seqPad: 3,
        seqSeparator: "-",
      }),
    );
    expect(prefixRes.rows.map((r) => r.newName)).toEqual([
      "001-a.jpg",
      "002-b.jpg",
      "003-c.jpg",
    ]);

    const suffixRes = computeRenamePreview(
      entries,
      withRule({
        seqEnabled: true,
        seqMode: "suffix",
        seqStart: 10,
        seqStep: 5,
        seqPad: 4,
        seqSeparator: "_",
      }),
    );
    expect(suffixRes.rows.map((r) => r.newName)).toEqual([
      "a_0010.jpg",
      "b_0015.jpg",
      "c_0020.jpg",
    ]);

    const replaceRes = computeRenamePreview(
      entries,
      withRule({
        prefix: "trip_",
        suffix: "_hd",
        seqEnabled: true,
        seqMode: "replace",
        seqStart: 1,
        seqStep: 1,
        seqPad: 2,
      }),
    );
    expect(replaceRes.rows.map((r) => r.newName)).toEqual([
      "trip_01_hd.jpg",
      "trip_02_hd.jpg",
      "trip_03_hd.jpg",
    ]);
  });

  it("transforms filename casing across all case modes", () => {
    expect(transformCase("myAwesomeFile", "lower")).toBe("myawesomefile");
    expect(transformCase("myAwesomeFile", "upper")).toBe("MYAWESOMEFILE");
    expect(transformCase("hello_world-file name", "title")).toBe("Hello_World-File Name");
    expect(transformCase("XMLHttpRequest_File 01", "kebab")).toBe("xml-http-request-file-01");
    expect(transformCase("myComponent-v2 Name", "snake")).toBe("my_component_v2_name");

    const res = computeRenamePreview(
      [makeEntry("MyVacation Photo.JPG")],
      withRule({ caseMode: "kebab", extOverride: ".webp" }),
    );
    expect(res.rows[0].newName).toBe("my-vacation-photo.webp");
  });

  it("detects duplicate target collisions including unchanged files and case-folded names", () => {
    const entries = [makeEntry("alpha.txt"), makeEntry("beta.txt"), makeEntry("gamma.txt")];
    const directCollision = computeRenamePreview(
      entries,
      withRule({ find: "alpha", replace: "beta" }),
    );
    expect(directCollision.conflictCount).toBe(2);
    expect(directCollision.rows[0].conflict).toBe(true);
    expect(directCollision.rows[1].conflict).toBe(true);
    expect(directCollision.rows[2].conflict).toBe(false);

    // Single-file case-only rename should NOT trigger a self-collision
    const singleCaseRename = computeRenamePreview(
      [makeEntry("logo.png")],
      withRule({ caseMode: "upper" }),
    );
    expect(singleCaseRename.conflictCount).toBe(0);
    expect(singleCaseRename.rows[0].changed).toBe(true);
    expect(singleCaseRename.rows[0].newName).toBe("LOGO.png");

    // Two distinct files folding to the same case-insensitive name DO conflict
    const caseFoldCollision = computeRenamePreview(
      [makeEntry("icon.png"), makeEntry("other.png")],
      withRule({ find: "other", replace: "ICON" }),
    );
    expect(caseFoldCollision.conflictCount).toBe(2);
  });

  it("flags invalid filename characters and empty names", () => {
    const slashRes = computeRenamePreview(
      [makeEntry("report.pdf")],
      withRule({ prefix: "sub/dir_" }),
    );
    expect(slashRes.errorCount).toBe(1);
    expect(slashRes.rows[0].error).toContain("非法字符");

    const backslashRes = computeRenamePreview(
      [makeEntry("report.pdf")],
      withRule({ suffix: "\\bad" }),
    );
    expect(backslashRes.errorCount).toBe(1);

    const nullByteRes = computeRenamePreview(
      [makeEntry("report.pdf")],
      withRule({ prefix: "a\0b" }),
    );
    expect(nullByteRes.errorCount).toBe(1);

    const emptyStemRes = computeRenamePreview(
      [makeEntry("only.txt")],
      withRule({ find: "only", replace: "" }),
    );
    expect(emptyStemRes.errorCount).toBe(1);
    expect(emptyStemRes.rows[0].error).toContain("不能为空");
  });

  it("flags target filenames exceeding 255 UTF-8 bytes", () => {
    // 85 CJK chars = 255 UTF-8 bytes (exact limit, extensionless)
    const okCjk = computeRenamePreview(
      [makeEntry("a")],
      withRule({ find: "a", replace: "测".repeat(85) }),
    );
    expect(okCjk.errorCount).toBe(0);

    // 86 CJK chars = 258 UTF-8 bytes (> 255)
    const overCjk = computeRenamePreview(
      [makeEntry("a")],
      withRule({ find: "a", replace: "测".repeat(86) }),
    );
    expect(overCjk.errorCount).toBe(1);
    expect(overCjk.rows[0].error).toBe("文件名超过 255 字节上限");

    // 251 ASCII stem + ".txt" (4 bytes) = 255 OK; 252 + ".txt" = 256 rejected
    const okAscii = computeRenamePreview(
      [makeEntry("x.txt")],
      withRule({ find: "x", replace: "a".repeat(251) }),
    );
    expect(okAscii.errorCount).toBe(0);

    const overAscii = computeRenamePreview(
      [makeEntry("x.txt")],
      withRule({ find: "x", replace: "a".repeat(252) }),
    );
    expect(overAscii.errorCount).toBe(1);
    expect(overAscii.rows[0].error).toBe("文件名超过 255 字节上限");
  });

  it("handles invalid regex syntax gracefully without throwing", () => {
    const entries = [makeEntry("a.txt"), makeEntry("b.txt")];
    const result = computeRenamePreview(
      entries,
      withRule({ find: "([unclosed", replace: "x", useRegex: true }),
    );
    expect(result.regexError).toBeTruthy();
    expect(result.changedCount).toBe(0);
    expect(result.errorCount).toBe(2);
    expect(result.rows[0].newName).toBe("a.txt");
    expect(result.rows[0].error).toContain("正则表达式无效");
  });

  it("preserves Windows backslash paths and handles dotfiles", () => {
    const winEntry = pathToFileEntry("C:\\Users\\demo\\photo.jpg", 2048);
    expect(winEntry.dir).toBe("C:\\Users\\demo");
    expect(winEntry.stem).toBe("photo");
    expect(winEntry.ext).toBe("jpg");

    const res = computeRenamePreview([winEntry], withRule({ prefix: "new_" }));
    expect(res.rows[0].newPath).toBe("C:\\Users\\demo\\new_photo.jpg");

    const dotfile = pathToFileEntry("/tmp/.gitignore");
    expect(dotfile.stem).toBe(".gitignore");
    expect(dotfile.ext).toBe("");
  });
});
