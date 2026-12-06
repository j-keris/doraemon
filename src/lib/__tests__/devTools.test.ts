import { describe, expect, it } from "vitest";
import {
  base64ToUtf8,
  calcPasswordEntropyBits,
  convertRadixBigInt,
  decodeJwt,
  generateNanoId,
  generateSecurePassword,
  generateUlid,
  generateUuidV4,
  generateUuidV7,
  groupRadixString,
  htmlEntitiesDecode,
  htmlEntitiesEncode,
  jsonToTypeScript,
  parseJsonWithLocation,
  queryJsonPath,
  sortJsonKeysDeep,
  unicodeEscape,
  unicodeUnescape,
  utf8ToBase64,
  verifyJwtHs256,
} from "@/lib/devUtils";
import { describeCronZh, getNextCronRuns, parseCron } from "@/lib/cronUtils";
import {
  cmykToRgba,
  contrastRatio,
  evaluateWcagContrast,
  generateHarmonies,
  hexToRgba,
  hslToRgba,
  hsvToRgba,
  oklchToRgba,
  parseColor,
  relativeLuminance,
  rgbaToCmyk,
  rgbaToHex,
  rgbaToHsl,
  rgbaToHsv,
  rgbaToOklch,
} from "@/lib/colorUtils";

async function signHs256Jwt(
  header: Record<string, unknown>,
  payload: Record<string, unknown>,
  secret: string,
): Promise<string> {
  const h = utf8ToBase64(JSON.stringify(header), true);
  const p = utf8ToBase64(JSON.stringify(payload), true);
  const enc = new TextEncoder();
  const key = await globalThis.crypto.subtle.importKey(
    "raw",
    enc.encode(secret),
    { name: "HMAC", hash: "SHA-256" },
    false,
    ["sign"],
  );
  const sigBuf = await globalThis.crypto.subtle.sign("HMAC", key, enc.encode(`${h}.${p}`));
  const sigBytes = new Uint8Array(sigBuf);
  let bin = "";
  for (const b of sigBytes) bin += String.fromCharCode(b);
  const sig = btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
  return `${h}.${p}.${sig}`;
}

describe("devUtils - JSON helpers", () => {
  it("parses valid JSON and locates syntax errors", () => {
    const ok = parseJsonWithLocation('{"a": 1, "b": [true, null]}');
    expect(ok.ok).toBe(true);
    if (ok.ok) expect(ok.value).toEqual({ a: 1, b: [true, null] });

    const empty = parseJsonWithLocation("   ");
    expect(empty.ok).toBe(false);

    const bad = parseJsonWithLocation('{\n  "a": 1,\n  "b": }\n');
    expect(bad.ok).toBe(false);
    if (!bad.ok) {
      expect(bad.error).toContain("JSON");
      if (bad.line !== undefined) expect(bad.line).toBe(3);
    }
  });

  it("deeply sorts JSON object keys while keeping array order", () => {
    const input = {
      z: 1,
      a: [{ c: 3, b: 2 }, { y: 9, x: 8 }],
      m: { d: 4, a: 1 },
    };
    const sorted = sortJsonKeysDeep(input) as typeof input;
    expect(Object.keys(sorted)).toEqual(["a", "m", "z"]);
    expect(Object.keys(sorted.m)).toEqual(["a", "d"]);
    expect(Object.keys(sorted.a[0])).toEqual(["b", "c"]);
    expect(sorted.a[0]).toEqual({ b: 2, c: 3 });
    expect(sorted.a[1]).toEqual({ x: 8, y: 9 });
  });

  it("preserves literal __proto__ keys without mutating prototypes in sortJsonKeysDeep", () => {
    const parsed = JSON.parse('{"z":1,"__proto__":{"b":2,"a":1},"a":0,"nested":{"__proto__":42,"k":true}}');
    const sorted = sortJsonKeysDeep(parsed) as Record<string, unknown>;
    expect(Object.getPrototypeOf(sorted)).toBe(Object.prototype);
    expect(Object.keys(sorted)).toEqual(["__proto__", "a", "nested", "z"]);
    expect(JSON.stringify(sorted)).toBe(
      '{"__proto__":{"a":1,"b":2},"a":0,"nested":{"__proto__":42,"k":true},"z":1}',
    );
  });

  it("rejects circular references in sortJsonKeysDeep while keeping shared acyclic refs", () => {
    const shared = { z: 1, a: 2 };
    const dag = { second: shared, first: shared };
    const sorted = sortJsonKeysDeep(dag) as { first: Record<string, number>; second: Record<string, number> };
    expect(Object.keys(sorted)).toEqual(["first", "second"]);
    expect(Object.keys(sorted.first)).toEqual(["a", "z"]);
    expect(Object.keys(sorted.second)).toEqual(["a", "z"]);

    const cyclicObj: Record<string, unknown> = { name: "node" };
    cyclicObj.self = cyclicObj;
    expect(() => sortJsonKeysDeep(cyclicObj)).toThrow(/循环引用/);

    const cyclicArr: unknown[] = [1];
    cyclicArr.push(cyclicArr);
    expect(() => sortJsonKeysDeep(cyclicArr)).toThrow(/循环引用/);
  });

  it("handles circular and shared acyclic references safely in jsonToTypeScript", () => {
    const shared = { id: 1, label: "ok" };
    const dagTs = jsonToTypeScript({ left: shared, right: shared }, "Pair");
    expect(dagTs).toContain("left: Left;");
    expect(dagTs).toContain("right: Left;");
    expect(dagTs).not.toContain("unknown");

    const cyclicNode: Record<string, unknown> = { id: 1 };
    cyclicNode.self = cyclicNode;
    const cyclicTs = jsonToTypeScript({ root: cyclicNode }, "Tree");
    expect(cyclicTs).toContain("id: number;");
    expect(cyclicTs).toContain("self: unknown;");

    const cyclicArr: unknown[] = [1];
    cyclicArr.push(cyclicArr);
    const arrTs = jsonToTypeScript({ items: cyclicArr }, "List");
    expect(arrTs).toContain("items:");
    expect(arrTs).toContain("unknown[]");
  });

  it("generates TypeScript interfaces with optional keys, unions, and nested objects", () => {
    const sample = {
      request_id: "abc",
      "content-type": "application/json",
      mixed: [1, "two", null],
      users: [
        { id: 1, name: "Alice", profile: { bio: "hi" } },
        { id: 2, name: "Bob", nickname: "bobby", profile: { bio: "yo", age: 30 } },
      ],
    };
    const ts = jsonToTypeScript(sample, "api_response");
    expect(ts).toContain("export interface ApiResponse");
    expect(ts).toContain('"content-type": string;');
    expect(ts).toContain("mixed: (number | string | null)[];");
    expect(ts).toContain("users: User[];");
    expect(ts).toContain("export interface User");
    expect(ts).toContain("nickname?: string;");
    expect(ts).toContain("export interface Profile");
    expect(ts).toContain("age?: number;");
  });

  it("supports safe JSONPath queries including wildcards, brackets, and length", () => {
    const data = {
      users: [
        { id: 10, name: "Alice", tags: ["admin", "dev"] },
        { id: 20, name: "Bob", tags: ["ops"] },
      ],
      "weird.key": { ok: true },
    };

    expect(queryJsonPath(data, "$.users[0].name")).toEqual({
      ok: true,
      value: "Alice",
      found: true,
      isMulti: false,
    });
    expect(queryJsonPath(data, "users.*.id")).toEqual({
      ok: true,
      value: [10, 20],
      found: true,
      isMulti: true,
    });
    expect(queryJsonPath(data, "$.users[-1].name")).toEqual({
      ok: true,
      value: "Bob",
      found: true,
      isMulti: false,
    });
    expect(queryJsonPath(data, "users.length")).toEqual({
      ok: true,
      value: 2,
      found: true,
      isMulti: false,
    });
    expect(queryJsonPath(data, "$['weird.key'].ok")).toEqual({
      ok: true,
      value: true,
      found: true,
      isMulti: false,
    });
    expect(queryJsonPath(data, "$.missing.field")).toEqual({
      ok: true,
      value: undefined,
      found: false,
      isMulti: false,
    });
    expect(queryJsonPath(data, "$.users[0").ok).toBe(false);
  });
});

describe("devUtils - Codecs & JWT", () => {
  it("roundtrips UTF-8 Base64 including CJK, emoji, and URL-safe mode", () => {
    const text = "你好 Doraemon! 🚀 Subjects?_d=1+2/3==";
    const std = utf8ToBase64(text);
    expect(base64ToUtf8(std)).toBe(text);

    const urlSafe = utf8ToBase64(text, true);
    expect(urlSafe).not.toMatch(/[+/=]/);
    expect(base64ToUtf8(urlSafe)).toBe(text);

    expect(() => base64ToUtf8("!!!not-base64!!!")).toThrow();
  });

  it("escapes and unescapes Unicode including surrogate pairs and brace syntax", () => {
    const text = "中文 Hello 🎉";
    const escaped = unicodeEscape(text);
    expect(escaped).toContain("\\u4e2d\\u6587");
    expect(unicodeUnescape(escaped)).toBe(text);
    expect(unicodeUnescape("\\u{1F680}")).toBe("🚀");
  });

  it("encodes and decodes HTML entities safely", () => {
    const raw = `<div class="x" data-a='1'>A & B</div>`;
    const enc = htmlEntitiesEncode(raw);
    expect(enc).toBe("&lt;div class=&quot;x&quot; data-a=&#39;1&#39;&gt;A &amp; B&lt;/div&gt;");
    expect(htmlEntitiesDecode(enc)).toBe(raw);
    expect(htmlEntitiesDecode("&copy; &#65; &#x1F600; &#x9999999;")).toBe("© A 😀 &#x9999999;");
    expect(htmlEntitiesDecode("&constructor; &toString; &valueOf;")).toBe(
      "&constructor; &toString; &valueOf;",
    );
  });

  it("decodes JWT claims and verifies HS256 signature via Web Crypto", async () => {
    const nowSec = Math.floor(Date.now() / 1000);
    const secret = "super-secret-key-2026";
    const token = await signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      { sub: "user_42", name: "哆啦A梦", iat: nowSec - 60, exp: nowSec + 3600 },
      secret,
    );

    const decoded = decodeJwt(`Bearer ${token}`);
    expect(decoded.ok).toBe(true);
    if (decoded.ok) {
      expect(decoded.alg).toBe("HS256");
      expect(decoded.payload.name).toBe("哆啦A梦");
      expect(decoded.isExpired).toBe(false);
    }

    expect((await verifyJwtHs256(token, secret)).valid).toBe(true);
    expect((await verifyJwtHs256(token, "wrong-secret")).valid).toBe(false);

    const expiredToken = await signHs256Jwt(
      { alg: "HS256", typ: "JWT" },
      { sub: "old", exp: nowSec - 10 },
      secret,
    );
    const expDecoded = decodeJwt(expiredToken);
    expect(expDecoded.ok && expDecoded.isExpired).toBe(true);

    const rsToken = `${utf8ToBase64('{"alg":"RS256"}', true)}.${utf8ToBase64('{"sub":"1"}', true)}.sig`;
    const rsVerify = await verifyJwtHs256(rsToken, secret);
    expect(rsVerify.valid).toBe(false);
    expect(rsVerify.error).toContain("RS256");
  });
});

describe("devUtils - IDs, Passwords & BigInt Radix", () => {
  it("generates valid UUID v4 and monotonic RFC 9562 UUID v7", () => {
    const v4 = generateUuidV4();
    expect(v4).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);

    const list = Array.from({ length: 20 }, () => generateUuidV7());
    for (const id of list) {
      expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
    }
    for (let i = 1; i < list.length; i += 1) {
      expect(list[i] > list[i - 1]).toBe(true);
    }
  });

  it("generates 26-char Crockford Base32 ULID and custom NanoID", () => {
    const u1 = generateUlid();
    const u2 = generateUlid();
    expect(u1).toHaveLength(26);
    expect(u1).toMatch(/^[0-9A-HJKMNP-TV-Z]{26}$/);
    expect(u2 > u1).toBe(true);

    const nano = generateNanoId(12, "abc123");
    expect(nano).toHaveLength(12);
    expect(nano).toMatch(/^[abc123]{12}$/);
  });

  it("generates secure password honoring ambiguous exclusion and computes entropy", () => {
    const pwd = generateSecurePassword({
      length: 32,
      uppercase: true,
      lowercase: true,
      numbers: true,
      symbols: true,
      excludeAmbiguous: true,
    });
    expect(pwd).toHaveLength(32);
    expect(pwd).not.toMatch(/[0O1lI]/);
    expect(Math.round(calcPasswordEntropyBits(16, 64))).toBe(96);
  });

  it("converts arbitrary-precision BigInt (>64-bit), negatives, and prefixes across bases 2..36", () => {
    const r1 = convertRadixBigInt("0xFF", 16, 2);
    expect(r1.ok && r1.value).toBe("11111111");

    const r2 = convertRadixBigInt("-0b1010_0101", 2, 10);
    expect(r2.ok && r2.value).toBe("-165");

    const r3 = convertRadixBigInt("0o755", 8, 10);
    expect(r3.ok && r3.value).toBe("493");

    // 128-bit max unsigned integer: 2^128 - 1
    const u128Hex = "FFFFFFFFFFFFFFFFFFFFFFFFFFFFFFFF";
    const u128Dec = "340282366920938463463374607431768211455";
    const big = convertRadixBigInt(u128Hex, 16, 10);
    expect(big.ok).toBe(true);
    if (big.ok) {
      expect(big.value).toBe(u128Dec);
      expect(big.bitLength).toBe(128);
    }

    // Do NOT strip 0x when parsing base 36 ('0x' = 33 in base 36)
    const b36 = convertRadixBigInt("0x", 36, 10);
    expect(b36.ok && b36.value).toBe("33");

    expect(convertRadixBigInt("129", 8, 10).ok).toBe(false);
    expect(groupRadixString("111100001010", 4)).toBe("1111 0000 1010");
  });
});

describe("cronUtils", () => {
  it("parses 5-field and 6-field expressions, month/dow names, and Sunday as 0 or 7", () => {
    const p1 = parseCron("30 9 * JAN,JUN MON-FRI");
    expect(p1.valid).toBe(true);
    if (p1.valid) {
      expect(p1.fields.month.values).toEqual([1, 6]);
      expect(p1.fields.dayOfWeek.values).toEqual([1, 2, 3, 4, 5]);
    }

    const sun7 = parseCron("0 8 * * 7");
    expect(sun7.valid && sun7.fields.dayOfWeek.values).toEqual([0]);

    const wrap = parseCron("0 8 * * FRI-SUN");
    expect(wrap.valid && wrap.fields.dayOfWeek.values).toEqual([0, 5, 6]);

    const p6 = parseCron("*/15 0 12 * * ?");
    expect(p6.valid).toBe(true);
    if (p6.valid) {
      expect(p6.hasSeconds).toBe(true);
      expect(p6.fields.second.values).toEqual([0, 15, 30, 45]);
    }

    expect(parseCron("60 * * * *").valid).toBe(false);
    expect(parseCron("* * *").valid).toBe(false);
  });

  it("generates accurate next execution runs and terminates quickly on Feb 31", () => {
    const start = new Date(2026, 0, 1, 9, 0, 0, 0); // 2026-01-01 09:00:00 local
    const runs = getNextCronRuns("*/15 9 * * *", 3, start);
    expect(runs).toHaveLength(3);
    expect(runs.map((d) => `${d.getHours()}:${d.getMinutes()}`)).toEqual(["9:15", "9:30", "9:45"]);

    const t0 = Date.now();
    const impossible = getNextCronRuns("0 0 31 2 *", 5, start);
    expect(impossible).toEqual([]);
    expect(Date.now() - t0).toBeLessThan(200);

    // Leap year Feb 29 (2028)
    const leap = getNextCronRuns("0 0 29 2 *", 1, start);
    expect(leap).toHaveLength(1);
    expect(leap[0].getFullYear()).toBe(2028);
    expect(leap[0].getMonth()).toBe(1);
    expect(leap[0].getDate()).toBe(29);
  });

  it("handles DOW edge cases (7-7 Sunday only, 5-7 Fri-Sun, 6-1 Sat-Mon) and Vixie stepped wildcard AND semantics", () => {
    const start = new Date(2026, 0, 1, 0, 0, 0, 0);

    // 7-7 must match ONLY Sunday (0), not every day
    const sunRange = parseCron("0 0 * * 7-7");
    expect(sunRange.valid && sunRange.fields.dayOfWeek.values).toEqual([0]);
    const sunRuns = getNextCronRuns("0 0 * * 7-7", 5, start);
    expect(sunRuns).toHaveLength(5);
    expect(sunRuns.every((d) => d.getDay() === 0)).toBe(true);

    // 5-7 must yield Fri (5), Sat (6), Sun (0)
    const friSun = parseCron("0 0 * * 5-7");
    expect(friSun.valid && friSun.fields.dayOfWeek.values).toEqual([0, 5, 6]);
    const friSunRuns = getNextCronRuns("0 0 * * 5-7", 6, start);
    expect(friSunRuns.map((d) => d.getDay())).toEqual([5, 6, 0, 5, 6, 0]);

    // 6-1 wrap-around yields Sat (6), Sun (0), Mon (1)
    const satMon = parseCron("0 0 * * 6-1");
    expect(satMon.valid && satMon.fields.dayOfWeek.values).toEqual([0, 1, 6]);

    // Stepped wildcard DOM (*/2) + explicit DOW (1) uses Vixie AND semantics: only Mondays on odd day-of-month
    const oddMondays = getNextCronRuns("0 0 */2 * 1", 5, start);
    expect(oddMondays).toHaveLength(5);
    for (const d of oddMondays) {
      expect(d.getDay()).toBe(1);
      expect(d.getDate() % 2).toBe(1);
    }

    // Explicit DOM (15) + explicit DOW (1) preserves Vixie OR semantics
    const explicitOr = getNextCronRuns("0 0 15 * 1", 4, start);
    expect(explicitOr.map((d) => d.getDate())).toEqual([5, 12, 15, 19]);
  });

  it("describes common expressions in concise Chinese", () => {
    expect(describeCronZh("* * * * *")).toContain("每分钟");
    expect(describeCronZh("*/5 * * * *")).toContain("5 分钟");
    expect(describeCronZh("30 9 * * 1-5")).toContain("09:30");
    expect(describeCronZh("30 9 * * 1-5")).toContain("工作日");
  });
});

describe("colorUtils", () => {
  it("roundtrips HEX / RGB / HSL / HSV / CMYK / OKLCH accurately", () => {
    const samples = ["#0071E3", "#FF3B30", "#34C759", "#AF52DE", "#000000", "#FFFFFF", "#F59E0B"];
    for (const hex of samples) {
      const rgb = hexToRgba(hex)!;
      expect(rgbaToHex(rgb)).toBe(hex);

      const ok = rgbaToOklch(rgb);
      const backOk = oklchToRgba(ok);
      expect(Math.abs(backOk.r - rgb.r)).toBeLessThanOrEqual(1);
      expect(Math.abs(backOk.g - rgb.g)).toBeLessThanOrEqual(1);
      expect(Math.abs(backOk.b - rgb.b)).toBeLessThanOrEqual(1);

      const backHsl = hslToRgba(rgbaToHsl(rgb));
      expect(Math.abs(backHsl.r - rgb.r)).toBeLessThanOrEqual(2);
      expect(Math.abs(backHsl.g - rgb.g)).toBeLessThanOrEqual(2);
      expect(Math.abs(backHsl.b - rgb.b)).toBeLessThanOrEqual(2);

      const backHsv = hsvToRgba(rgbaToHsv(rgb));
      expect(Math.abs(backHsv.r - rgb.r)).toBeLessThanOrEqual(2);

      const backCmyk = cmykToRgba(rgbaToCmyk(rgb));
      expect(Math.abs(backCmyk.r - rgb.r)).toBeLessThanOrEqual(2);
    }

    expect(parseColor("oklch(62.8% 0.258 29.2)")).not.toBeNull();
    expect(parseColor("rgba(10, 20, 30, 0.5)")).toEqual({ r: 10, g: 20, b: 30, a: 0.5 });
    expect(parseColor("rgb(., ., .)")).toBeNull();
    expect(parseColor("rgba(10, 20, 30, .)")).toBeNull();
    expect(parseColor("hsl(., 50%, 50%)")).toBeNull();
    expect(parseColor("oklch(. 0.1 20)")).toBeNull();
    expect(hexToRgba("#0071E380")?.a).toBeCloseTo(128 / 255, 2);
  });

  it("computes exact WCAG contrast ratios and generates 50..900 harmonies", () => {
    expect(relativeLuminance(0, 0, 0)).toBe(0);
    expect(relativeLuminance(255, 255, 255)).toBe(1);
    expect(contrastRatio("#000000", "#FFFFFF")).toBeCloseTo(21, 5);
    expect(contrastRatio("#123456", "#123456")).toBeCloseTo(1, 5);

    const bw = evaluateWcagContrast("#000000", "#FFFFFF");
    expect(bw.aaaNormal).toBe(true);
    expect(bw.aaNormal).toBe(true);
    expect(bw.label).toBe("AAA");

    const low = evaluateWcagContrast("#777777", "#888888");
    expect(low.aaLarge).toBe(false);
    expect(low.label).toBe("Fail");

    const harmonies = generateHarmonies("#0071E3");
    expect(harmonies.complementary).toHaveLength(2);
    expect(harmonies.triadic).toHaveLength(3);
    expect(harmonies.shades).toHaveLength(10);
    expect(harmonies.shades[0].stop).toBe(50);
    expect(harmonies.shades[9].stop).toBe(900);
  });
});
