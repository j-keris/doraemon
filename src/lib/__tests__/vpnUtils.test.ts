import { describe, expect, it } from "vitest";
import {
  encodeBytesBase64,
  formatTransferRate,
  mergeIncomingVpnList,
  mergeVpnTraffic,
} from "@/lib/vpnUtils";
import type { VpnConnection, VpnTrafficUpdate } from "@/types/tools";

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
});
