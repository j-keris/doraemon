import { convertFileSrc, invoke } from "@tauri-apps/api/core";
import type {
  AiChatMessage,
  AiKeyStatus,
  AiPopupOpenedPayload,
  AiTestResult,
  AppSettings,
  BatchRenameResult,
  CaptureOverlayState,
  CaptureRect,
  CaptureSnapshot,
  ClipboardItem,
  ClipboardPasteResult,
  ClipboardWindowOpenedPayload,
  ColorHistoryItem,
  FileEntryInfo,
  FileHashResult,
  HostsPayload,
  HostsProfile,
  HostsProfileInput,
  IBarScanSnapshot,
  IBarWindowPayload,
  IconGenRequest,
  IconGenResult,
  ImageConvertRequest,
  ImageConvertResult,
  KeepAwakeStatus,
  MenubarStatusSnapshot,
  NetworkInfo,
  OcrResult,
  PinItem,
  PlatformInfo,
  PomodoroStats,
  PortInfo,
  RecorderStatus,
  RecordingResult,
  RemoteFolderOffer,
  RenamePair,
  ScreenRegion,
  SelectableAppInfo,
  SigningCertStatus,
  SnippetInput,
  SnippetItem,
  StartRecordingRequest,
  StickyNote,
  StickyNoteInput,
  SyncConflictDiffPayload,
  SyncConflictItem,
  SyncFolder,
  SyncFolderInput,
  SyncLogItem,
  SyncOverviewStatus,
  SyncPairingCode,
  SyncPeer,
  SyncPeerPingResult,
  SyncPlanPreview,
  SyncRunResult,
  SyncTrashItem,
  TailscaleStatus,
  TranslateRequest,
  TranslateResult,
  TranslateBridgeStatus,
  TranslationHistoryItem,
  TranslatorApiKeyStatus,
  VpnConnection,
  VpnDiagnostics,
  VpnEditPayload,
  VpnHelperStatus,
  VpnInput,
} from "@/types/tools";

export function isTauri(): boolean {
  return (
    typeof window !== "undefined" &&
    ("__TAURI_INTERNALS__" in window || "__TAURI__" in window)
  );
}

export function toAssetUrl(path?: string | null): string | null {
  if (!path || !isTauri()) return null;
  return convertFileSrc(path);
}

export async function copyText(text: string): Promise<void> {
  if (isTauri()) {
    await invoke("copy_text_to_clipboard", { text });
    return;
  }
  await navigator.clipboard.writeText(text);
}

export async function copySensitiveText(text: string): Promise<boolean> {
  try {
    if (isTauri()) {
      await api.copySensitiveText(text);
      return true;
    }
    if (typeof navigator !== "undefined" && navigator.clipboard?.writeText) {
      await navigator.clipboard.writeText(text);
      return true;
    }
    return false;
  } catch (err) {
    console.warn("copySensitiveText failed:", err);
    return false;
  }
}

export async function copyImageDataUrl(dataUrl: string): Promise<void> {
  if (isTauri()) {
    await invoke("copy_image_base64_to_clipboard", { dataUrl });
    return;
  }
  const res = await fetch(dataUrl);
  const blob = await res.blob();
  await navigator.clipboard.write([new ClipboardItem({ [blob.type]: blob })]);
}

export async function sendDesktopNotification(title: string, body: string): Promise<void> {
  if (isTauri()) {
    const mod = await import("@tauri-apps/plugin-notification");
    let granted = await mod.isPermissionGranted();
    if (!granted) {
      const permission = await mod.requestPermission();
      granted = permission === "granted";
    }
    if (granted) {
      mod.sendNotification({ title, body });
    }
    return;
  }
  if (typeof Notification !== "undefined" && Notification.permission === "granted") {
    new Notification(title, { body });
  }
}

export async function pickFiles(options?: {
  multiple?: boolean;
  directory?: boolean;
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
}): Promise<string[] | null> {
  if (!isTauri()) return null;
  const { open } = await import("@tauri-apps/plugin-dialog");
  const result = await open({
    multiple: options?.multiple ?? false,
    directory: options?.directory ?? false,
    title: options?.title,
    defaultPath: options?.defaultPath,
    filters: options?.filters,
  });
  if (!result) return null;
  return Array.isArray(result) ? result : [result];
}

export async function pickSavePath(options?: {
  title?: string;
  defaultPath?: string;
  filters?: { name: string; extensions: string[] }[];
}): Promise<string | null> {
  if (!isTauri()) return null;
  const { save } = await import("@tauri-apps/plugin-dialog");
  const result = await save(options);
  return result ?? null;
}

export async function revealInFileManager(path: string): Promise<void> {
  if (!isTauri()) return;
  const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
  await revealItemInDir(path);
}

export async function openExternalUrl(url: string): Promise<void> {
  if (isTauri()) {
    const { openUrl } = await import("@tauri-apps/plugin-opener");
    await openUrl(url);
    return;
  }
  window.open(url, "_blank", "noopener,noreferrer");
}

export const api = {
  // System & Settings
  getSettings: () => invoke<AppSettings>("get_settings"),
  saveSettings: (settings: AppSettings, applyAutostart = false) =>
    invoke<AppSettings>("save_settings", { settings, applyAutostart }),
  getPlatformInfo: () => invoke<PlatformInfo>("get_platform_info"),
  openPermissionSettings: (
    kind: "screen_recording" | "accessibility" | "input_monitoring" | "notifications",
  ) => invoke<void>("open_permission_settings", { kind }),
  openPermissionsPage: (
    kind?: "screen_recording" | "accessibility" | "input_monitoring" | "notifications",
  ) => invoke<void>("open_permissions_page", { kind: kind ?? null }),
  getSigningCertStatus: () => invoke<SigningCertStatus>("get_signing_cert_status"),
  exportSigningCert: (path: string) => invoke<string>("export_signing_cert", { path }),
  openSigningCertInKeychain: (openCert = true) =>
    invoke<string>("open_signing_cert_in_keychain", { openCert }),
  applyWindowPreset: (preset: string) => invoke<string>("apply_window_preset", { preset }),
  showMainWindow: (toolId?: string | null) => invoke<void>("show_main_window", { toolId: toolId ?? null }),
  revealTransparentWindow: (seq?: number | null) =>
    invoke<boolean>("reveal_transparent_window", { seq: seq ?? null }),
  togglePaletteWindow: () => invoke<void>("toggle_palette_window"),
  toggleClipboardWindow: () => invoke<void>("toggle_clipboard_window"),
  getClipboardWindowState: () =>
    invoke<ClipboardWindowOpenedPayload | null>("get_clipboard_window_state"),
  hideClipboardWindow: (restoreFocus = true) =>
    invoke<void>("hide_clipboard_window", { restoreFocus }),
  setClipboardWindowExpanded: (expanded: boolean) =>
    invoke<boolean>("set_clipboard_window_expanded", { expanded }),
  setClipboardWindowPinned: (pinned: boolean) =>
    invoke<boolean>("set_clipboard_window_pinned", { pinned }),
  setClipboardPasteStackActive: (active: boolean) =>
    invoke<boolean>("set_clipboard_paste_stack_active", { active }),
  toggleMenubarWindow: () => invoke<void>("toggle_menubar_window"),
  toggleMenubarHiddenIcons: () => invoke<boolean>("toggle_menubar_hidden_icons"),
  getMenubarStatus: () => invoke<MenubarStatusSnapshot>("get_menubar_status"),
  openCaptureWindow: (mode: "screenshot" | "color" | "ocr" | "qr") =>
    invoke<CaptureSnapshot>("open_capture_window", { mode }),
  setCaptureWindowsSuspended: (suspended: boolean) =>
    invoke<void>("set_capture_windows_suspended", { suspended }),
  getLastCapture: () => invoke<CaptureSnapshot | null>("get_last_capture"),
  getCaptureSnapshot: (label?: string | null) =>
    invoke<CaptureSnapshot | null>("get_capture_snapshot", { label: label ?? null }),
  getCaptureOverlayState: (label?: string | null) =>
    invoke<CaptureOverlayState>("get_capture_overlay_state", { label: label ?? null }),
  closeAllCaptureWindows: (restoreMain = true) =>
    invoke<void>("close_all_capture_windows", { restoreMain }),
  inspectCaptureElement: (params: {
    pid: number;
    globalX: number;
    globalY: number;
    displayX: number;
    displayY: number;
    displayWidth: number;
    displayHeight: number;
  }) => invoke<CaptureRect[]>("inspect_capture_element", params),
  closeWindowByLabel: (label: string) => invoke<void>("close_window_by_label", { label }),
  exportAppData: () => invoke<string>("export_app_data"),
  importAppData: (json: string, allowAiBaseUrlChange?: boolean) =>
    invoke<void>("import_app_data", {
      json,
      allowAiBaseUrlChange: allowAiBaseUrlChange ?? null,
    }),
  saveTextFile: (path: string, content: string) =>
    invoke<string>("save_text_file", { path, content }),

  // Clipboard (#1)
  listClipboard: (params?: {
    query?: string;
    kind?: string;
    limit?: number;
    pinnedOnly?: boolean;
  }) =>
    invoke<ClipboardItem[]>("list_clipboard", {
      query: params?.query ?? null,
      kind: params?.kind ?? null,
      limit: params?.limit ?? 200,
      pinnedOnly: params?.pinnedOnly ?? false,
    }),
  getClipboardItem: (id: string) => invoke<ClipboardItem>("get_clipboard_item", { id }),
  toggleClipboardPin: (id: string) => invoke<ClipboardItem>("toggle_clipboard_pin", { id }),
  updateClipboardItemText: (id: string, content: string) =>
    invoke<ClipboardItem>("update_clipboard_item_text", { id, content }),
  deleteClipboardItem: (id: string) => invoke<void>("delete_clipboard_item", { id }),
  clearClipboardHistory: (keepPinned: boolean) =>
    invoke<number>("clear_clipboard_history", { keepPinned }),
  copyTextToClipboard: (text: string) => invoke<void>("copy_text_to_clipboard", { text }),
  copySensitiveText: (text: string) => invoke<void>("copy_sensitive_text", { text }),
  copyImageBase64ToClipboard: (dataUrl: string) =>
    invoke<void>("copy_image_base64_to_clipboard", { dataUrl }),
  copyClipboardItem: (id: string, plainText = false) =>
    invoke<void>("copy_clipboard_item", { id, plainText }),
  pasteClipboardItem: (params: {
    id?: string | null;
    plainText?: boolean;
    overrideText?: string | null;
    keepPanelOpen?: boolean;
  }) =>
    invoke<ClipboardPasteResult>("paste_clipboard_item", {
      id: params.id ?? null,
      plainText: params.plainText ?? false,
      overrideText: params.overrideText ?? null,
      keepPanelOpen: params.keepPanelOpen ?? false,
    }),
  getClipboardAppIcons: (bundleIds: string[]) =>
    invoke<Record<string, string>>("get_clipboard_app_icons", { bundleIds }),
  checkClipboardPastePermission: (options?: { prompt?: boolean; openSettings?: boolean }) =>
    invoke<boolean>("check_clipboard_paste_permission", {
      prompt: options?.prompt ?? false,
      openSettings: options?.openSettings ?? false,
    }),
  getClipboardImageDataUrl: (id: string) =>
    invoke<string>("get_clipboard_image_data_url", { id }),
  getCurrentClipboardImage: () => invoke<string | null>("get_current_clipboard_image"),

  // Capture / Pin / Color Picker (#2, #3, #4)
  captureScreen: (mode: "fullscreen" | "interactive" | "window" | "region", region?: ScreenRegion | null) =>
    invoke<CaptureSnapshot>("capture_screen", { mode, region: region ?? null }),
  saveDataUrlImage: (dataUrl: string, path: string) =>
    invoke<string>("save_data_url_image", { dataUrl, path }),
  createPinWindow: (params: {
    imageDataUrl: string;
    title?: string;
    width?: number;
    height?: number;
  }) =>
    invoke<PinItem>("create_pin_window", {
      imageDataUrl: params.imageDataUrl,
      title: params.title ?? null,
      width: params.width ?? null,
      height: params.height ?? null,
    }),
  listPins: () => invoke<PinItem[]>("list_pins"),
  getPinItem: (id: string) => invoke<PinItem | null>("get_pin_item", { id }),
  closePinWindow: (id: string) => invoke<void>("close_pin_window", { id }),
  setPinClickThrough: (id: string, enabled: boolean) =>
    invoke<void>("set_pin_click_through", { id, enabled }),
  listColorHistory: () => invoke<ColorHistoryItem[]>("list_color_history"),
  addColorHistory: (hex: string, label?: string | null) =>
    invoke<ColorHistoryItem>("add_color_history", { hex, label: label ?? null }),
  deleteColorHistory: (id: string) => invoke<void>("delete_color_history", { id }),
  clearColorHistory: () => invoke<void>("clear_color_history"),

  // OCR (#5)
  runOcr: (params: {
    imageDataUrl?: string;
    imagePath?: string;
    languages?: string[];
  }) =>
    invoke<OcrResult>("run_ocr", {
      imageDataUrl: params.imageDataUrl ?? null,
      imagePath: params.imagePath ?? null,
      languages: params.languages ?? null,
    }),

  // Snippets (#7)
  listSnippets: (query?: string, category?: string) =>
    invoke<SnippetItem[]>("list_snippets", {
      query: query ?? null,
      category: category ?? null,
    }),
  upsertSnippet: (input: SnippetInput) => invoke<SnippetItem>("upsert_snippet", { input }),
  deleteSnippet: (id: string) => invoke<void>("delete_snippet", { id }),
  renderAndCopySnippet: (id: string) => invoke<string>("render_and_copy_snippet", { id }),

  // Media (#8, #9, #10, #13)
  convertImages: (req: ImageConvertRequest) =>
    invoke<ImageConvertResult[]>("convert_images", { req }),
  generateQrSvg: (text: string, fg: string, bg: string, ecLevel: string) =>
    invoke<string>("generate_qr_svg", { text, fg, bg, ecLevel }),
  decodeQrImage: (params: { imageDataUrl?: string; imagePath?: string }) =>
    invoke<string[]>("decode_qr_image", {
      imageDataUrl: params.imageDataUrl ?? null,
      imagePath: params.imagePath ?? null,
    }),
  generateAppIcons: (req: IconGenRequest) => invoke<IconGenResult>("generate_app_icons", { req }),
  getRecorderStatus: () => invoke<RecorderStatus>("get_recorder_status"),
  startScreenRecording: (req: StartRecordingRequest) =>
    invoke<RecorderStatus>("start_screen_recording", { req }),
  stopScreenRecording: () => invoke<RecordingResult>("stop_screen_recording"),

  // Files (#11, #12)
  listFolderFiles: (folder: string, recursive = false) =>
    invoke<FileEntryInfo[]>("list_folder_files", { folder, recursive }),
  executeBatchRename: (items: RenamePair[]) =>
    invoke<BatchRenameResult>("execute_batch_rename", { items }),
  undoLastBatchRename: () => invoke<BatchRenameResult>("undo_last_batch_rename"),
  hasUndoBatchRename: () => invoke<boolean>("has_undo_batch_rename"),
  computeFileHashes: (paths: string[]) => invoke<FileHashResult[]>("compute_file_hashes", { paths }),
  computeTextHashes: (text: string) => invoke<FileHashResult>("compute_text_hashes", { text }),

  // Daily (#23-#27)
  listStickyNotes: (query?: string) =>
    invoke<StickyNote[]>("list_sticky_notes", { query: query ?? null }),
  getStickyNote: (id: string) => invoke<StickyNote | null>("get_sticky_note", { id }),
  upsertStickyNote: (input: StickyNoteInput) => invoke<StickyNote>("upsert_sticky_note", { input }),
  deleteStickyNote: (id: string) => invoke<void>("delete_sticky_note", { id }),
  openStickyNoteWindow: (id: string) => invoke<void>("open_sticky_note_window", { id }),
  translateText: (req: TranslateRequest) => invoke<TranslateResult>("translate_text", { req }),
  getTranslatorApiKeyStatus: (provider: string) =>
    invoke<TranslatorApiKeyStatus>("get_translator_api_key_status", { provider }),
  saveTranslatorApiKey: (provider: string, apiKey: string) =>
    invoke<TranslatorApiKeyStatus>("save_translator_api_key", { provider, apiKey }),
  deleteTranslatorApiKey: (provider: string) =>
    invoke<TranslatorApiKeyStatus>("delete_translator_api_key", { provider }),
  listTranslationHistory: (limit = 50) =>
    invoke<TranslationHistoryItem[]>("list_translation_history", { limit }),
  clearTranslationHistory: () => invoke<void>("clear_translation_history"),
  getTranslateBridgeStatus: () =>
    invoke<TranslateBridgeStatus>("get_translate_bridge_status"),
  exportChromeExtension: (
    options?: { targetDir?: string | null; reveal?: boolean } | boolean,
  ) => {
    const reveal = typeof options === "boolean" ? options : (options?.reveal ?? true);
    const targetDir = typeof options === "boolean" ? null : (options?.targetDir ?? null);
    return invoke<string>("export_chrome_extension", { targetDir, reveal });
  },
  lookupTranslationCache: (targetLang: string, sources: string[]) =>
    invoke<Record<string, string>>("lookup_translation_cache", { targetLang, sources }),
  saveTranslationCache: (targetLang: string, entries: Array<[string, string]>) =>
    invoke<void>("save_translation_cache", { targetLang, entries }),
  clearTranslationCache: () => invoke<void>("clear_translation_cache"),
  getKeepAwakeStatus: () => invoke<KeepAwakeStatus>("get_keep_awake_status"),
  setKeepAwake: (enabled: boolean, durationMinutes?: number | null, preventDisplay = true) =>
    invoke<KeepAwakeStatus>("set_keep_awake", {
      enabled,
      durationMinutes: durationMinutes ?? null,
      preventDisplay,
    }),
  getPomodoroStats: () => invoke<PomodoroStats>("get_pomodoro_stats"),
  recordPomodoroSession: (kind: string, durationMinutes: number) =>
    invoke<PomodoroStats>("record_pomodoro_session", { kind, durationMinutes }),
  updateTrayStatus: (title: string | null) => invoke<void>("update_tray_status", { title }),
  listListeningPorts: () => invoke<PortInfo[]>("list_listening_ports"),
  killProcessByPid: (pid: number, force = false) =>
    invoke<void>("kill_process_by_pid", { pid, force }),
  readSystemHosts: () => invoke<HostsPayload>("read_system_hosts"),
  saveHostsProfile: (input: HostsProfileInput) =>
    invoke<HostsProfile>("save_hosts_profile", { input }),
  deleteHostsProfile: (id: string) => invoke<void>("delete_hosts_profile", { id }),
  applySystemHosts: (content: string) => invoke<string>("apply_system_hosts", { content }),
  getNetworkInfo: (fetchPublicIp = false) =>
    invoke<NetworkInfo>("get_network_info", { fetchPublicIp }),

  // Tailscale File Sync (#30)
  getTailscaleStatus: () => invoke<TailscaleStatus>("get_tailscale_status"),
  getSyncOverview: () => invoke<SyncOverviewStatus>("get_sync_overview"),
  restartSyncServer: () => invoke<string | null>("restart_sync_server"),
  startSyncPairing: () => invoke<SyncPairingCode>("start_sync_pairing"),
  pairWithPeer: (params: {
    address: string;
    port: number;
    code: string;
    tailscaleNodeId?: string | null;
  }) =>
    invoke<SyncPeer>("pair_with_peer", {
      address: params.address,
      port: params.port,
      code: params.code,
      tailscaleNodeId: params.tailscaleNodeId ?? null,
    }),
  listSyncPeers: () => invoke<SyncPeer[]>("list_sync_peers"),
  removeSyncPeer: (peerId: string) => invoke<void>("remove_sync_peer", { peerId }),
  pingSyncPeer: (peerId: string) => invoke<SyncPeerPingResult>("ping_sync_peer", { peerId }),
  listRemoteFolders: (peerId: string) =>
    invoke<RemoteFolderOffer[]>("list_remote_folders", { peerId }),
  listSyncFolders: () => invoke<SyncFolder[]>("list_sync_folders"),
  upsertSyncFolder: (input: SyncFolderInput) => invoke<SyncFolder>("upsert_sync_folder", { input }),
  deleteSyncFolder: (folderId: string) => invoke<void>("delete_sync_folder", { folderId }),
  setSyncFolderPaused: (folderId: string, paused: boolean) =>
    invoke<void>("set_sync_folder_paused", { folderId, paused }),
  previewSyncFolder: (folderId: string) =>
    invoke<SyncPlanPreview>("preview_sync_folder", { folderId }),
  runSyncFolder: (
    folderId: string,
    options?: { allowMassDelete?: boolean; conflictOverride?: string | null },
  ) =>
    invoke<SyncRunResult>("run_sync_folder", {
      folderId,
      allowMassDelete: options?.allowMassDelete ?? false,
      conflictOverride: options?.conflictOverride ?? null,
    }),
  runSyncAll: () => invoke<SyncRunResult[]>("run_sync_all"),
  cancelSyncFolder: (folderId: string) => invoke<boolean>("cancel_sync_folder", { folderId }),
  listSyncConflicts: (folderId?: string | null) =>
    invoke<SyncConflictItem[]>("list_sync_conflicts", { folderId: folderId ?? null }),
  getSyncConflictDiff: (conflictId: string) =>
    invoke<SyncConflictDiffPayload>("get_sync_conflict_diff", { conflictId }),
  resolveSyncConflict: (
    conflictId: string,
    choice: "keep_local" | "keep_conflict" | "keep_both",
  ) => invoke<string>("resolve_sync_conflict", { conflictId, choice }),
  listSyncTrash: (folderId?: string | null, limit = 100) =>
    invoke<SyncTrashItem[]>("list_sync_trash", { folderId: folderId ?? null, limit }),
  restoreSyncTrashItem: (trashId: string) =>
    invoke<string>("restore_sync_trash_item", { trashId }),
  purgeSyncTrash: (folderId?: string | null) =>
    invoke<number>("purge_sync_trash", { folderId: folderId ?? null }),
  listSyncLogs: (folderId?: string | null, limit = 150) =>
    invoke<SyncLogItem[]>("list_sync_logs", { folderId: folderId ?? null, limit }),

  // AI selection analysis & OpenAI-compatible streaming
  getAiKeyStatus: () => invoke<AiKeyStatus>("get_ai_key_status"),
  saveAiApiKey: (apiKey: string) => invoke<AiKeyStatus>("save_ai_api_key", { apiKey }),
  importAiKeyFromTranslator: () => invoke<AiKeyStatus>("import_ai_key_from_translator"),
  fetchAiModels: (baseUrl?: string, apiKeyOverride?: string) =>
    invoke<string[]>("fetch_ai_models", {
      baseUrl: baseUrl ?? null,
      apiKeyOverride: apiKeyOverride ?? null,
    }),
  testAiConnection: (params?: {
    baseUrl?: string;
    model?: string;
    apiKeyOverride?: string;
  }) =>
    invoke<AiTestResult>("test_ai_connection", {
      baseUrl: params?.baseUrl ?? null,
      model: params?.model ?? null,
      apiKeyOverride: params?.apiKeyOverride ?? null,
    }),
  startAiChatStream: (requestId: string, messages: AiChatMessage[], temperature?: number) =>
    invoke<void>("start_ai_chat_stream", {
      requestId,
      messages,
      temperature: temperature ?? null,
    }),
  cancelAiStream: (requestId: string) => invoke<boolean>("cancel_ai_stream", { requestId }),
  getAiPopupState: () => invoke<AiPopupOpenedPayload | null>("get_ai_popup_state"),
  openAiPopupWithText: (params: {
    text: string;
    action?: string | null;
    mode?: "bar" | "panel";
    sourceApp?: string | null;
  }) =>
    invoke<void>("open_ai_popup_with_text", {
      text: params.text,
      action: params.action ?? null,
      mode: params.mode ?? "panel",
      sourceApp: params.sourceApp ?? null,
    }),
  hideAiPopup: (restoreFocus = false) => invoke<void>("hide_ai_popup", { restoreFocus }),
  setAiPopupMode: (mode: "bar" | "panel") => invoke<boolean>("set_ai_popup_mode", { mode }),
  setAiPopupPinned: (pinned: boolean) => invoke<boolean>("set_ai_popup_pinned", { pinned }),
  pasteAiResult: (text: string) => invoke<boolean>("paste_ai_result", { text }),
  triggerAiSelectionShortcut: () => invoke<void>("trigger_ai_selection_shortcut"),
  listSelectableApps: () => invoke<SelectableAppInfo[]>("list_selectable_apps"),
  openAiSettings: () => invoke<void>("open_ai_settings"),

  // iBar menu bar icon organizer (macOS)
  scanIbarItems: (captureImages = true, temporaryExpand = true) =>
    invoke<IBarScanSnapshot>("scan_ibar_items", { captureImages, temporaryExpand }),
  getIbarState: () => invoke<IBarWindowPayload | null>("get_ibar_state"),
  hideIbarWindow: () => invoke<void>("hide_ibar_window"),
  setIbarPinned: (pinned: boolean) => invoke<boolean>("set_ibar_pinned", { pinned }),
  clickIbarItem: (windowId: number, rightClick = false) =>
    invoke<boolean>("click_ibar_item", { windowId, rightClick }),
  setIbarItemVisible: (windowId: number, visible: boolean, pid?: number) =>
    invoke<IBarScanSnapshot>("set_ibar_item_visible", {
      windowId,
      visible,
      pid: pid ?? null,
    }),
  expandIbarForReorder: (seconds = 20) =>
    invoke<void>("expand_ibar_for_reorder", { seconds }),
  openMenubarSettings: () => invoke<void>("open_menubar_settings"),

  // Local OpenVPN (#33)
  vpnList: (options?: { includeLogs?: boolean }) =>
    invoke<VpnConnection[]>("vpn_list", { includeLogs: options?.includeLogs ?? false }),
  vpnLogs: (id: string) => invoke<string[]>("vpn_logs", { id }),
  vpnLogsSubscribe: (id?: string) => invoke<string[]>("vpn_logs_subscribe", { id: id ?? null }),
  vpnLogsUnsubscribe: (id?: string) =>
    invoke<boolean>("vpn_logs_unsubscribe", { id: id ?? null }),
  vpnSave: (input: VpnInput) =>
    invoke<VpnConnection>("vpn_save", {
      input: {
        id: input.id ?? null,
        name: input.name,
        files: input.files ?? null,
        username: input.username ?? null,
        password: input.password ?? null,
        routes: input.routes ?? [],
        autoReconnect: input.autoReconnect,
        autoConnect: input.autoConnect ?? null,
      },
    }),
  vpnSetAutoConnect: (id: string, autoConnect: boolean) =>
    invoke<VpnConnection>("vpn_set_auto_connect", { id, autoConnect }),
  vpnEdit: (id: string) => invoke<VpnEditPayload | null>("vpn_edit", { id }),
  vpnDelete: (id: string) => invoke<void>("vpn_delete", { id }),
  vpnAction: (
    action: "connect" | "disconnect" | "reconnect" | "connectAll" | "connectAllSilent" | "disconnectAll",
    id?: string,
  ) => invoke<string[]>("vpn_action", { action, id: id ?? null }),
  vpnDiagnostics: () => invoke<VpnDiagnostics>("vpn_diagnostics"),
  vpnHelper: (action: "status" | "install" | "uninstall") =>
    invoke<VpnHelperStatus>("vpn_helper", { action }),
};
