import React, { useId } from "react";
import { formatTransferRate } from "@/lib/vpnUtils";
import type { VpnTrafficPoint } from "@/types/tools";

interface TrafficChartProps {
  history: VpnTrafficPoint[];
  download: number;
  upload: number;
  isDark: boolean;
}

export const TrafficChart = React.memo(function TrafficChart({
  history = [],
  download,
  upload,
  isDark,
}: TrafficChartProps) {
  const chartId = useId().replace(/:/g, "");
  const downloadGradId = `vpn-down-grad-${chartId}`;
  const uploadGradId = `vpn-up-grad-${chartId}`;

  const safeHistory =
    history.length > 0 ? history : [{ time: 0, download: 0, upload: 0 }];
  const max = Math.max(
    1024,
    ...safeHistory.flatMap((p) => [p.upload || 0, p.download || 0]),
  );

  const width = 600;
  const height = 76;
  const paddingTop = 8;
  const paddingBottom = 6;
  const usableHeight = height - paddingTop - paddingBottom;

  const len = safeHistory.length;
  const getX = (i: number) => (len <= 1 ? width : (i * width) / (len - 1));
  const getY = (val: number) => height - paddingBottom - ((val || 0) / max) * usableHeight;

  const downloadCoords =
    len === 1
      ? [
          { x: 0, y: getY(safeHistory[0].download) },
          { x: width, y: getY(safeHistory[0].download) },
        ]
      : safeHistory.map((p, i) => ({ x: getX(i), y: getY(p.download) }));

  const uploadCoords =
    len === 1
      ? [
          { x: 0, y: getY(safeHistory[0].upload) },
          { x: width, y: getY(safeHistory[0].upload) },
        ]
      : safeHistory.map((p, i) => ({ x: getX(i), y: getY(p.upload) }));

  const buildPath = (coords: { x: number; y: number }[]) =>
    coords.map((c, i) => `${i === 0 ? "M" : "L"} ${c.x.toFixed(1)},${c.y.toFixed(1)}`).join(" ");

  const downloadLine = buildPath(downloadCoords);
  const uploadLine = buildPath(uploadCoords);
  const downloadArea = `${downloadLine} L ${width},${height - paddingBottom} L 0,${height - paddingBottom} Z`;
  const uploadArea = `${uploadLine} L ${width},${height - paddingBottom} L 0,${height - paddingBottom} Z`;

  const lastDownload = downloadCoords[downloadCoords.length - 1] ?? {
    x: width,
    y: height - paddingBottom,
  };
  const lastUpload = uploadCoords[uploadCoords.length - 1] ?? {
    x: width,
    y: height - paddingBottom,
  };

  const uploadColor = isDark ? "#3b82f6" : "#2563eb";
  const gridStroke = isDark ? "rgba(255, 255, 255, 0.09)" : "rgba(15, 23, 42, 0.08)";

  return (
    <div className="relative w-full overflow-hidden select-none">
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2 px-0.5 font-mono text-[11px]">
        <div className="flex flex-wrap items-center gap-x-3.5 gap-y-1">
          <span className="flex items-center gap-1.5 text-emerald-600 dark:text-emerald-400">
            <span className="h-1.5 w-1.5 rounded-full bg-emerald-500" />
            <span>下载: {formatTransferRate(download)}/s</span>
          </span>
          <span className="flex items-center gap-1.5 text-[var(--accent-text)]">
            <span className="h-1.5 w-1.5 rounded-full bg-[var(--accent)]" />
            <span>上传: {formatTransferRate(upload)}/s</span>
          </span>
        </div>
      </div>

      <div className="relative w-full rounded-xl border border-[var(--border-subtle)] bg-[var(--bg-subtle)] p-1.5 transition-colors">
        <svg
          role="img"
          aria-label="最近 120 秒上传和下载速度曲线"
          viewBox={`0 0 ${width} ${height}`}
          className="block h-[76px] w-full overflow-visible"
          preserveAspectRatio="none"
        >
          <defs>
            <linearGradient id={downloadGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#10b981" stopOpacity={isDark ? 0.3 : 0.2} />
              <stop offset="85%" stopColor="#10b981" stopOpacity={0} />
            </linearGradient>
            <linearGradient id={uploadGradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor={uploadColor} stopOpacity={isDark ? 0.28 : 0.18} />
              <stop offset="85%" stopColor={uploadColor} stopOpacity={0} />
            </linearGradient>
          </defs>

          {[0.2, 0.55, 0.9].map((ratio) => {
            const y = paddingTop + usableHeight * ratio;
            return (
              <line
                key={ratio}
                x1="0"
                x2={width}
                y1={y}
                y2={y}
                stroke={gridStroke}
                strokeDasharray="3 3"
                strokeWidth="0.8"
              />
            );
          })}

          <path d={downloadArea} fill={`url(#${downloadGradId})`} />
          <path d={uploadArea} fill={`url(#${uploadGradId})`} />

          <path
            d={downloadLine}
            fill="none"
            stroke="#10b981"
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d={uploadLine}
            fill="none"
            stroke={uploadColor}
            strokeWidth="1.8"
            strokeLinecap="round"
            strokeLinejoin="round"
          />

          <circle cx={lastDownload.x} cy={lastDownload.y} r="3" fill="#10b981" />
          <circle cx={lastUpload.x} cy={lastUpload.y} r="3" fill={uploadColor} />
        </svg>
      </div>
    </div>
  );
});
