import React, { useId } from "react";

export type TrayVisualStateId =
  | "idle"
  | "recording"
  | "sync_error"
  | "sync_conflict"
  | "pomodoro"
  | "syncing"
  | "keep_awake";

interface TrayStatusIconProps {
  state: TrayVisualStateId;
  iconStyle?: "template" | "color" | string;
  size?: number;
  className?: string;
}

const POCKET_STD =
  "M 5.1 10.9 H 8.7 C 9.1 10.9 9.35 11.2 9.55 11.62 C 9.7 11.95 10.0 12.1 10.4 12.1 H 11.6 C 12.0 12.1 12.3 11.95 12.45 11.62 C 12.65 11.2 12.9 10.9 13.3 10.9 H 16.9 C 17.55 10.9 18.0 11.42 17.92 12.06 C 17.45 15.48 14.52 18.0 11.0 18.0 C 7.48 18.0 4.55 15.48 4.08 12.06 C 4.0 11.42 4.45 10.9 5.1 10.9 Z";

const POCKET_LOW =
  "M 5.2 11.6 H 8.8 C 9.18 11.6 9.42 11.88 9.6 12.28 C 9.74 12.58 10.02 12.72 10.4 12.72 H 11.6 C 11.98 12.72 12.26 12.58 12.4 12.28 C 12.58 11.88 12.82 11.6 13.2 11.6 H 16.8 C 17.42 11.6 17.85 12.1 17.78 12.72 C 17.32 15.92 14.48 18.35 11.0 18.35 C 7.52 18.35 4.68 15.92 4.22 12.72 C 4.15 12.1 4.58 11.6 5.2 11.6 Z";

const STATE_OPTICAL: Record<TrayVisualStateId, [number, number, number]> = {
  idle: [1.15, 11.0, 11.55],
  recording: [1.04, 11.0, 10.35],
  sync_error: [1.04, 11.0, 10.5],
  sync_conflict: [1.04, 11.0, 10.45],
  pomodoro: [1.04, 11.0, 10.35],
  syncing: [1.04, 11.0, 10.45],
  keep_awake: [1.03, 11.45, 10.95],
};

function renderGlyphRaw(state: TrayVisualStateId, color: string) {
  switch (state) {
    case "recording":
      return (
        <>
          <circle cx="11" cy="6.6" r="3.55" fill="none" stroke={color} strokeWidth="1.55" />
          <circle cx="11" cy="6.6" r="1.8" fill={color} />
          <path d={POCKET_LOW} fill={color} />
        </>
      );
    case "sync_error":
      return (
        <>
          <path
            d="M 11 2.7 C 8.85 2.7 7.1 4.45 7.1 6.6 C 7.1 8.75 8.85 10.5 11 10.5 C 13.15 10.5 14.9 8.75 14.9 6.6 C 14.9 4.45 13.15 2.7 11 2.7 Z M 10.22 4.45 H 11.78 L 11.55 7.25 H 10.45 Z M 11 9.25 C 10.52 9.25 10.15 8.88 10.15 8.42 C 10.15 7.96 10.52 7.6 11 7.6 C 11.48 7.6 11.85 7.96 11.85 8.42 C 11.85 8.88 11.48 9.25 11 9.25 Z"
            fill={color}
            fillRule="evenodd"
          />
          <path d={POCKET_LOW} fill={color} />
        </>
      );
    case "sync_conflict":
      return (
        <>
          <path
            d="M 6.0 5.1 H 14.4 M 12.6 3.3 L 14.8 5.1 L 12.6 6.9"
            fill="none"
            stroke={color}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M 16.0 8.8 H 7.6 M 9.4 7.0 L 7.2 8.8 L 9.4 10.5"
            fill="none"
            stroke={color}
            strokeWidth="1.6"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d={POCKET_LOW} fill={color} />
        </>
      );
    case "pomodoro":
      return (
        <>
          <circle
            cx="11"
            cy="6.6"
            r="3.6"
            fill="none"
            stroke={color}
            strokeWidth="1.45"
            opacity="0.55"
          />
          <path d="M 11 6.6 L 11 3.0 A 3.6 3.6 0 1 1 7.88 8.4 Z" fill={color} />
          <path d={POCKET_LOW} fill={color} />
        </>
      );
    case "syncing":
      return (
        <>
          <path
            d="M 8.0 5.6 A 3.25 3.25 0 0 1 13.7 4.9"
            fill="none"
            stroke={color}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M 13.9 3.4 L 14.0 5.2 L 12.2 5.3"
            fill="none"
            stroke={color}
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path
            d="M 14.0 7.6 A 3.25 3.25 0 0 1 8.3 8.3"
            fill="none"
            stroke={color}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
          <path
            d="M 8.1 9.8 L 8.0 8.0 L 9.8 7.9"
            fill="none"
            stroke={color}
            strokeWidth="1.45"
            strokeLinecap="round"
            strokeLinejoin="round"
          />
          <path d={POCKET_LOW} fill={color} />
        </>
      );
    case "keep_awake":
      return (
        <>
          <path
            d="M 7.5 9.2 C 6.9 7.8 8.3 6.9 7.7 5.2"
            fill="none"
            stroke={color}
            strokeWidth="1.45"
            strokeLinecap="round"
          />
          <path
            d="M 10.3 9.2 C 9.7 7.5 11.1 6.5 10.5 4.4"
            fill="none"
            stroke={color}
            strokeWidth="1.45"
            strokeLinecap="round"
          />
          <path
            d="M 13.0 9.2 C 12.5 7.9 13.6 7.1 13.2 5.6"
            fill="none"
            stroke={color}
            strokeWidth="1.4"
            strokeLinecap="round"
          />
          <path
            d="M 4.7 11.4 H 15.8 C 16.3 11.4 16.65 11.86 16.58 12.42 C 16.15 15.68 13.55 18.1 10.25 18.1 C 6.95 18.1 4.35 15.68 3.92 12.42 C 3.85 11.86 4.2 11.4 4.7 11.4 Z"
            fill={color}
          />
          <path
            d="M 16.2 12.3 H 17.5 C 18.55 12.3 19.2 13.05 19.05 14.15 C 18.92 15.18 18.1 15.85 17.0 15.85 H 15.6"
            fill="none"
            stroke={color}
            strokeWidth="1.5"
            strokeLinecap="round"
          />
        </>
      );
    default:
      return (
        <>
          <rect x="7.5" y="5.1" width="7.0" height="1.5" rx="0.75" fill={color} />
          <rect x="5.7" y="7.8" width="10.6" height="1.55" rx="0.775" fill={color} />
          <path d={POCKET_STD} fill={color} />
        </>
      );
  }
}

function renderGlyph(state: TrayVisualStateId, color: string) {
  const [scale, cx, cy] = STATE_OPTICAL[state];
  return (
    <g transform={`translate(11 11) scale(${scale}) translate(${-cx} ${-cy})`}>
      {renderGlyphRaw(state, color)}
    </g>
  );
}

export function TrayStatusIcon({
  state,
  iconStyle = "template",
  size = 18,
  className,
}: TrayStatusIconProps) {
  const gradId = useId();
  const isColor = iconStyle === "color";

  return (
    <svg
      width={size}
      height={size}
      viewBox="0 0 22 22"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
      aria-hidden="true"
      className={className}
    >
      {isColor ? (
        <>
          <defs>
            <linearGradient id={gradId} x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#488CF4" />
              <stop offset="100%" stopColor="#1C4DB1" />
            </linearGradient>
          </defs>
          <rect x="2.5" y="2.5" width="17" height="17" rx="4.3" fill={`url(#${gradId})`} />
          <g transform="translate(11 11) scale(0.72) translate(-11 -11)">
            {renderGlyph(state, "#FFFFFF")}
          </g>
        </>
      ) : (
        renderGlyph(state, "currentColor")
      )}
    </svg>
  );
}
