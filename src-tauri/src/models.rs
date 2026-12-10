use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String, // "system" | "light" | "dark"
    pub launch_at_login: bool,
    pub auto_connect_vpn: bool,
    pub minimize_to_tray: bool,
    pub start_minimized: bool,
    pub clipboard_max_items: u32,
    pub clipboard_poll_ms: u64,
    pub clipboard_ignored_apps: Vec<String>,
    pub disabled_tools: Vec<String>,
    pub shortcuts: HashMap<String, String>,
    pub translator: TranslatorConfig,
    pub menubar: MenubarConfig,
    pub sync: SyncGlobalConfig,
    pub ai: AiConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct MenubarConfig {
    pub enabled: bool,
    pub icon_style: String,        // "template" | "color"
    pub left_click_action: String, // "popover" | "menu" | "main"
    pub hide_dock_icon: bool,
    pub show_dock_when_main_open: bool,
    pub title_mode: String,        // "compact" (single status icon) | "icon_only" (fixed default icon)
    pub title_show_pomodoro: bool,
    pub title_show_pomodoro_text: bool,
    pub title_show_keep_awake: bool,
    pub title_show_sync: bool,
    pub title_show_recorder: bool,
    pub status_show_multi_dot: bool,
    pub hidden_bar_enabled: bool,
    pub hidden_bar_collapsed: bool,
    pub hidden_bar_mode: String,            // "subbar" | "inline"
    pub hidden_bar_subbar_shape: String,    // "pill" | "card"
    pub hidden_bar_trigger_style: String,   // "chevron" | "dots" | "slash" | "caret"
    pub hidden_bar_always_hidden_enabled: bool,
    pub hidden_bar_hover_expand: bool,
    pub hidden_bar_auto_collapse_secs: u32, // 0 = off, else seconds
    pub hidden_bar_compact_spacing: bool,
}

impl Default for MenubarConfig {
    fn default() -> Self {
        Self {
            enabled: true,
            icon_style: "template".to_string(),
            left_click_action: "popover".to_string(),
            hide_dock_icon: false,
            show_dock_when_main_open: true,
            title_mode: "compact".to_string(),
            title_show_pomodoro: true,
            title_show_pomodoro_text: false,
            title_show_keep_awake: true,
            title_show_sync: true,
            title_show_recorder: true,
            status_show_multi_dot: true,
            hidden_bar_enabled: false,
            hidden_bar_collapsed: false,
            hidden_bar_mode: "subbar".to_string(),
            hidden_bar_subbar_shape: "pill".to_string(),
            hidden_bar_trigger_style: "chevron".to_string(),
            hidden_bar_always_hidden_enabled: false,
            hidden_bar_hover_expand: true,
            hidden_bar_auto_collapse_secs: 5,
            hidden_bar_compact_spacing: false,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IBarStatusItem {
    pub window_id: u32,
    pub pid: i32,
    pub owner_name: String,
    pub title: String,
    pub bundle_id: String,
    pub zone: String, // "visible" | "hidden" | "always_hidden"
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
    pub icon_data_url: String,
    pub is_native_icon: bool,
}

#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct IBarScanSnapshot {
    pub enabled: bool,
    pub screen_recording: bool,
    pub accessibility: bool,
    pub separator_x: f64,
    pub toggle_x: f64,
    pub always_hidden_enabled: bool,
    pub items: Vec<IBarStatusItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IBarWindowPayload {
    pub seq: u64,
    pub shape: String,
    pub compact: bool,
    pub auto_collapse_secs: u32,
    pub pinned: bool,
    pub screen_recording: bool,
    pub accessibility: bool,
    pub items: Vec<IBarStatusItem>,
    pub always_hidden_count: usize,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct SyncGlobalConfig {
    pub enabled: bool,
    pub listen_port: u16,
    pub device_id: String,
    pub device_name: String,
    pub trash_retention_days: u32,
    pub trash_max_mb: u32,
    pub mass_delete_guard_count: u32,
    pub mass_delete_guard_ratio: f32,
}

impl Default for SyncGlobalConfig {
    fn default() -> Self {
        Self {
            enabled: false,
            listen_port: 39421,
            device_id: String::new(),
            device_name: String::new(),
            trash_retention_days: 14,
            trash_max_mb: 1024,
            mass_delete_guard_count: 20,
            mass_delete_guard_ratio: 0.5,
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TranslatorConfig {
    pub provider: String, // "ai" | "mymemory" | "openai" | "ollama" | "deepl" | "libretranslate"
    pub api_url: String,
    #[serde(default)]
    pub api_key: String,
    pub model: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslatorApiKeyStatus {
    pub provider: String,
    pub has_key: bool,
    pub masked: String,
    pub storage: String,
    pub configured_providers: Vec<String>,
}

impl Default for TranslatorConfig {
    fn default() -> Self {
        Self {
            provider: "mymemory".to_string(),
            api_url: "https://api.openai.com/v1/chat/completions".to_string(),
            api_key: String::new(),
            model: "gpt-4o-mini".to_string(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AiConfig {
    pub base_url: String,
    pub model: String,
    pub selection_enabled: bool,
    pub selection_use_cmd_c_fallback: bool,
    pub selection_min_chars: u32,
    pub selection_app_mode: String, // "blacklist" | "whitelist"
    pub selection_ignored_apps: Vec<String>,
    pub selection_allowed_apps: Vec<String>,
}

impl Default for AiConfig {
    fn default() -> Self {
        Self {
            base_url: "https://api.openai.com/v1".to_string(),
            model: "gpt-4o-mini".to_string(),
            selection_enabled: true,
            selection_use_cmd_c_fallback: true,
            selection_min_chars: 2,
            selection_app_mode: "blacklist".to_string(),
            selection_ignored_apps: vec![
                "1Password".to_string(),
                "Bitwarden".to_string(),
                "KeePassXC".to_string(),
                "Keychain Access".to_string(),
                "Passwords".to_string(),
            ],
            selection_allowed_apps: Vec::new(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SelectableAppInfo {
    pub name: String,
    pub bundle_id: String,
    pub running: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiKeyStatus {
    pub has_key: bool,
    pub masked: String,
    pub storage: String, // "keychain" | "local"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiChatMessage {
    pub role: String, // "system" | "user" | "assistant"
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiStreamEvent {
    pub request_id: String,
    pub kind: String, // "delta" | "reasoning" | "done" | "error" | "aborted"
    pub text: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiTestResult {
    pub ok: bool,
    pub latency_ms: u64,
    pub reply: String,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AiPopupOpenedPayload {
    pub seq: u64,
    pub mode: String, // "bar" | "panel"
    pub text: String,
    pub truncated: bool,
    pub source_app: String,
    pub action: Option<String>,
    pub has_api_key: bool,
    pub is_local_endpoint: bool,
    pub model: String,
    pub base_url: String,
    pub pinned: bool,
    pub has_target_app: bool,
    pub accessibility_trusted: bool,
    pub opened_at: i64,
}

impl Default for AppSettings {
    fn default() -> Self {
        let mut shortcuts = HashMap::new();
        shortcuts.insert("palette".to_string(), "CmdOrCtrl+Shift+Space".to_string());
        shortcuts.insert("clipboard".to_string(), "CmdOrCtrl+Shift+V".to_string());
        shortcuts.insert("ai_analyze".to_string(), "CmdOrCtrl+Shift+E".to_string());
        shortcuts.insert("hidden_bar".to_string(), "CmdOrCtrl+Alt+H".to_string());
        shortcuts.insert("screenshot".to_string(), "CmdOrCtrl+Shift+A".to_string());
        shortcuts.insert("color_picker".to_string(), "CmdOrCtrl+Shift+C".to_string());
        shortcuts.insert("ocr".to_string(), "CmdOrCtrl+Shift+O".to_string());
        shortcuts.insert("screen_translate".to_string(), "CmdOrCtrl+Alt+T".to_string());
        shortcuts.insert("pin_clipboard".to_string(), "CmdOrCtrl+Shift+P".to_string());
        shortcuts.insert("win_left".to_string(), "Alt+Ctrl+Left".to_string());
        shortcuts.insert("win_right".to_string(), "Alt+Ctrl+Right".to_string());
        shortcuts.insert("win_max".to_string(), "Alt+Ctrl+Up".to_string());
        shortcuts.insert("win_center".to_string(), "Alt+Ctrl+C".to_string());

        Self {
            theme: "system".to_string(),
            launch_at_login: false,
            auto_connect_vpn: false,
            minimize_to_tray: true,
            start_minimized: false,
            clipboard_max_items: 500,
            clipboard_poll_ms: 600,
            clipboard_ignored_apps: vec![
                "1Password".to_string(),
                "Bitwarden".to_string(),
                "KeePassXC".to_string(),
                "Keychain Access".to_string(),
                "Passwords".to_string(),
            ],
            disabled_tools: Vec::new(),
            shortcuts,
            translator: TranslatorConfig::default(),
            menubar: MenubarConfig::default(),
            sync: SyncGlobalConfig::default(),
            ai: AiConfig::default(),
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatus {
    pub screen_recording: String, // "granted" | "denied" | "unknown" | "not_required"
    pub accessibility: String,    // "granted" | "denied" | "unknown" | "not_required"
    pub input_monitoring: String, // "granted" | "denied" | "unknown" | "not_required"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PlatformInfo {
    pub os: String,
    pub arch: String,
    pub permissions: PermissionStatus,
    pub has_ffmpeg: bool,
    pub has_tesseract: bool,
    pub has_swift: bool,
    pub data_dir: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SigningCertStatus {
    pub name: String,
    pub sha1: String,
    pub valid_from: String,
    pub valid_until: String,
    /// "trusted" | "installed_untrusted" | "not_installed" | "not_required" | "unknown"
    pub status: String,
}

// ── Clipboard (#1) ──────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardItem {
    pub id: String,
    pub kind: String, // "text" | "code" | "image" | "file"
    pub content: String,
    pub preview: String,
    pub image_path: Option<String>,
    pub image_width: Option<u32>,
    pub image_height: Option<u32>,
    pub source_app: Option<String>,
    #[serde(default)]
    pub source_bundle: Option<String>,
    pub hash: String,
    pub pinned: bool,
    pub char_count: u64,
    #[serde(default)]
    pub byte_size: u64,
    #[serde(default)]
    pub use_count: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardPasteResult {
    pub success: bool,
    pub copied: bool,
    pub pasted: bool,
    pub trusted: bool,
    pub reason: Option<String>,
    pub error: Option<String>,
    pub item: Option<ClipboardItem>,
}

// ── Capture / Pin / Color Picker (#2, #3, #4) ───────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ScreenRegion {
    pub x: i32,
    pub y: i32,
    pub width: u32,
    pub height: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DetectedWindow {
    pub id: u64,
    pub pid: u32,
    pub owner: String,
    pub title: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureRect {
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

fn default_scale_factor() -> f64 {
    1.0
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureSnapshot {
    pub id: String,
    pub data_url: String,
    pub width: u32,
    pub height: u32,
    pub path: String,
    pub mode: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub frame_key: Option<String>,
    #[serde(default)]
    pub capture_gen: u64,
    #[serde(default)]
    pub display_label: Option<String>,
    #[serde(default)]
    pub display_x: f64,
    #[serde(default)]
    pub display_y: f64,
    #[serde(default)]
    pub display_width: f64,
    #[serde(default)]
    pub display_height: f64,
    #[serde(default = "default_scale_factor")]
    pub scale_factor: f64,
    #[serde(default)]
    pub initial_cursor_x: Option<f64>,
    #[serde(default)]
    pub initial_cursor_y: Option<f64>,
    #[serde(default)]
    pub windows: Vec<DetectedWindow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureOverlayState {
    pub capture_gen: u64,
    /// Explicit session phase (`"opening"` | `"ready"` | `"closed"`) so an in-flight capture
    /// query returning `snapshot: None` never poisons the same generation's subsequent `ready`.
    pub phase: String,
    pub snapshot: Option<CaptureSnapshot>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinItem {
    pub id: String,
    pub window_label: String,
    pub title: String,
    pub data_url: String,
    #[serde(default)]
    pub image_path: Option<String>,
    pub width: u32,
    pub height: u32,
    pub click_through: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ColorHistoryItem {
    pub id: String,
    pub hex: String,
    pub label: Option<String>,
    pub created_at: i64,
}

// ── OCR (#5) ────────────────────────────────────────────────────────────────

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrBlock {
    pub text: String,
    pub x: f64,
    pub y: f64,
    pub width: f64,
    pub height: f64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub text: String,
    pub lines: Vec<String>,
    #[serde(default)]
    pub blocks: Vec<OcrBlock>,
    pub engine: String,
    pub duration_ms: u64,
}

// ── Snippets (#7) ───────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetItem {
    pub id: String,
    pub title: String,
    pub keyword: String,
    pub category: String,
    pub content: String,
    pub use_count: u64,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnippetInput {
    pub id: Option<String>,
    pub title: String,
    pub keyword: String,
    pub category: String,
    pub content: String,
}

// ── Media (#8, #9, #10, #13) ────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageConvertRequest {
    pub input_paths: Vec<String>,
    pub output_dir: String,
    pub format: String, // "png" | "jpeg" | "webp" | "bmp" | "gif"
    pub quality: u8,    // 1..=100
    pub resize_width: Option<u32>,
    pub resize_height: Option<u32>,
    pub scale_percent: Option<u32>,
    pub keep_aspect: bool,
    pub suffix: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ImageConvertResult {
    pub input_path: String,
    pub output_path: String,
    pub original_bytes: u64,
    pub output_bytes: u64,
    pub width: u32,
    pub height: u32,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IconGenRequest {
    pub input_path: String,
    pub output_dir: String,
    pub sizes: Vec<u32>,
    pub generate_ico: bool,
    pub generate_icns: bool,
    pub generate_manifest: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct IconGenResult {
    pub output_dir: String,
    pub generated_files: Vec<String>,
    pub manifest_json: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRecordingRequest {
    pub format: String, // "gif" | "mp4"
    pub output_path: String,
    pub region: Option<ScreenRegion>,
    pub fps: u8,
    pub max_width: Option<u32>,
    pub max_seconds: Option<u64>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecorderStatus {
    pub recording: bool,
    pub format: Option<String>,
    pub output_path: Option<String>,
    pub started_at: Option<i64>,
    pub frame_count: u32,
    pub has_ffmpeg: bool,
    pub engine: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RecordingResult {
    pub output_path: String,
    pub format: String,
    pub bytes: u64,
    pub duration_ms: u64,
    pub frame_count: u32,
}

// ── Files (#11, #12) ────────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntryInfo {
    pub path: String,
    pub dir: String,
    pub name: String,
    pub stem: String,
    pub ext: String,
    pub size: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RenamePair {
    pub from: String,
    pub to: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct BatchRenameResult {
    pub renamed: u32,
    pub skipped: u32,
    pub errors: Vec<String>,
    pub can_undo: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileHashResult {
    pub label: String,
    pub size: u64,
    pub md5: String,
    pub sha1: String,
    pub sha256: String,
    pub sha512: String,
    pub crc32: String,
    pub duration_ms: u64,
    pub error: Option<String>,
}

// ── Daily Utilities (#23–#27) ───────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickyNote {
    pub id: String,
    pub title: String,
    pub content: String,
    pub color: String, // "yellow" | "blue" | "green" | "pink" | "purple" | "gray"
    pub pinned: bool,
    pub opacity: f32,
    pub created_at: i64,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StickyNoteInput {
    pub id: Option<String>,
    pub title: String,
    pub content: String,
    pub color: String,
    pub pinned: Option<bool>,
    pub opacity: Option<f32>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateRequest {
    pub text: String,
    pub source_lang: String,
    pub target_lang: String,
    pub config: Option<TranslatorConfig>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateResult {
    pub translated_text: String,
    pub detected_lang: Option<String>,
    pub provider: String,
    pub duration_ms: u64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslationHistoryItem {
    pub id: String,
    pub source_lang: String,
    pub target_lang: String,
    pub source_text: String,
    pub translated_text: String,
    pub provider: String,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct KeepAwakeStatus {
    pub active: bool,
    pub prevent_display: bool,
    pub started_at: Option<i64>,
    pub expires_at: Option<i64>,
    pub backend: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PomodoroStats {
    pub today_count: u32,
    pub today_minutes: u32,
    pub total_count: u32,
    pub total_minutes: u32,
    pub recent_days: Vec<PomodoroDayStat>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PomodoroDayStat {
    pub day: String,
    pub count: u32,
    pub minutes: u32,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PortInfo {
    pub protocol: String,
    pub address: String,
    pub port: u16,
    pub pid: u32,
    pub process_name: String,
    pub user: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostsProfile {
    pub id: String,
    pub name: String,
    pub content: String,
    pub enabled: bool,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostsProfileInput {
    pub id: Option<String>,
    pub name: String,
    pub content: String,
    pub enabled: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct HostsPayload {
    pub hosts_path: String,
    pub system_content: String,
    pub profiles: Vec<HostsProfile>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInterfaceInfo {
    pub name: String,
    pub ipv4: Vec<String>,
    pub ipv6: Vec<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NetworkInfo {
    pub hostname: String,
    pub interfaces: Vec<NetworkInterfaceInfo>,
    pub dns_servers: Vec<String>,
    pub public_ip: Option<String>,
}

// ── Tailscale File Sync (#30) & Menu Bar Status ─────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscalePeerCandidate {
    pub node_id: String,
    pub host_name: String,
    pub dns_name: String,
    pub os: String,
    pub ips: Vec<String>,
    pub online: bool,
    pub direct: bool,
    pub relay: Option<String>,
    pub cur_addr: Option<String>,
    pub already_paired: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TailscaleStatus {
    pub installed: bool,
    pub cli_path: Option<String>,
    pub running: bool,
    pub backend_state: String,
    pub self_node_id: Option<String>,
    pub self_host_name: Option<String>,
    pub self_dns_name: Option<String>,
    pub self_ips: Vec<String>,
    pub server_listening: bool,
    pub server_bind_addr: Option<String>,
    pub server_error: Option<String>,
    pub peers: Vec<TailscalePeerCandidate>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPairingCode {
    pub code: String,
    pub expires_at: i64,
    pub address: String,
    pub port: u16,
    pub device_name: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPeer {
    pub id: String,
    pub name: String,
    pub tailscale_node_id: Option<String>,
    pub address: String,
    pub port: u16,
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPeerPingResult {
    pub peer_id: String,
    pub reachable: bool,
    pub latency_ms: Option<u64>,
    pub remote_name: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFolderOffer {
    pub id: String,
    pub name: String,
    pub mode: String,
    pub ignore_patterns: Vec<String>,
    pub already_bound: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFolder {
    pub id: String,
    pub peer_id: String,
    pub peer_name: String,
    pub name: String,
    pub local_path: String,
    pub mode: String,            // "bidirectional" | "send_only" | "receive_only"
    pub conflict_policy: String, // "keep_both" | "newer_wins" | "manual"
    pub ignore_patterns: Vec<String>,
    pub watch_enabled: bool,
    pub interval_secs: u64,
    pub paused: bool,
    pub last_sync_at: Option<i64>,
    pub last_status: String, // "idle" | "syncing" | "ok" | "conflict" | "guard_blocked" | "paused" | "error"
    pub last_error: Option<String>,
    pub file_count: u64,
    pub total_bytes: u64,
    pub conflict_count: u32,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncFolderInput {
    pub id: Option<String>,
    pub peer_id: String,
    pub name: String,
    pub local_path: String,
    pub mode: String,
    pub conflict_policy: String,
    pub ignore_patterns: Vec<String>,
    pub watch_enabled: bool,
    pub interval_secs: u64,
    pub paused: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncActionItem {
    pub action: String,
    pub rel_path: String,
    pub from_path: Option<String>,
    pub bytes: u64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncPlanPreview {
    pub folder_id: String,
    pub folder_name: String,
    pub is_initial_sync: bool,
    pub uploads: u32,
    pub downloads: u32,
    pub deletes_remote: u32,
    pub deletes_local: u32,
    pub moves: u32,
    pub conflicts: u32,
    pub converged: u32,
    pub transfer_bytes: u64,
    pub mass_delete_triggered: bool,
    pub mass_delete_reason: Option<String>,
    pub actions: Vec<SyncActionItem>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncRunResult {
    pub folder_id: String,
    pub status: String,
    pub uploaded: u32,
    pub downloaded: u32,
    pub deleted_remote: u32,
    pub deleted_local: u32,
    pub moved: u32,
    pub conflicts: u32,
    pub transferred_bytes: u64,
    pub duration_ms: u64,
    pub message: String,
    pub plan: Option<SyncPlanPreview>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncProgressEvent {
    pub folder_id: String,
    pub folder_name: String,
    pub phase: String,
    pub current_file: Option<String>,
    pub done_files: u32,
    pub total_files: u32,
    pub done_bytes: u64,
    pub total_bytes: u64,
    pub message: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictItem {
    pub id: String,
    pub folder_id: String,
    pub folder_name: String,
    pub rel_path: String,
    pub conflict_path: String,
    pub local_size: u64,
    pub local_mtime_ms: i64,
    pub conflict_size: u64,
    pub conflict_mtime_ms: i64,
    pub is_text: bool,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncConflictDiffPayload {
    pub rel_path: String,
    pub conflict_path: String,
    pub local_text: String,
    pub conflict_text: String,
    pub truncated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncTrashItem {
    pub id: String,
    pub folder_id: String,
    pub folder_name: String,
    pub rel_path: String,
    pub trash_path: String,
    pub size: u64,
    pub deleted_at: i64,
    pub reason: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncLogItem {
    pub id: String,
    pub folder_id: String,
    pub level: String,
    pub action: String,
    pub rel_path: Option<String>,
    pub bytes: u64,
    pub detail: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone, Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase")]
pub struct SyncOverviewStatus {
    pub enabled: bool,
    pub server_listening: bool,
    pub tailscale_running: bool,
    pub self_ip: Option<String>,
    pub peer_count: u32,
    pub online_peer_count: u32,
    pub folder_count: u32,
    pub active_sync_count: u32,
    pub conflict_count: u32,
    pub error_count: u32,
    pub last_sync_at: Option<i64>,
    pub badge: String, // "idle" | "syncing" | "conflict" | "error" | "offline"
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MenubarStatusSnapshot {
    pub keep_awake: KeepAwakeStatus,
    pub recorder: RecorderStatus,
    pub pomodoro_title: Option<String>,
    pub sync: SyncOverviewStatus,
}

// ── Local OpenVPN (#33) ─────────────────────────────────────────────────────

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnFile {
    pub name: String,
    pub content: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnInput {
    pub id: Option<String>,
    pub name: String,
    pub files: Option<Vec<VpnFile>>,
    pub username: Option<String>,
    pub password: Option<String>,
    #[serde(default)]
    pub routes: Vec<String>,
    #[serde(default = "default_true")]
    pub auto_reconnect: bool,
    pub auto_connect: Option<bool>,
}

fn default_true() -> bool {
    true
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnTrafficPoint {
    pub time: i64,
    pub download: f64,
    pub upload: f64,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnTrafficUpdate {
    pub id: String,
    pub traffic_session: u64,
    pub sample_count: u64,
    pub received: u64,
    pub sent: u64,
    pub upload: f64,
    pub download: f64,
    pub log_count: usize,
    pub samples: Vec<VpnTrafficPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnConnection {
    pub id: String,
    pub name: String,
    pub routes: Vec<String>,
    pub auto_reconnect: bool,
    pub auto_connect: bool,
    pub status: String,
    pub phase: String,
    pub detail: String,
    pub error: String,
    pub received: u64,
    pub sent: u64,
    pub upload: f64,
    pub download: f64,
    pub connected_at: Option<i64>,
    pub disconnected_at: Option<i64>,
    pub warnings: Vec<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub logs: Option<Vec<String>>,
    pub log_count: usize,
    pub discovered_routes: Vec<String>,
    pub traffic_session: u64,
    pub sample_count: u64,
    pub history: Vec<VpnTrafficPoint>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnEditPayload {
    pub files: Vec<VpnFile>,
    pub username: String,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnHelperStatus {
    pub installed: bool,
    pub version: Option<String>,
    pub outdated: bool,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnBinaryInfo {
    pub binary: Option<String>,
    pub version: Option<String>,
    pub error: Option<String>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnDiagnostics {
    pub binary: VpnBinaryInfo,
    pub default_route: String,
    pub route_table: String,
    pub helper: VpnHelperStatus,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct VpnLogLinePayload {
    pub id: String,
    pub line: String,
    pub log_count: usize,
}
