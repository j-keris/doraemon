export type ToolCategory = "system" | "media" | "dev" | "daily";

export type ToolId =
  // System Core (1-7, 32-33)
  | "clipboard"
  | "screenshot"
  | "pin"
  | "color-picker"
  | "ocr"
  | "command-palette"
  | "snippets"
  | "menubar"
  | "vpn"
  // Media & Files (8-13)
  | "image-converter"
  | "qrcode"
  | "icon-generator"
  | "batch-rename"
  | "file-hash"
  | "file-sync"
  | "screen-recorder"
  // Dev & Text (14-22)
  | "json-tool"
  | "codec"
  | "timestamp"
  | "text-diff"
  | "regex-tester"
  | "id-password"
  | "two-fa"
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

export type PermissionKind =
  | "screen_recording"
  | "accessibility"
  | "input_monitoring"
  | "notifications";

export interface ToolMeta {
  id: ToolId;
  number: number; // 1..32, 0 for settings
  name: string;
  enName: string;
  description: string;
  category: ToolCategory | "app";
  icon: string;
  keywords: string[];
  requiresMacPermission?: PermissionKind[];
  nativeEnhanced?: boolean;
}

export interface TranslatorConfig {
  provider: "ai" | "mymemory" | "openai" | "ollama" | "deepl" | "libretranslate" | string;
  apiUrl: string;
  apiKey: string;
  model: string;
}

export interface TranslatorApiKeyStatus {
  provider: string;
  hasKey: boolean;
  masked: string;
  storage: "keychain" | "local" | string;
  configuredProviders: string[];
}

export interface TranslateBridgeStatus {
  running: boolean;
  port: number;
  token: string;
  connectedClients: number;
  lastBrowser: string;
  extensionDir: string;
  extensionExported: boolean;
  defaultDownloadDir: string;
  cacheEntries: number;
  aiConfigured: boolean;
  model: string;
}

export interface MenubarConfig {
  enabled: boolean;
  iconStyle: "template" | "color" | string;
  leftClickAction: "popover" | "menu" | "main" | string;
  hideDockIcon: boolean;
  showDockWhenMainOpen: boolean;
  titleMode: "compact" | "icon_only" | string;
  titleShowPomodoro: boolean;
  titleShowPomodoroText: boolean;
  titleShowKeepAwake: boolean;
  titleShowSync: boolean;
  titleShowRecorder: boolean;
  statusShowMultiDot: boolean;
  hiddenBarEnabled: boolean;
  hiddenBarCollapsed: boolean;
  hiddenBarMode: "subbar" | "inline" | string;
  hiddenBarSubbarShape: "pill" | "card" | string;
  hiddenBarTriggerStyle: "chevron" | "dots" | "slash" | "caret" | string;
  hiddenBarAlwaysHiddenEnabled: boolean;
  hiddenBarHoverExpand: boolean;
  hiddenBarAutoCollapseSecs: number;
  hiddenBarCompactSpacing: boolean;
}

export interface IBarStatusItem {
  windowId: number;
  pid: number;
  ownerName: string;
  title: string;
  bundleId: string;
  zone: "visible" | "hidden" | "always_hidden" | string;
  x: number;
  y: number;
  width: number;
  height: number;
  iconDataUrl: string;
  isNativeIcon: boolean;
}

export interface IBarScanSnapshot {
  enabled: boolean;
  screenRecording: boolean;
  accessibility: boolean;
  separatorX: number;
  toggleX: number;
  alwaysHiddenEnabled: boolean;
  items: IBarStatusItem[];
}

export interface IBarWindowPayload {
  seq: number;
  shape: "pill" | "card" | string;
  compact: boolean;
  autoCollapseSecs: number;
  pinned: boolean;
  screenRecording: boolean;
  accessibility: boolean;
  items: IBarStatusItem[];
  alwaysHiddenCount: number;
}

export interface SyncGlobalConfig {
  enabled: boolean;
  listenPort: number;
  deviceId: string;
  deviceName: string;
  trashRetentionDays: number;
  trashMaxMb: number;
  massDeleteGuardCount: number;
  massDeleteGuardRatio: number;
}

export interface AiConfig {
  baseUrl: string;
  model: string;
  selectionEnabled: boolean;
  selectionUseCmdCFallback: boolean;
  selectionMinChars: number;
  selectionAppMode: "blacklist" | "whitelist" | string;
  selectionIgnoredApps: string[];
  selectionAllowedApps: string[];
}

export interface SelectableAppInfo {
  name: string;
  bundleId: string;
  running: boolean;
}

export interface AiKeyStatus {
  hasKey: boolean;
  masked: string;
  storage: "keychain" | "local" | string;
}

export interface AiChatMessage {
  role: "system" | "user" | "assistant";
  content: string;
}

export interface AiStreamEvent {
  requestId: string;
  kind: "delta" | "reasoning" | "done" | "error" | "aborted" | string;
  text?: string | null;
  error?: string | null;
}

export interface AiTestResult {
  ok: boolean;
  latencyMs: number;
  reply: string;
  error?: string | null;
}

export interface AiPopupOpenedPayload {
  seq: number;
  mode: "bar" | "panel" | string;
  text: string;
  truncated: boolean;
  sourceApp: string;
  action?: string | null;
  hasApiKey: boolean;
  isLocalEndpoint: boolean;
  model: string;
  baseUrl: string;
  pinned: boolean;
  hasTargetApp: boolean;
  accessibilityTrusted: boolean;
  openedAt: number;
}

export interface AppSettings {
  theme: "system" | "light" | "dark";
  launchAtLogin: boolean;
  autoConnectVpn: boolean;
  minimizeToTray: boolean;
  startMinimized: boolean;
  clipboardMaxItems: number;
  clipboardPollMs: number;
  clipboardIgnoredApps: string[];
  disabledTools: string[];
  shortcuts: Record<string, string>;
  translator: TranslatorConfig;
  menubar: MenubarConfig;
  sync: SyncGlobalConfig;
  ai: AiConfig;
}

export interface PermissionStatus {
  screenRecording: "granted" | "denied" | "unknown" | "not_required" | string;
  accessibility: "granted" | "denied" | "unknown" | "not_required" | string;
  inputMonitoring: "granted" | "denied" | "unknown" | "not_required" | string;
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

export interface SigningCertStatus {
  name: string;
  sha1: string;
  validFrom: string;
  validUntil: string;
  status: "trusted" | "installed_untrusted" | "not_installed" | "not_required" | "unknown" | string;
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
  sourceBundle?: string | null;
  hash: string;
  pinned: boolean;
  charCount: number;
  byteSize?: number;
  useCount?: number;
  createdAt: number;
  updatedAt: number;
}

export interface ClipboardPasteResult {
  success: boolean;
  copied: boolean;
  pasted: boolean;
  trusted: boolean;
  reason?: string | null;
  error?: string | null;
  item?: ClipboardItem | null;
}

export interface ClipboardWindowOpenedPayload {
  seq: number;
  openedAt: number;
  accessibilityTrusted: boolean;
  pinned: boolean;
  hasTargetApp: boolean;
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
  frameKey?: string | null;
  captureGen?: number;
  displayLabel?: string | null;
  displayX?: number;
  displayY?: number;
  displayWidth?: number;
  displayHeight?: number;
  scaleFactor?: number;
  initialCursorX?: number | null;
  initialCursorY?: number | null;
  windows?: DetectedWindow[];
}

export interface CaptureOverlayState {
  captureGen: number;
  phase: "opening" | "ready" | "closed";
  snapshot: CaptureSnapshot | null;
}

export interface PinItem {
  id: string;
  windowLabel: string;
  title: string;
  dataUrl: string;
  imagePath?: string | null;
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

export interface OcrBlock {
  text: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface OcrResult {
  text: string;
  lines: string[];
  blocks?: OcrBlock[];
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

export interface TailscalePeerCandidate {
  nodeId: string;
  hostName: string;
  dnsName: string;
  os: string;
  ips: string[];
  online: boolean;
  direct: boolean;
  relay?: string | null;
  curAddr?: string | null;
  alreadyPaired: boolean;
}

export interface TailscaleStatus {
  installed: boolean;
  cliPath?: string | null;
  running: boolean;
  backendState: string;
  selfNodeId?: string | null;
  selfHostName?: string | null;
  selfDnsName?: string | null;
  selfIps: string[];
  serverListening: boolean;
  serverBindAddr?: string | null;
  serverError?: string | null;
  peers: TailscalePeerCandidate[];
  error?: string | null;
}

export interface SyncPairingCode {
  code: string;
  expiresAt: number;
  address: string;
  port: number;
  deviceName: string;
}

export interface SyncPeer {
  id: string;
  name: string;
  tailscaleNodeId?: string | null;
  address: string;
  port: number;
  lastSeenAt?: number | null;
  createdAt: number;
}

export interface SyncPeerPingResult {
  peerId: string;
  reachable: boolean;
  latencyMs?: number | null;
  remoteName?: string | null;
  error?: string | null;
}

export interface RemoteFolderOffer {
  id: string;
  name: string;
  mode: string;
  ignorePatterns: string[];
  alreadyBound: boolean;
}

export interface SyncFolder {
  id: string;
  peerId: string;
  peerName: string;
  name: string;
  localPath: string;
  mode: "bidirectional" | "send_only" | "receive_only" | string;
  conflictPolicy: "keep_both" | "newer_wins" | "manual" | string;
  ignorePatterns: string[];
  watchEnabled: boolean;
  intervalSecs: number;
  paused: boolean;
  lastSyncAt?: number | null;
  lastStatus: "idle" | "syncing" | "ok" | "conflict" | "guard_blocked" | "paused" | "error" | string;
  lastError?: string | null;
  fileCount: number;
  totalBytes: number;
  conflictCount: number;
  createdAt: number;
}

export interface SyncFolderInput {
  id?: string | null;
  peerId: string;
  name: string;
  localPath: string;
  mode: string;
  conflictPolicy: string;
  ignorePatterns: string[];
  watchEnabled: boolean;
  intervalSecs: number;
  paused: boolean;
}

export interface SyncActionItem {
  action: string;
  relPath: string;
  fromPath?: string | null;
  bytes: number;
  reason: string;
}

export interface SyncPlanPreview {
  folderId: string;
  folderName: string;
  isInitialSync: boolean;
  uploads: number;
  downloads: number;
  deletesRemote: number;
  deletesLocal: number;
  moves: number;
  conflicts: number;
  converged: number;
  transferBytes: number;
  massDeleteTriggered: boolean;
  massDeleteReason?: string | null;
  actions: SyncActionItem[];
}

export interface SyncRunResult {
  folderId: string;
  status: string;
  uploaded: number;
  downloaded: number;
  deletedRemote: number;
  deletedLocal: number;
  moved: number;
  conflicts: number;
  transferredBytes: number;
  durationMs: number;
  message: string;
  plan?: SyncPlanPreview | null;
}

export interface SyncProgressEvent {
  folderId: string;
  folderName: string;
  phase: string;
  currentFile?: string | null;
  doneFiles: number;
  totalFiles: number;
  doneBytes: number;
  totalBytes: number;
  message?: string | null;
}

export interface SyncConflictItem {
  id: string;
  folderId: string;
  folderName: string;
  relPath: string;
  conflictPath: string;
  localSize: number;
  localMtimeMs: number;
  conflictSize: number;
  conflictMtimeMs: number;
  isText: boolean;
  createdAt: number;
}

export interface SyncConflictDiffPayload {
  relPath: string;
  conflictPath: string;
  localText: string;
  conflictText: string;
  truncated: boolean;
}

export interface SyncTrashItem {
  id: string;
  folderId: string;
  folderName: string;
  relPath: string;
  trashPath: string;
  size: number;
  deletedAt: number;
  reason: string;
}

export interface SyncLogItem {
  id: string;
  folderId: string;
  level: string;
  action: string;
  relPath?: string | null;
  bytes: number;
  detail?: string | null;
  createdAt: number;
}

export interface SyncOverviewStatus {
  enabled: boolean;
  serverListening: boolean;
  tailscaleRunning: boolean;
  selfIp?: string | null;
  peerCount: number;
  onlinePeerCount: number;
  folderCount: number;
  activeSyncCount: number;
  conflictCount: number;
  errorCount: number;
  lastSyncAt?: number | null;
  badge: "idle" | "syncing" | "conflict" | "error" | "offline" | string;
}

export interface MenubarStatusSnapshot {
  keepAwake: KeepAwakeStatus;
  recorder: RecorderStatus;
  pomodoroTitle?: string | null;
  sync: SyncOverviewStatus;
}

export interface VpnFile {
  name: string;
  content: string;
}

export interface VpnInput {
  id?: string;
  name: string;
  files?: VpnFile[];
  username?: string;
  password?: string;
  routes: string[];
  autoReconnect: boolean;
  autoConnect?: boolean;
}

export interface VpnTrafficPoint {
  time: number;
  download: number;
  upload: number;
}

export interface VpnConnection {
  id: string;
  name: string;
  routes: string[];
  autoReconnect: boolean;
  autoConnect: boolean;
  status: string;
  phase: string;
  detail: string;
  error: string;
  received: number;
  sent: number;
  upload: number;
  download: number;
  connectedAt: number | null;
  disconnectedAt: number | null;
  warnings: string[];
  logs?: string[];
  logCount: number;
  discoveredRoutes: string[];
  trafficSession: number;
  sampleCount: number;
  history: VpnTrafficPoint[];
}

export interface VpnTrafficUpdate extends Pick<
  VpnConnection,
  "id" | "trafficSession" | "sampleCount" | "received" | "sent" | "upload" | "download" | "logCount"
> {
  samples: VpnTrafficPoint[];
}

export interface VpnEditPayload {
  files: VpnFile[];
  username: string;
}

export interface VpnHelperStatus {
  installed: boolean;
  version: string | null;
  outdated: boolean;
}

export interface VpnBinaryInfo {
  binary?: string | null;
  version?: string | null;
  error?: string | null;
}

export interface VpnDiagnostics {
  binary: VpnBinaryInfo;
  defaultRoute: string;
  routeTable: string;
  helper: VpnHelperStatus;
}

export interface VpnLogLinePayload {
  id: string;
  line: string;
  logCount: number;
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
  autoConnectVpn: false,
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
    ai_analyze: "CmdOrCtrl+Shift+E",
    hidden_bar: "CmdOrCtrl+Alt+H",
    screenshot: "CmdOrCtrl+Shift+A",
    color_picker: "CmdOrCtrl+Shift+C",
    ocr: "CmdOrCtrl+Shift+O",
    screen_translate: "CmdOrCtrl+Alt+T",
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
  menubar: {
    enabled: true,
    iconStyle: "template",
    leftClickAction: "popover",
    hideDockIcon: false,
    showDockWhenMainOpen: true,
    titleMode: "compact",
    titleShowPomodoro: true,
    titleShowPomodoroText: false,
    titleShowKeepAwake: true,
    titleShowSync: true,
    titleShowRecorder: true,
    statusShowMultiDot: true,
    hiddenBarEnabled: false,
    hiddenBarCollapsed: false,
    hiddenBarMode: "subbar",
    hiddenBarSubbarShape: "pill",
    hiddenBarTriggerStyle: "chevron",
    hiddenBarAlwaysHiddenEnabled: false,
    hiddenBarHoverExpand: true,
    hiddenBarAutoCollapseSecs: 5,
    hiddenBarCompactSpacing: false,
  },
  sync: {
    enabled: false,
    listenPort: 39421,
    deviceId: "",
    deviceName: "",
    trashRetentionDays: 14,
    trashMaxMb: 1024,
    massDeleteGuardCount: 20,
    massDeleteGuardRatio: 0.5,
  },
  ai: {
    baseUrl: "https://api.openai.com/v1",
    model: "gpt-4o-mini",
    selectionEnabled: true,
    selectionUseCmdCFallback: true,
    selectionMinChars: 2,
    selectionAppMode: "blacklist",
    selectionIgnoredApps: [
      "1Password",
      "Bitwarden",
      "KeePassXC",
      "Keychain Access",
      "Passwords",
    ],
    selectionAllowedApps: [],
  },
};
