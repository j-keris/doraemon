const MAC_MODIFIER_SYMBOLS: Record<string, string> = {
  cmdorctrl: "⌘",
  commandorcontrol: "⌘",
  cmd: "⌘",
  command: "⌘",
  super: "⌘",
  meta: "⌘",
  ctrl: "⌃",
  control: "⌃",
  alt: "⌥",
  option: "⌥",
  opt: "⌥",
  shift: "⇧",
};

const NON_MAC_MODIFIER_LABELS: Record<string, string> = {
  cmdorctrl: "Ctrl",
  commandorcontrol: "Ctrl",
  cmd: "Win",
  command: "Win",
  super: "Win",
  meta: "Win",
  ctrl: "Ctrl",
  control: "Ctrl",
  alt: "Alt",
  option: "Alt",
  opt: "Alt",
  shift: "Shift",
};

const SPECIAL_KEY_LABELS: Record<string, string> = {
  left: "←",
  arrowleft: "←",
  right: "→",
  arrowright: "→",
  up: "↑",
  arrowup: "↑",
  down: "↓",
  arrowdown: "↓",
  space: "Space",
  enter: "↵",
  return: "↵",
  tab: "⇥",
  backspace: "⌫",
  delete: "Del",
  escape: "Esc",
  esc: "Esc",
  minus: "-",
  equal: "=",
  slash: "/",
  backslash: "\\",
  comma: ",",
  period: ".",
  bracketleft: "[",
  bracketright: "]",
  backquote: "`",
  semicolon: ";",
  quote: "'",
};

export function detectIsMac(): boolean {
  if (typeof navigator === "undefined") return false;
  return /mac/i.test(navigator.platform || navigator.userAgent);
}

export function isDoubleTapShortcut(value: string): boolean {
  const parts = value
    .split("+")
    .map((p) => p.trim().toLowerCase())
    .filter(Boolean);
  return parts.length === 2 && parts[0] === parts[1];
}

export function formatShortcutToken(token: string, isMac: boolean): string {
  const trimmed = token.trim();
  if (!trimmed) return "";
  const lower = trimmed.toLowerCase();
  const modMap = isMac ? MAC_MODIFIER_SYMBOLS : NON_MAC_MODIFIER_LABELS;
  if (modMap[lower]) return modMap[lower];
  if (SPECIAL_KEY_LABELS[lower]) return SPECIAL_KEY_LABELS[lower];
  if (/^[a-z]$/i.test(trimmed)) return trimmed.toUpperCase();
  if (/^f([1-9]|1[0-9]|2[0-4])$/i.test(trimmed)) return trimmed.toUpperCase();
  return trimmed;
}

export function shortcutKeyTokens(value: string, isMac: boolean): string[] {
  if (!value.trim()) return [];
  return value
    .split("+")
    .map((part) => formatShortcutToken(part, isMac))
    .filter(Boolean);
}

export function formatShortcutDisplay(value: string, isMac: boolean): string {
  const tokens = shortcutKeyTokens(value, isMac);
  if (tokens.length === 0) return "未绑定";
  if (isDoubleTapShortcut(value)) {
    return isMac ? `${tokens[0]} ${tokens[1]}` : `双击 ${tokens[0]}`;
  }
  return isMac ? tokens.join(" ") : tokens.join(" + ");
}
