import { describe, expect, it } from "vitest";
import {
  MAX_VPN_FILE_BYTES,
  MAX_VPN_FILES,
  countTextLines,
  createVpnEditorFileFromBase64,
  createVpnEditorFileFromBytes,
  decodeBase64Bytes,
  decodeVpnFileText,
  encodeBytesBase64,
  encodeTextBase64,
  encodeVpnFileTextBytes,
  formatTransferRate,
  formatVpnFileSize,
  getVpnTextByteLength,
  isVpnEditorFileModified,
  materializeVpnFilesForSave,
  mergeIncomingVpnList,
  mergeVpnEditorFiles,
  mergeVpnTraffic,
  selectPreferredVpnFile,
} from "@/lib/vpnUtils";
import type { VpnConnection, VpnFile, VpnTrafficUpdate } from "@/types/tools";

function makeConn(overrides: Partial<VpnConnection> = {}): VpnConnection {
  return {
    id: "vpn-1",
    name: "Dev VPN",
    routes: ["10.10.0.0/16"],
    autoReconnect: true,
    autoConnect: true,
    status: "disconnected",
    phase: "",
    detail: "",
    error: "",
    received: 0,
    sent: 0,
    upload: 0,
    download: 0,
    connectedAt: null,
    disconnectedAt: null,
    warnings: [],
    logs: [],
    logCount: 0,
    discoveredRoutes: [],
    trafficSession: 0,
    sampleCount: 0,
    history: [],
    ...overrides,
  };
}

describe("vpnUtils", () => {
  it("formats transfer rates consistently across KB and MB", () => {
    expect(formatTransferRate(0)).toBe("0.0 KB");
    expect(formatTransferRate(-100)).toBe("0.0 KB");
    expect(formatTransferRate(Number.NaN)).toBe("0.0 KB");
    expect(formatTransferRate(1536)).toBe("1.5 KB");
    expect(formatTransferRate(1048576 * 2.5)).toBe("2.5 MB");
  });

  it("encodes UTF-8 and binary bytes cleanly into base64", () => {
    const bytes = new TextEncoder().encode("client\nremote 测试.local 1194\n");
    const encoded = encodeBytesBase64(bytes);
    const decoded = Uint8Array.from(atob(encoded), (c) => c.charCodeAt(0));
    expect(new TextDecoder().decode(decoded)).toBe("client\nremote 测试.local 1194\n");
  });

  it("preserves previously fetched logs and object identity on lightweight updates", () => {
    const first = [makeConn({ logs: ["line-1", "line-2"], logCount: 2 })];
    const incomingSame = [makeConn({ logs: undefined, logCount: 2 })];
    const mergedSame = mergeIncomingVpnList(first, incomingSame);
    expect(mergedSame).toBe(first);
    expect(mergedSame[0].logs).toEqual(["line-1", "line-2"]);

    const incomingTraffic = [makeConn({ logs: undefined, logCount: 2, download: 2048 })];
    const mergedTraffic = mergeIncomingVpnList(first, incomingTraffic);
    expect(mergedTraffic).not.toBe(first);
    expect(mergedTraffic[0].download).toBe(2048);
    expect(mergedTraffic[0].logs).toEqual(["line-1", "line-2"]);
  });

  it("deduplicates overlapping samples and preserves newer history when a snapshot arrives late", () => {
    const first = { time: 1000, download: 0, upload: 0 };
    const second = { time: 2000, download: 100, upload: 50 };
    const old = [makeConn({ trafficSession: 1, sampleCount: 1, history: [first] })];
    const update: VpnTrafficUpdate = {
      id: "vpn-1",
      trafficSession: 1,
      sampleCount: 2,
      received: 100,
      sent: 50,
      download: 100,
      upload: 50,
      logCount: 1,
      samples: [first, second],
    };

    const { items, needsSnapshot } = mergeVpnTraffic(old, [update]);
    expect(needsSnapshot).toBe(false);
    expect(items[0].history).toEqual([first, second]);
    expect(items[0].received).toBe(100);
    expect(mergeVpnTraffic(items, [update]).items).toBe(items);
    expect(mergeIncomingVpnList(items, old)).toBe(items);

    const reconnect = [makeConn({ trafficSession: 2 })];
    expect(mergeVpnTraffic(reconnect, [update]).items).toBe(reconnect);
    expect(mergeVpnTraffic(old, [{ ...update, trafficSession: 2 }]).needsSnapshot).toBe(true);
    expect(mergeVpnTraffic(old, [{ ...update, sampleCount: 4 }]).needsSnapshot).toBe(true);
  });

  it("keeps a rolling 120-point history and can recover from a full sample batch", () => {
    const history = Array.from({ length: 120 }, (_, i) => ({ time: i, download: 0, upload: 0 }));
    const old = [makeConn({ trafficSession: 1, sampleCount: 120, history })];
    const update: VpnTrafficUpdate = {
      id: "vpn-1",
      trafficSession: 1,
      sampleCount: 121,
      received: 0,
      sent: 0,
      download: 0,
      upload: 0,
      logCount: 0,
      samples: [{ time: 120, download: 0, upload: 0 }],
    };
    const { items } = mergeVpnTraffic(old, [update]);
    expect(items[0].history.map((p) => p.time)).toEqual(Array.from({ length: 120 }, (_, i) => i + 1));

    const newer = history.map((p) => ({ ...p, time: p.time + 200 }));
    const recovered = mergeVpnTraffic(old, [{ ...update, sampleCount: 320, samples: newer }]);
    expect(recovered.needsSnapshot).toBe(false);
    expect(recovered.items[0].history).toEqual(newer);
  });

  it("round-trips UTF-8 text files and detects binary or malformed payloads safely", () => {
    const sample = "client\nremote vpn.example.com 1194\n# 中文注释\n";
    const encoded = encodeTextBase64(sample);
    const decoded = decodeVpnFileText(encoded);
    expect(decoded.editable).toBe(true);
    if (decoded.editable) {
      expect(decoded.text).toBe(sample);
      expect(decoded.byteLength).toBe(new TextEncoder().encode(sample).byteLength);
    }

    // Empty file remains editable so users can clear & paste new config
    expect(decodeVpnFileText("")).toEqual({
      editable: true,
      text: "",
      byteLength: 0,
      format: { hasBom: false, lineEnding: "lf" },
    });

    // Binary content containing NUL byte or invalid UTF-8 sequence is read-only
    const pkcs12Bytes = new Uint8Array([0x30, 0x82, 0x04, 0x00, 0x02, 0x01]);
    const binaryB64 = encodeBytesBase64(pkcs12Bytes);
    expect(Array.from(decodeBase64Bytes(binaryB64))).toEqual(Array.from(pkcs12Bytes));
    expect(decodeVpnFileText(binaryB64)).toEqual({
      editable: false,
      byteLength: pkcs12Bytes.byteLength,
    });

    const invalidUtf8B64 = encodeBytesBase64(new Uint8Array([0xff, 0xfe, 0x80]));
    expect(decodeVpnFileText(invalidUtf8B64)).toEqual({ editable: false, byteLength: 3 });

    expect(decodeVpnFileText("%%%invalid%%%")).toEqual({
      editable: false,
      byteLength: 0,
      invalidBase64: true,
    });
  });

  it("preserves UTF-8 BOM and CRLF line endings when editing a single line", () => {
    const rawBody = new TextEncoder().encode("client\r\nremote old.example.com 1194\r\n");
    const withBom = new Uint8Array(3 + rawBody.length);
    withBom.set([0xef, 0xbb, 0xbf], 0);
    withBom.set(rawBody, 3);

    const file = createVpnEditorFileFromBytes("MICY.ovpn", withBom);
    expect(file.editable).toBe(true);
    expect(file.format).toEqual({ hasBom: true, lineEnding: "crlf" });
    expect(file.draftText).toBe("client\nremote old.example.com 1194\n");
    expect(file.byteLength).toBe(withBom.byteLength);
    expect(isVpnEditorFileModified(file)).toBe(false);

    // Edit only the remote host line
    const editedText = "client\nremote new.example.com 1194\n";
    const edited = {
      ...file,
      draftText: editedText,
      byteLength: getVpnTextByteLength(editedText, file.format),
    };
    expect(isVpnEditorFileModified(edited)).toBe(true);

    const materialized = materializeVpnFilesForSave([edited]);
    expect(materialized.ok).toBe(true);
    if (materialized.ok) {
      const savedBytes = decodeBase64Bytes(materialized.files[0].content);
      const expectedBody = new TextEncoder().encode("client\r\nremote new.example.com 1194\r\n");
      const expected = new Uint8Array(3 + expectedBody.length);
      expected.set([0xef, 0xbb, 0xbf], 0);
      expected.set(expectedBody, 3);
      expect(Array.from(savedBytes)).toEqual(Array.from(expected));
      expect(edited.byteLength).toBe(savedBytes.byteLength);
    }
  });

  it("matches exact UTF-8 byte length and line counts without full re-encoding", () => {
    const samples = [
      "",
      "client",
      "client\nremote 10.0.0.1 1194\n# 中文与表情 🚀\n",
      "café\nπ\n😀🎉\n",
      `lone-\ud800-surrogate-\udfff\n`,
    ];
    for (const sample of samples) {
      for (const hasBom of [false, true]) {
        for (const lineEnding of ["lf", "crlf"] as const) {
          const format = { hasBom, lineEnding };
          expect(getVpnTextByteLength(sample, format)).toBe(
            encodeVpnFileTextBytes(sample, format).byteLength,
          );
        }
      }
    }
    expect(countTextLines("")).toBe(0);
    expect(countTextLines("client")).toBe(1);
    expect(countTextLines("a\nb\nc")).toBe(3);
    expect(countTextLines("a\nb\n")).toBe(3);
  });

  it("handles same-content file replacement, prototype filenames, and 20-file merge limits", () => {
    const initial = createVpnEditorFileFromBytes("MICY.ovpn", new TextEncoder().encode("client\nA\n"));
    const edited = { ...initial, draftText: "client\nB\n" };
    expect(isVpnEditorFileModified(edited)).toBe(true);

    // Dropping a same-named file whose content equals the current edited draft resets the baseline to B
    const replacement = createVpnEditorFileFromBytes(
      "MICY.ovpn",
      new TextEncoder().encode("client\nB\n"),
      1,
    );
    const mergedSame = mergeVpnEditorFiles([edited], [replacement]);
    expect(mergedSame.ok).toBe(true);
    if (mergedSame.ok) {
      expect(isVpnEditorFileModified(mergedSame.files[0])).toBe(false);
      expect(mergedSame.files[0].baseText).toBe("client\nB\n");
    }

    // Out-of-order upload batches: slower earlier batch (seq 1) must not overwrite newer batch (seq 2),
    // while non-conflicting files from the slower batch are still merged cleanly.
    const fastBatch2 = [
      createVpnEditorFileFromBytes("MICY.ovpn", new TextEncoder().encode("client\nfast\n"), 2),
    ];
    const editedFast = [{ ...fastBatch2[0], draftText: "client\nfast-edited\n" }];
    const slowBatch1 = [
      createVpnEditorFileFromBytes("MICY.ovpn", new TextEncoder().encode("client\nslow\n"), 1),
      createVpnEditorFileFromBytes("ca.crt", new TextEncoder().encode("ca-from-slow"), 1),
    ];
    const mergedOrder = mergeVpnEditorFiles(editedFast, slowBatch1);
    expect(mergedOrder.ok).toBe(true);
    if (mergedOrder.ok) {
      expect(mergedOrder.files.map((f) => f.name)).toEqual(["MICY.ovpn", "ca.crt"]);
      expect(mergedOrder.files[0].draftText).toBe("client\nfast-edited\n");
      expect(mergedOrder.files[0].batchSeq).toBe(2);
      expect(mergedOrder.files[1].draftText).toBe("ca-from-slow");
    }

    // Prototype property names remain safe and untouched
    const protoNames = ["constructor", "toString", "__proto__"];
    const protoFiles = protoNames.map((name) =>
      createVpnEditorFileFromBase64({ name, content: encodeTextBase64(`data-${name}`) }),
    );
    for (const file of protoFiles) {
      expect(isVpnEditorFileModified(file)).toBe(false);
    }
    const mergedProto = mergeVpnEditorFiles(protoFiles, []);
    expect(mergedProto.ok).toBe(true);
    if (mergedProto.ok) {
      const savedProto = materializeVpnFilesForSave(mergedProto.files);
      expect(savedProto.ok).toBe(true);
    }

    // Multi-batch import enforces MAX_VPN_FILES (20)
    const batch1 = Array.from({ length: 15 }, (_, i) =>
      createVpnEditorFileFromBytes(`f${i}.crt`, new TextEncoder().encode("cert")),
    );
    const batch2Ok = Array.from({ length: 5 }, (_, i) =>
      createVpnEditorFileFromBytes(`g${i}.crt`, new TextEncoder().encode("cert")),
    );
    const merged20 = mergeVpnEditorFiles(batch1, batch2Ok);
    expect(merged20.ok).toBe(true);
    if (merged20.ok) {
      expect(merged20.files.length).toBe(MAX_VPN_FILES);
      const batch3Overflow = [
        createVpnEditorFileFromBytes("extra.crt", new TextEncoder().encode("cert")),
      ];
      expect(mergeVpnEditorFiles(merged20.files, batch3Overflow).ok).toBe(false);
      // Replacing an existing file at 20 files stays allowed
      const replaceAt20 = [
        createVpnEditorFileFromBytes("f0.crt", new TextEncoder().encode("cert-updated")),
      ];
      expect(mergeVpnEditorFiles(merged20.files, replaceAt20).ok).toBe(true);
    }
  });

  it("formats VPN file sizes cleanly across B, KB, and MB", () => {
    expect(formatVpnFileSize(0)).toBe("0 B");
    expect(formatVpnFileSize(512)).toBe("512 B");
    expect(formatVpnFileSize(1536)).toBe("1.5 KB");
    expect(formatVpnFileSize(1024 * 1024)).toBe("1.00 MB");
  });

  it("prefers existing selection or .ovpn main config file", () => {
    const files: VpnFile[] = [
      { name: "ca.crt", content: encodeTextBase64("ca") },
      { name: "MICY.ovpn", content: encodeTextBase64("client") },
    ];
    expect(selectPreferredVpnFile(files, null)).toBe("MICY.ovpn");
    expect(selectPreferredVpnFile(files, "ca.crt")).toBe("ca.crt");
    expect(selectPreferredVpnFile(files, "removed.ovpn")).toBe("MICY.ovpn");
    expect(selectPreferredVpnFile([files[0]], null)).toBe("ca.crt");
    expect(selectPreferredVpnFile([], null)).toBeNull();
  });

  it("validates exact 1 MiB, 4 MiB, empty, and invalid base64 boundaries on save", () => {
    const valid = createVpnEditorFileFromBytes("MICY.ovpn", new TextEncoder().encode("client\n"));
    expect(materializeVpnFilesForSave([valid]).ok).toBe(true);

    const cleared = { ...valid, draftText: "", byteLength: 0 };
    const clearedRes = materializeVpnFilesForSave([cleared]);
    expect(clearedRes.ok).toBe(false);
    if (!clearedRes.ok) expect(clearedRes.error).toContain("内容不能为空");

    const invalidB64 = createVpnEditorFileFromBase64({ name: "bad.crt", content: "%%%invalid%%%" });
    const invalidRes = materializeVpnFilesForSave([invalidB64]);
    expect(invalidRes.ok).toBe(false);
    if (!invalidRes.ok) expect(invalidRes.error).toContain("内容无效");

    // Exact 1 MiB succeeds; 1 MiB + 1 byte fails
    const exact1Mib = createVpnEditorFileFromBytes("one.ovpn", new Uint8Array(MAX_VPN_FILE_BYTES).fill(0x61));
    expect(materializeVpnFilesForSave([exact1Mib]).ok).toBe(true);
    const over1Mib = {
      ...exact1Mib,
      draftText: `${exact1Mib.draftText}b`,
      byteLength: MAX_VPN_FILE_BYTES + 1,
    };
    const over1MibRes = materializeVpnFilesForSave([over1Mib]);
    expect(over1MibRes.ok).toBe(false);
    if (!over1MibRes.ok) expect(over1MibRes.error).toContain("超过 1 MB");

    // Exact 4 MiB total succeeds; 4 MiB + 1 byte fails
    const fourExact = Array.from({ length: 4 }, (_, i) =>
      createVpnEditorFileFromBytes(`part${i}.crt`, new Uint8Array(MAX_VPN_FILE_BYTES).fill(0x61)),
    );
    expect(materializeVpnFilesForSave(fourExact).ok).toBe(true);
    const over4Mib = [
      ...fourExact,
      createVpnEditorFileFromBytes("onebyte.crt", new Uint8Array([0x61])),
    ];
    const over4MibRes = materializeVpnFilesForSave(over4Mib);
    expect(over4MibRes.ok).toBe(false);
    if (!over4MibRes.ok) expect(over4MibRes.error).toContain("超过 4 MB");
  });
});
