use serde::{Deserialize, Serialize};
use std::collections::HashMap;

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct AppSettings {
    pub theme: String, // "system" | "light" | "dark"
    pub launch_at_login: bool,
    pub minimize_to_tray: bool,
    pub start_minimized: bool,
    pub clipboard_max_items: u32,
    pub clipboard_poll_ms: u64,
    pub clipboard_ignored_apps: Vec<String>,
    pub disabled_tools: Vec<String>,
    pub shortcuts: HashMap<String, String>,
    pub translator: TranslatorConfig,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(default, rename_all = "camelCase")]
pub struct TranslatorConfig {
    pub provider: String, // "mymemory" | "openai" | "deepl" | "libretranslate"
    pub api_url: String,
    pub api_key: String,
    pub model: String,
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

impl Default for AppSettings {
    fn default() -> Self {
        let mut shortcuts = HashMap::new();
        shortcuts.insert("palette".to_string(), "CmdOrCtrl+Shift+Space".to_string());
        shortcuts.insert("clipboard".to_string(), "CmdOrCtrl+Shift+V".to_string());
        shortcuts.insert("screenshot".to_string(), "CmdOrCtrl+Shift+A".to_string());
        shortcuts.insert("color_picker".to_string(), "CmdOrCtrl+Shift+C".to_string());
        shortcuts.insert("ocr".to_string(), "CmdOrCtrl+Shift+O".to_string());
        shortcuts.insert("pin_clipboard".to_string(), "CmdOrCtrl+Shift+P".to_string());
        shortcuts.insert("win_left".to_string(), "Alt+Ctrl+Left".to_string());
        shortcuts.insert("win_right".to_string(), "Alt+Ctrl+Right".to_string());
        shortcuts.insert("win_max".to_string(), "Alt+Ctrl+Up".to_string());
        shortcuts.insert("win_center".to_string(), "Alt+Ctrl+C".to_string());

        Self {
            theme: "system".to_string(),
            launch_at_login: false,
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
        }
    }
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PermissionStatus {
    pub screen_recording: String, // "granted" | "denied" | "unknown" | "not_required"
    pub accessibility: String,    // "granted" | "denied" | "unknown" | "not_required"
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
    pub hash: String,
    pub pinned: bool,
    pub char_count: u64,
    pub created_at: i64,
    pub updated_at: i64,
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
    pub windows: Vec<DetectedWindow>,
}

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PinItem {
    pub id: String,
    pub window_label: String,
    pub title: String,
    pub data_url: String,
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

#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct OcrResult {
    pub text: String,
    pub lines: Vec<String>,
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
