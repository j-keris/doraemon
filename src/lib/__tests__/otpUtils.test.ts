import { describe, expect, it } from "vitest";
import {
  buildOtpAuthUri,
  decodeBase32,
  encodeBase32,
  formatOtpCode,
  generateHotp,
  generateTotp,
  isOtpUri,
  maskSecret,
  parseOtpAuthUri,
  parseOtpInput,
  parseOtpMigrationUri,
} from "../otpUtils";

const enc = new TextEncoder();

function encodeVarint(value: bigint | number): number[] {
  let v = typeof value === "bigint" ? value : BigInt(value);
  const out: number[] = [];
  while (v >= 0x80n) {
    out.push(Number((v & 0x7fn) | 0x80n));
    v >>= 7n;
  }
  out.push(Number(v));
  return out;
}

function encodeBytesField(fieldNum: number, payload: Uint8Array): number[] {
  return [...encodeVarint((fieldNum << 3) | 2), ...encodeVarint(payload.length), ...payload];
}

function encodeVarintField(fieldNum: number, val: bigint | number): number[] {
  return [...encodeVarint((fieldNum << 3) | 0), ...encodeVarint(val)];
}

function toBase64(bytes: Uint8Array): string {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin);
}

describe("Base32 codec (RFC 4648)", () => {
  it("encodes and decodes standard vectors ignoring spaces, hyphens, case and padding", () => {
    const raw = enc.encode("12345678901234567890");
    const b32 = encodeBase32(raw);
    expect(b32).toBe("GEZDGNBVGY3TQOJQGEZDGNBVGY3TQOJQ");
    expect(decodeBase32("gezd-gnbv gy3t qojq gezd gnbv gy3t qojq====")).toEqual(raw);
    expect(encodeBase32(enc.encode("foobar"))).toBe("MZXW6YTBOI");
    expect(decodeBase32("MZXW6YTBOI======")).toEqual(enc.encode("foobar"));
  });

  it("rejects empty, illegal characters, misplaced padding and invalid lengths", () => {
    expect(() => decodeBase32("   ")).toThrow();
    expect(() => decodeBase32("JBSWY3DP1")).toThrow(/非法 Base32 字符/);
    expect(() => decodeBase32("JBSW=Y3DP")).toThrow(/填充符/);
    expect(() => decodeBase32("A")).toThrow(/长度无效/);
    expect(() => decodeBase32("ABC")).toThrow(/长度无效/);
  });
});

describe("RFC 4226 HOTP official test vectors", () => {
  const secret = enc.encode("12345678901234567890");
  const expected = [
    "755224",
    "287082",
    "359152",
    "969429",
    "338314",
    "254676",
    "287922",
    "162583",
    "399871",
    "520489",
  ];

  it("matches counters 0..9", async () => {
    for (let c = 0; c < expected.length; c += 1) {
      await expect(generateHotp(secret, c, { algorithm: "SHA1", digits: 6 })).resolves.toBe(
        expected[c],
      );
    }
  });
});

describe("RFC 6238 TOTP official test vectors (8 digits, 30s)", () => {
  const sha1Secret = enc.encode("12345678901234567890");
  const sha256Secret = enc.encode("12345678901234567890123456789012");
  const sha512Secret = enc.encode(
    "1234567890123456789012345678901234567890123456789012345678901234",
  );

  const cases: Array<{ sec: number; sha1: string; sha256: string; sha512: string }> = [
    { sec: 59, sha1: "94287082", sha256: "46119246", sha512: "90693936" },
    { sec: 1111111109, sha1: "07081804", sha256: "68084774", sha512: "25091201" },
    { sec: 1111111111, sha1: "14050471", sha256: "67062674", sha512: "99943326" },
    { sec: 1234567890, sha1: "89005924", sha256: "91819424", sha512: "93441116" },
    { sec: 2000000000, sha1: "69279037", sha256: "90698825", sha512: "38618901" },
  ];

  it("matches SHA1, SHA256 and SHA512 test vectors and computes remaining/nextCode", async () => {
    for (const tc of cases) {
      const r1 = await generateTotp(sha1Secret, tc.sec * 1000, {
        algorithm: "SHA1",
        digits: 8,
        period: 30,
      });
      const r256 = await generateTotp(sha256Secret, tc.sec * 1000, {
        algorithm: "SHA256",
        digits: 8,
        period: 30,
      });
      const r512 = await generateTotp(sha512Secret, tc.sec * 1000, {
        algorithm: "SHA512",
        digits: 8,
        period: 30,
      });
      expect(r1.code).toBe(tc.sha1);
      expect(r256.code).toBe(tc.sha256);
      expect(r512.code).toBe(tc.sha512);
    }

    const edge = await generateTotp(sha1Secret, 1111111109 * 1000, {
      algorithm: "SHA1",
      digits: 8,
      period: 30,
    });
    expect(edge.remaining).toBe(1);
    expect(edge.nextCode).toBe("14050471");
  });
});

describe("otpauth:// parsing and building", () => {
  it("parses TOTP URI and round-trips via buildOtpAuthUri", () => {
    const uri =
      "otpauth://totp/GitHub%3Aalice%40example.com?secret=jbswy3dpehpk3pxp&issuer=GitHub&algorithm=SHA256&digits=8&period=60";
    const parsed = parseOtpAuthUri(uri);
    expect(parsed.type).toBe("totp");
    expect(parsed.issuer).toBe("GitHub");
    expect(parsed.account).toBe("alice@example.com");
    expect(parsed.secretBase32).toBe("JBSWY3DPEHPK3PXP");
    expect(parsed.algorithm).toBe("SHA256");
    expect(parsed.digits).toBe(8);
    expect(parsed.period).toBe(60);
    expect(parsed.warnings).toHaveLength(0);

    const rebuilt = buildOtpAuthUri(parsed);
    const reparsed = parseOtpAuthUri(rebuilt);
    expect(reparsed.issuer).toBe("GitHub");
    expect(reparsed.account).toBe("alice@example.com");
    expect(reparsed.secretBase32).toBe("JBSWY3DPEHPK3PXP");
    expect(reparsed.algorithm).toBe("SHA256");
    expect(reparsed.digits).toBe(8);
    expect(reparsed.period).toBe(60);
  });

  it("warns on mismatched issuer and missing HOTP counter, rejects invalid params", () => {
    const hotp = parseOtpAuthUri("otpauth://hotp/OldIssuer:ops?secret=JBSWY3DPEHPK3PXP&issuer=NewIssuer");
    expect(hotp.issuer).toBe("NewIssuer");
    expect(hotp.counter).toBe(0n);
    expect(hotp.warnings.length).toBeGreaterThanOrEqual(2);

    expect(() => parseOtpAuthUri("otpauth://totp/NoSecret")).toThrow(/secret/);
    expect(() => parseOtpAuthUri("otpauth://totp/a?secret=JBSWY3DPEHPK3PXP&digits=5")).toThrow(/位数/);
    expect(() => parseOtpAuthUri("otpauth://totp/a?secret=JBSWY3DPEHPK3PXP&period=30s")).toThrow(/正整数/);
    expect(() => parseOtpAuthUri("otpauth://totp/a?secret=JBSWY3DPEHPK3PXP&algorithm=BLAKE2")).toThrow(/算法/);
  });
});

describe("otpauth-migration:// Google Authenticator protobuf decoding", () => {
  it("decodes multiple TOTP/HOTP accounts, handles unescaped '+' spaces, skips unknown fields, and flags MD5", () => {
    const entry1 = new Uint8Array([
      ...encodeBytesField(1, enc.encode("Hello!\xde\xad\xbe\xef")),
      ...encodeBytesField(2, enc.encode("GitHub:dev@example.com")),
      ...encodeBytesField(3, enc.encode("GitHub")),
      ...encodeVarintField(4, 2), // SHA256
      ...encodeVarintField(5, 2), // 8 digits
      ...encodeVarintField(6, 2), // TOTP
      // Unknown wire type 5 (32-bit fixed) field 99
      ...encodeVarint((99 << 3) | 5),
      1,
      2,
      3,
      4,
    ]);
    const entry2 = new Uint8Array([
      ...encodeBytesField(1, enc.encode("12345678901234567890")),
      ...encodeBytesField(2, enc.encode("ops-token")),
      ...encodeBytesField(3, enc.encode("AWS")),
      ...encodeVarintField(4, 4), // MD5
      ...encodeVarintField(5, 1), // 6 digits
      ...encodeVarintField(6, 1), // HOTP
      ...encodeVarintField(7, 42n),
    ]);

    const payload = new Uint8Array([
      ...encodeBytesField(1, entry1),
      ...encodeBytesField(1, entry2),
      ...encodeVarintField(2, 1), // version
      ...encodeVarintField(3, 1), // batch_size
      // Unknown wire type 1 (64-bit fixed) field 15
      ...encodeVarint((15 << 3) | 1),
      0,
      0,
      0,
      0,
      0,
      0,
      0,
      0,
    ]);

    const rawB64 = toBase64(payload);
    // Simulate copy-paste without percent-encoding '+'
    const uri = `otpauth-migration://offline?data=${rawB64}`;
    const accounts = parseOtpMigrationUri(uri);

    expect(accounts).toHaveLength(2);
    expect(accounts[0]).toMatchObject({
      type: "totp",
      issuer: "GitHub",
      account: "dev@example.com",
      algorithm: "SHA256",
      digits: 8,
      period: 30,
      source: "migration",
    });
    expect(accounts[0].secretBase32).toBe(encodeBase32(enc.encode("Hello!\xde\xad\xbe\xef")));
    expect(accounts[0].unsupportedReason).toBeUndefined();

    expect(accounts[1]).toMatchObject({
      type: "hotp",
      issuer: "AWS",
      account: "ops-token",
      algorithm: "MD5",
      digits: 6,
      counter: 42n,
      source: "migration",
    });
    expect(accounts[1].unsupportedReason).toContain("MD5");
  });

  it("preserves consecutive '+' signs turned into consecutive spaces in unescaped migration URIs", () => {
    // Prefix length is 4 bytes (0x0a, len, 0x0a, len); 2 pad bytes align 0xfb,0xef,0xbe to mod 3 === 0 -> '++++'.
    const secret = new Uint8Array([0x01, 0x02, 0xfb, 0xef, 0xbe, 0xfb, 0xef, 0xbe, 0x03, 0x04]);
    const entry = new Uint8Array([
      ...encodeBytesField(1, secret),
      ...encodeBytesField(2, enc.encode("alice")),
      ...encodeBytesField(3, enc.encode("Test")),
      ...encodeVarintField(4, 1),
      ...encodeVarintField(5, 1),
      ...encodeVarintField(6, 2),
    ]);
    const payload = new Uint8Array([...encodeBytesField(1, entry)]);
    const rawB64 = toBase64(payload);
    expect(rawB64).toContain("++");

    const accounts = parseOtpMigrationUri(`otpauth-migration://offline?data=${rawB64.replace(/\+/g, " ")}`);
    expect(accounts).toHaveLength(1);
    expect(accounts[0].secretBase32).toBe(encodeBase32(secret));
  });

  it("rejects empty, truncated or malformed protobuf payloads", () => {
    expect(() => parseOtpMigrationUri("otpauth-migration://offline")).toThrow(/data/);
    expect(() =>
      parseOtpMigrationUri(`otpauth-migration://offline?data=${encodeURIComponent(toBase64(new Uint8Array([0x10, 0x01])))}`),
    ).toThrow(/未找到任何 2FA 账户/);
    // Length-delimited field claiming 50 bytes when only 2 exist
    const truncated = toBase64(new Uint8Array([0x0a, 50, 0x01, 0x02]));
    expect(() =>
      parseOtpMigrationUri(`otpauth-migration://offline?data=${encodeURIComponent(truncated)}`),
    ).toThrow(/越界/);
    // Unsupported wire type 3 (deprecated start group)
    const badWire = toBase64(new Uint8Array([(2 << 3) | 3]));
    expect(() =>
      parseOtpMigrationUri(`otpauth-migration://offline?data=${encodeURIComponent(badWire)}`),
    ).toThrow(/wire type/);
  });
});

describe("parseOtpInput & formatting helpers", () => {
  it("parses multi-line mixed input and reports per-line errors", () => {
    const input = [
      "otpauth://totp/Acme:bob?secret=JBSWY3DPEHPK3PXP&issuer=Acme",
      "https://example.com",
      "jbsw y3dp ehpk 3pxp",
    ].join("\n");

    const res = parseOtpInput(input, {
      type: "totp",
      algorithm: "SHA256",
      digits: 8,
      period: 60,
    });
    expect(res.accounts).toHaveLength(2);
    expect(res.accounts[0].source).toBe("otpauth");
    expect(res.accounts[1]).toMatchObject({
      source: "raw",
      secretBase32: "JBSWY3DPEHPK3PXP",
      algorithm: "SHA256",
      digits: 8,
      period: 60,
    });
    expect(res.errors).toHaveLength(1);
    expect(res.errors[0].line).toBe(2);
  });

  it("formats OTP codes, masks secrets, and detects OTP URIs", () => {
    expect(formatOtpCode("123456")).toBe("123 456");
    expect(formatOtpCode("1234567")).toBe("123 4567");
    expect(formatOtpCode("12345678")).toBe("1234 5678");
    expect(maskSecret("JBSWY3DPEHPK3PXP")).toBe("JBSW •••••••• 3PXP");
    expect(maskSecret("ABCDEFGH")).toBe("••••••••");
    expect(isOtpUri("OTPAUTH://totp/a?secret=JBSWY3DPEHPK3PXP")).toBe(true);
    expect(isOtpUri("otpauth-migration://offline?data=abc")).toBe(true);
    expect(isOtpUri("https://github.com")).toBe(false);
  });
});
