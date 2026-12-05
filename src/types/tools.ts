export type ToolCategory = "system" | "media" | "dev" | "daily";

export type ToolId =
  // System Core (1-7)
  | "clipboard"
  | "screenshot"
  | "pin"
  | "color-picker"
  | "ocr"
  | "command-palette"
  | "snippets"
  // Media & Files (8-13)
  | "image-converter"
  | "qrcode"
  | "icon-generator"
  | "batch-rename"
  | "file-hash"
  | "screen-recorder"
  // Dev & Text (14-22)
  | "json-tool"
  | "codec"
  | "timestamp"
  | "text-diff"
  | "regex-tester"
  | "id-password"
  | "cron-parser"
  | "color-studio"
  | "base-unit"
  // Daily (23-29)
  | "sticky-notes"
  | "translator"
  | "keep-awake"
  | "pomodoro"
  | "network-hosts"
  | "calculator"
  | "window-manager"
  // Settings
  | "settings";

export interface ToolMeta {
  id: ToolId;
  number: number; // 1..29, 0 for settings
  name: string;
  enName: string;
  description: string;
  category: ToolCategory | "app";
  icon: string;
  keywords: string[];
  requiresMacPermission?: ("screen_recording" | "accessibility")[];
  nativeEnhanced?: boolean;
}

export interface TranslatorConfig {
  provider: "mymemory" | "openai" | "deepl" | "libretranslate" | string;
  apiUrl: string;
  apiKey: string;
  model: string;
}

export interface AppSettings {
  theme: "system" | "light" | "dark";
  launchAtLogin: boolean;
  minimizeToTray: boolean;
  startMinimized: boolean;
  clipboardMaxItems: number;
  clipboardPollMs: number;
  clipboardIgnoredApps: string[];
  disabledTools: string[];
  shortcuts: Record<string, string>;
  translator: TranslatorConfig;
}

export interface PermissionStatus {
  screenRecording: "granted" | "denied" | "unknown" | "not_required" | string;
  accessibility: "granted" | "denied" | "unknown" | "not_required" | string;
}

export interface PlatformInfo {
  os: string;
  arch: string;
  permissions: PermissionStatus;
  hasFfmpeg: boolean;
  hasTesseract: boolean;
  hasSwift: boolean;
  dataDir: string;
}

export interface ClipboardItem {
  id: string;
  kind: "text" | "code" | "image" | "file" | string;
  content: string;
  preview: string;
  imagePath?: string | null;
  imageWidth?: number | null;
  imageHeight?: number | null;
  sourceApp?: string | null;
  hash: string;
  pinned: boolean;
  charCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface ScreenRegion {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface DetectedWindow {
  id: number;
  pid: number;
  owner: string;
  title: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface CaptureSnapshot {
  id: string;
  dataUrl: string;
  width: number;
  height: number;
  path: string;
  mode: string;
  displayLabel?: string | null;
  displayX?: number;
  displayY?: number;
  displayWidth?: number;
  displayHeight?: number;
  scaleFactor?: number;
  windows?: DetectedWindow[];
}

export interface PinItem {
  id: string;
  windowLabel: string;
  title: string;
  dataUrl: string;
  width: number;
  height: number;
  clickThrough: boolean;
  createdAt: number;
}

export interface ColorHistoryItem {
  id: string;
  hex: string;
  label?: string | null;
  createdAt: number;
}

export interface OcrResult {
  text: string;
  lines: string[];
  engine: string;
  durationMs: number;
}

export interface SnippetItem {
  id: string;
  title: string;
  keyword: string;
  category: string;
  content: string;
  useCount: number;
  createdAt: number;
  updatedAt: number;
}

export interface SnippetInput {
  id?: string | null;
  title: string;
  keyword: string;
  category: string;
  content: string;
}

export interface ImageConvertRequest {
  inputPaths: string[];
  outputDir: string;
  format: "png" | "jpeg" | "webp" | "bmp" | "gif";
  quality: number;
  resizeWidth?: number | null;
  resizeHeight?: number | null;
  scalePercent?: number | null;
  keepAspect: boolean;
  suffix?: string | null;
}

export interface ImageConvertResult {
  inputPath: string;
  outputPath: string;
  originalBytes: number;
  outputBytes: number;
  width: number;
  height: number;
  error?: string | null;
}

export interface IconGenRequest {
  inputPath: string;
  outputDir: string;
  sizes: number[];
  generateIco: boolean;
  generateIcns: boolean;
  generateManifest: boolean;
}

export interface IconGenResult {
  outputDir: string;
  generatedFiles: string[];
  manifestJson?: string | null;
}

export interface StartRecordingRequest {
  format: "gif" | "mp4";
  outputPath: string;
  region?: ScreenRegion | null;
  fps: number;
  maxWidth?: number | null;
  maxSeconds?: number | null;
}

export interface RecorderStatus {
  recording: boolean;
  format?: string | null;
  outputPath?: string | null;
  startedAt?: number | null;
  frameCount: number;
  hasFfmpeg: boolean;
  engine: string;
}

export interface RecordingResult {
  outputPath: string;
  format: string;
  bytes: number;
  durationMs: number;
  frameCount: number;
}

export interface FileEntryInfo {
  path: string;
  dir: string;
  name: string;
  stem: string;
  ext: string;
  size: number;
}

export interface RenamePair {
  from: string;
  to: string;
}

export interface BatchRenameResult {
  renamed: number;
  skipped: number;
  errors: string[];
  canUndo: boolean;
}

export interface FileHashResult {
  label: string;
  size: number;
  md5: string;
  sha1: string;
  sha256: string;
  sha512: string;
  crc32: string;
  durationMs: number;
  error?: string | null;
}

export interface StickyNote {
  id: string;
  title: string;
  content: string;
  color: "yellow" | "blue" | "green" | "pink" | "purple" | "gray" | string;
  pinned: boolean;
  opacity: number;
  createdAt: number;
  updatedAt: number;
}

export interface StickyNoteInput {
  id?: string | null;
  title: string;
  content: string;
  color: string;
  pinned?: boolean | null;
  opacity?: number | null;
}

export interface TranslateRequest {
  text: string;
  sourceLang: string;
  targetLang: string;
  config?: TranslatorConfig | null;
}

export interface TranslateResult {
  translatedText: string;
  detectedLang?: string | null;
  provider: string;
  durationMs: number;
}

export interface TranslationHistoryItem {
  id: string;
  sourceLang: string;
  targetLang: string;
  sourceText: string;
  translatedText: string;
  provider: string;
  createdAt: number;
}

export interface KeepAwakeStatus {
  active: boolean;
  preventDisplay: boolean;
  startedAt?: number | null;
  expiresAt?: number | null;
  backend: string;
}

export interface PomodoroDayStat {
  day: string;
  count: number;
  minutes: number;
}

export interface PomodoroStats {
  todayCount: number;
  todayMinutes: number;
  totalCount: number;
  totalMinutes: number;
  recentDays: PomodoroDayStat[];
}

export interface PortInfo {
  protocol: string;
  address: string;
  port: number;
  pid: number;
  processName: string;
  user: string;
}

export interface HostsProfile {
  id: string;
  name: string;
  content: string;
  enabled: boolean;
  updatedAt: number;
}

export interface HostsProfileInput {
  id?: string | null;
  name: string;
  content: string;
  enabled: boolean;
}

export interface HostsPayload {
  hostsPath: string;
  systemContent: string;
  profiles: HostsProfile[];
}

export interface NetworkInterfaceInfo {
  name: string;
  ipv4: string[];
  ipv6: string[];
}

export interface NetworkInfo {
  hostname: string;
  interfaces: NetworkInterfaceInfo[];
  dnsServers: string[];
  publicIp?: string | null;
}

export interface ToolHandoff {
  target: ToolId;
  imageDataUrl?: string;
  text?: string;
  colorHex?: string;
  timestamp: number;
}

export const DEFAULT_SETTINGS: AppSettings = {
  theme: "system",
  launchAtLogin: false,
  minimizeToTray: true,
  startMinimized: false,
  clipboardMaxItems: 500,
  clipboardPollMs: 600,
  clipboardIgnoredApps: [
    "1Password",
    "Bitwarden",
    "KeePassXC",
    "Keychain Access",
    "Passwords",
  ],
  disabledTools: [],
  shortcuts: {
    palette: "CmdOrCtrl+Shift+Space",
    clipboard: "CmdOrCtrl+Shift+V",
    screenshot: "CmdOrCtrl+Shift+A",
    color_picker: "CmdOrCtrl+Shift+C",
    ocr: "CmdOrCtrl+Shift+O",
    pin_clipboard: "CmdOrCtrl+Shift+P",
    win_left: "Alt+Ctrl+Left",
    win_right: "Alt+Ctrl+Right",
    win_max: "Alt+Ctrl+Up",
    win_center: "Alt+Ctrl+C",
  },
  translator: {
    provider: "mymemory",
    apiUrl: "https://api.openai.com/v1/chat/completions",
    apiKey: "",
    model: "gpt-4o-mini",
  },
};
