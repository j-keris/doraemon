use crate::db::AppState;
use crate::models::{
    AiChatMessage, AiConfig, AiKeyStatus, AiPopupOpenedPayload, AiStreamEvent, AiTestResult,
    SelectableAppInfo,
};
use serde_json::Value;
use std::collections::HashMap;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicI64, AtomicU64, Ordering};
#[cfg(target_os = "macos")]
use std::sync::Condvar;
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{
    AppHandle, Emitter, LogicalPosition, LogicalSize, Manager, State, WebviewUrl, WebviewWindow,
    WebviewWindowBuilder, WindowEvent,
};

const BAR_WIDTH: f64 = 524.0;
const BAR_HEIGHT: f64 = 56.0;
const PANEL_WIDTH: f64 = 480.0;
const PANEL_HEIGHT: f64 = 560.0;
const EDGE_MARGIN: f64 = 12.0;
const CURSOR_GAP_ABOVE: f64 = 10.0;
const CURSOR_GAP_BELOW: f64 = 18.0;
const MAX_SELECTION_CHARS: usize = 24_000;
const BLUR_DEBOUNCE_MS: i64 = 240;
const MAX_AI_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const SSE_BATCH_INTERVAL: Duration = Duration::from_millis(24);
const SSE_BATCH_MAX_BYTES: usize = 512;

pub(crate) const AI_KEY_ACCOUNT: &str = "ai_openai_api_key";
const TRANSLATOR_OPENAI_KEY_ACCOUNT: &str = "translator_api_key_openai";

static GLOBAL_APP_HANDLE: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();
static LAST_POPUP_PAYLOAD: OnceLock<Mutex<Option<AiPopupOpenedPayload>>> = OnceLock::new();
static CMD_C_CAPTURE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
static LAST_ANCHOR: OnceLock<Mutex<(f64, f64)>> = OnceLock::new();
static POPUP_PENDING_BOUNDS: OnceLock<Mutex<(f64, f64, f64, f64)>> = OnceLock::new();

static MOUSE_TRIGGER_SEQ: AtomicU64 = AtomicU64::new(0);
static POPUP_OPEN_SEQ: AtomicU64 = AtomicU64::new(0);
static POPUP_PENDING_REVEAL_SEQ: AtomicU64 = AtomicU64::new(0);
static POPUP_TARGET_PID: AtomicI32 = AtomicI32::new(0);
static POPUP_VISIBLE: AtomicBool = AtomicBool::new(false);
static POPUP_WEBVIEW_READY: AtomicBool = AtomicBool::new(false);
static POPUP_PINNED: AtomicBool = AtomicBool::new(false);
static POPUP_IS_PANEL: AtomicBool = AtomicBool::new(false);
static LAST_POPUP_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static SUPPRESS_BLUR_UNTIL_MS: AtomicI64 = AtomicI64::new(0);

#[cfg(target_os = "macos")]
extern "C" {
    fn doraemon_sel_free_str(ptr: *mut std::ffi::c_char);
    fn doraemon_sel_app_info_json(pid: i32) -> *mut std::ffi::c_char;
    fn doraemon_sel_list_apps_json() -> *mut std::ffi::c_char;
    fn doraemon_sel_order_front_inactive(ns_win_ptr: *mut std::ffi::c_void);
    fn doraemon_sel_order_front_active(ns_win_ptr: *mut std::ffi::c_void);
    fn doraemon_sel_inspect_ax_json(
        pid: i32,
        down_x: f64,
        down_y: f64,
        up_x: f64,
        up_y: f64,
        has_points: bool,
        wake_browser_ax: bool,
    ) -> *mut std::ffi::c_char;
    fn doraemon_sel_capture_cmd_c(
        target_pid: i32,
        timeout_ms: i32,
        out_final_change_count: *mut isize,
    ) -> *mut std::ffi::c_char;
    fn doraemon_sel_set_popup_frame(x: f64, y: f64, w: f64, h: f64, visible: bool);
    fn doraemon_sel_start_mouse_monitor(
        trigger_cb: extern "C" fn(f64, f64, f64, f64, i32, i32),
        dismiss_cb: extern "C" fn(bool),
    );
    fn doraemon_sel_stop_mouse_monitor();
    fn doraemon_cb_post_cmd_v(pid: i32) -> bool;
}

#[cfg(target_os = "macos")]
fn take_c_string(ptr: *mut std::ffi::c_char) -> Option<String> {
    if ptr.is_null() {
        return None;
    }
    unsafe {
        let s = std::ffi::CStr::from_ptr(ptr).to_string_lossy().into_owned();
        doraemon_sel_free_str(ptr);
        Some(s)
    }
}

fn store_app_handle(app: &AppHandle) {
    let slot = GLOBAL_APP_HANDLE.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(app.clone());
    }
}

fn get_app_handle() -> Option<AppHandle> {
    GLOBAL_APP_HANDLE
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
}

fn save_last_payload(payload: AiPopupOpenedPayload) {
    let slot = LAST_POPUP_PAYLOAD.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(payload);
    }
}

fn save_anchor(x: f64, y: f64) {
    let slot = LAST_ANCHOR.get_or_init(|| Mutex::new((0.0, 0.0)));
    if let Ok(mut guard) = slot.lock() {
        *guard = (x, y);
    }
}

fn load_anchor() -> Option<(f64, f64)> {
    LAST_ANCHOR
        .get()
        .and_then(|m| m.lock().ok().map(|g| *g))
        .filter(|(x, y)| x.is_finite() && y.is_finite() && (*x != 0.0 || *y != 0.0))
}

fn set_native_popup_frame(x: f64, y: f64, w: f64, h: f64, visible: bool) {
    #[cfg(target_os = "macos")]
    unsafe {
        doraemon_sel_set_popup_frame(x, y, w, h, visible);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (x, y, w, h, visible);
    }
}

// ---------------------------------------------------------------------------
// API Key secure storage (macOS Keychain / non-macOS isolated SQLite row)
// ---------------------------------------------------------------------------

pub fn mask_api_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 8 {
        return "•".repeat(chars.len().max(6));
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••••••{tail}")
}

pub(crate) fn has_stored_api_key(db: &crate::db::Database) -> bool {
    crate::db::secret_exists_with_db(
        db,
        AI_KEY_ACCOUNT,
        crate::db::KEYCHAIN_SERVICE,
        AI_KEY_ACCOUNT,
    )
}

pub(crate) fn read_stored_api_key(state: &AppState) -> String {
    crate::db::secret_get_with_db(
        state,
        AI_KEY_ACCOUNT,
        crate::db::KEYCHAIN_SERVICE,
        AI_KEY_ACCOUNT,
    )
    .unwrap_or_default()
}

fn write_stored_api_key(state: &AppState, raw: &str) -> Result<(), String> {
    crate::db::secret_set_with_db(
        state,
        AI_KEY_ACCOUNT,
        crate::db::KEYCHAIN_SERVICE,
        AI_KEY_ACCOUNT,
        raw,
    )?;
    Ok(())
}

fn build_key_status(key: &str) -> AiKeyStatus {
    AiKeyStatus {
        has_key: !key.is_empty(),
        masked: mask_api_key(key),
        storage: crate::db::secret_storage_kind().to_string(),
    }
}

#[tauri::command]
pub async fn get_ai_key_status(app: AppHandle) -> AiKeyStatus {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        if !has_stored_api_key(&state.db) {
            return build_key_status("");
        }
        let key = read_stored_api_key(&state);
        build_key_status(&key)
    })
    .await
    .unwrap_or_else(|_| build_key_status(""))
}

#[tauri::command]
pub async fn save_ai_api_key(
    window: WebviewWindow,
    app: AppHandle,
    api_key: String,
) -> Result<AiKeyStatus, String> {
    crate::commands::system::ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        write_stored_api_key(&state, &api_key)?;
        let trimmed = api_key.trim();
        Ok(build_key_status(trimmed))
    })
    .await
    .map_err(|e| format!("保存 AI API Key 任务异常: {e}"))?
}

#[tauri::command]
pub async fn import_ai_key_from_translator(
    window: WebviewWindow,
    app: AppHandle,
) -> Result<AiKeyStatus, String> {
    crate::commands::system::ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        // Ensure any legacy plaintext translator.api_key is migrated first.
        let mut settings = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);

        let key = crate::db::secret_get_with_db(
            &state,
            TRANSLATOR_OPENAI_KEY_ACCOUNT,
            crate::db::KEYCHAIN_SERVICE,
            TRANSLATOR_OPENAI_KEY_ACCOUNT,
        )
        .ok_or_else(|| "翻译工具中未找到已保存的 OpenAI API Key".to_string())?;
        write_stored_api_key(&state, &key)?;
        Ok(build_key_status(&key))
    })
    .await
    .map_err(|e| format!("导入翻译 API Key 任务异常: {e}"))?
}

// ---------------------------------------------------------------------------
// OpenAI-compatible URL normalization & SSE chunk parser
// ---------------------------------------------------------------------------

pub fn normalize_openai_base_url(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return Err("请填写模型接口 Base URL".to_string());
    }
    let mut parsed =
        reqwest::Url::parse(trimmed).map_err(|_| "Base URL 格式无效，请以 http:// 或 https:// 开头".to_string())?;
    let scheme = parsed.scheme();
    if scheme != "http" && scheme != "https" {
        return Err("Base URL 仅支持 http:// 或 https:// 协议".to_string());
    }
    if parsed.host_str().unwrap_or("").is_empty() {
        return Err("Base URL 缺少主机名".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("Base URL 不允许内嵌账号密码".to_string());
    }
    parsed.set_query(None);
    parsed.set_fragment(None);

    let mut path = parsed.path().trim_end_matches('/').to_string();
    let lower = path.to_ascii_lowercase();
    if lower.ends_with("/chat/completions") {
        let cut = path.len() - "/chat/completions".len();
        path.truncate(cut);
    } else if lower.ends_with("/models") {
        let cut = path.len() - "/models".len();
        path.truncate(cut);
    }
    let path = path.trim_end_matches('/');
    parsed.set_path(if path.is_empty() { "" } else { path });

    Ok(parsed.as_str().trim_end_matches('/').to_string())
}

pub fn is_localhost_url(base_url: &str) -> bool {
    let Ok(parsed) = reqwest::Url::parse(base_url.trim()) else {
        return false;
    };
    let Some(host) = parsed.host_str() else {
        return false;
    };
    let lower = host
        .trim_matches(|c| c == '[' || c == ']')
        .to_ascii_lowercase();
    if lower == "localhost" || lower.ends_with(".localhost") {
        return true;
    }
    lower
        .parse::<std::net::IpAddr>()
        .map(|ip| ip.is_loopback())
        .unwrap_or(false)
}

fn ai_origin_matches_saved(saved_raw: &str, target_base: &str) -> bool {
    let saved_trimmed = saved_raw.trim();
    let saved_effective = if saved_trimmed.is_empty() {
        "https://api.openai.com/v1"
    } else {
        saved_trimmed
    };
    match (
        crate::commands::daily::normalized_url_origin(saved_effective),
        crate::commands::daily::normalized_url_origin(target_base),
    ) {
        (Some(a), Some(b)) => a == b,
        _ => false,
    }
}

fn resolve_effective_api_key(
    state: &AppState,
    base_url: &str,
    saved_base_url: Option<&str>,
    override_key: Option<String>,
) -> Result<String, String> {
    if let Some(k) = override_key {
        let trimmed = k.trim();
        if !trimmed.is_empty() {
            return Ok(trimmed.to_string());
        }
    }
    if let Some(saved) = saved_base_url {
        if !ai_origin_matches_saved(saved, base_url) {
            if is_localhost_url(base_url) {
                return Ok(String::new());
            }
            return Err(
                "测试新接口地址时不会自动附带已保存的 API Key，请填写该地址的 API Key 或先保存设置"
                    .to_string(),
            );
        }
    }
    let key = read_stored_api_key(state);
    if key.is_empty() && !is_localhost_url(base_url) {
        return Err("请先在「偏好设置 → AI 模型」中填写并保存 API Key".to_string());
    }
    Ok(key)
}

pub(crate) fn resolve_ai_runtime_config(state: &AppState) -> Result<(String, String, String), String> {
    let settings = state.db.load_settings();
    let base = normalize_openai_base_url(&settings.ai.base_url)?;
    let model = settings.ai.model.trim().to_string();
    if model.is_empty() {
        return Err("请先在「偏好设置 → AI 模型」中填写模型名称".to_string());
    }
    let api_key = resolve_effective_api_key(state, &base, None, None)?;
    Ok((base, model, api_key))
}

pub(crate) fn frontmost_app_bundle_id() -> Option<String> {
    #[cfg(target_os = "macos")]
    {
        let raw = unsafe { take_c_string(doraemon_sel_app_info_json(0)) }?;
        let parsed: Value = serde_json::from_str(&raw).ok()?;
        let bid = parsed
            .get("bundleId")
            .and_then(|v| v.as_str())
            .map(str::trim)
            .filter(|s| !s.is_empty())?;
        Some(bid.to_string())
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

pub(crate) fn extract_api_error_message(status: reqwest::StatusCode, body: &str) -> String {
    if let Ok(json) = serde_json::from_str::<Value>(body) {
        if let Some(msg) = json
            .pointer("/error/message")
            .and_then(|v| v.as_str())
            .or_else(|| json.get("message").and_then(|v| v.as_str()))
            .or_else(|| json.get("error").and_then(|v| v.as_str()))
        {
            let clean = msg.trim();
            if !clean.is_empty() {
                return format!("HTTP {} · {}", status.as_u16(), clean);
            }
        }
    }
    let preview: String = body.trim().chars().take(180).collect();
    if preview.is_empty() {
        format!("HTTP {} 请求失败", status.as_u16())
    } else {
        format!("HTTP {} · {}", status.as_u16(), preview)
    }
}

const MAX_SSE_LINE_BYTES: usize = 4 * 1024 * 1024;

#[derive(Debug, Default)]
pub struct SseLineBuffer {
    buf: Vec<u8>,
    discarding: bool,
}

impl SseLineBuffer {
    pub fn push(&mut self, chunk: &[u8]) -> Vec<String> {
        let mut lines = Vec::new();
        let mut rest = chunk;
        while let Some(pos) = rest.iter().position(|&b| b == b'\n') {
            let part = &rest[..pos];
            rest = &rest[pos + 1..];
            if self.discarding {
                self.discarding = false;
                self.buf.clear();
                continue;
            }
            if self.buf.len().saturating_add(part.len()) > MAX_SSE_LINE_BYTES {
                self.buf.clear();
                continue;
            }
            self.buf.extend_from_slice(part);
            if self.buf.last() == Some(&b'\r') {
                self.buf.pop();
            }
            lines.push(String::from_utf8_lossy(&self.buf).into_owned());
            self.buf.clear();
            if self.buf.capacity() > 64 * 1024 {
                self.buf.shrink_to(8 * 1024);
            }
        }
        if !rest.is_empty() && !self.discarding {
            if self.buf.len().saturating_add(rest.len()) > MAX_SSE_LINE_BYTES {
                self.buf.clear();
                self.discarding = true;
            } else {
                self.buf.extend_from_slice(rest);
            }
        }
        lines
    }

    pub fn flush(&mut self) -> Option<String> {
        if self.discarding {
            self.discarding = false;
            self.buf.clear();
            return None;
        }
        if self.buf.is_empty() {
            return None;
        }
        if self.buf.last() == Some(&b'\r') {
            self.buf.pop();
        }
        let out = String::from_utf8_lossy(&self.buf).into_owned();
        self.buf.clear();
        Some(out)
    }
}

struct StreamBatcher<'a, F: Fn(&str, Option<String>, Option<String>)> {
    emit: &'a F,
    pending_kind: Option<&'static str>,
    pending_text: String,
    last_flush: Instant,
}

impl<'a, F: Fn(&str, Option<String>, Option<String>)> StreamBatcher<'a, F> {
    fn new(emit: &'a F) -> Self {
        Self {
            emit,
            pending_kind: None,
            pending_text: String::new(),
            last_flush: Instant::now(),
        }
    }

    fn push(&mut self, kind: &'static str, text: &str) {
        if text.is_empty() {
            return;
        }
        if self.pending_kind.is_some_and(|k| k != kind) {
            self.flush();
        }
        if self.pending_kind.is_none() {
            self.pending_kind = Some(kind);
            self.last_flush = Instant::now();
        }
        self.pending_text.push_str(text);
        if self.pending_text.len() >= SSE_BATCH_MAX_BYTES
            || self.last_flush.elapsed() >= SSE_BATCH_INTERVAL
        {
            self.flush();
        }
    }

    fn has_pending(&self) -> bool {
        !self.pending_text.is_empty()
    }

    fn time_until_flush(&self) -> Duration {
        SSE_BATCH_INTERVAL.saturating_sub(self.last_flush.elapsed())
    }

    fn flush(&mut self) {
        if let Some(kind) = self.pending_kind.take() {
            if !self.pending_text.is_empty() {
                let text = std::mem::take(&mut self.pending_text);
                (self.emit)(kind, Some(text), None);
            }
        }
        self.last_flush = Instant::now();
    }
}

#[derive(Debug, PartialEq, Eq)]
pub enum ParsedSseLine {
    Ignore,
    Done,
    Delta {
        content: Option<String>,
        reasoning: Option<String>,
    },
    Error(String),
}

pub fn parse_sse_line(line: &str) -> ParsedSseLine {
    let trimmed = line.trim();
    if trimmed.is_empty() || trimmed.starts_with(':') {
        return ParsedSseLine::Ignore;
    }
    let Some(rest) = trimmed.strip_prefix("data:") else {
        return ParsedSseLine::Ignore;
    };
    let payload = rest.trim();
    if payload.is_empty() {
        return ParsedSseLine::Ignore;
    }
    if payload == "[DONE]" {
        return ParsedSseLine::Done;
    }
    let Ok(json) = serde_json::from_str::<Value>(payload) else {
        return ParsedSseLine::Ignore;
    };
    if let Some(err_msg) = json.pointer("/error/message").and_then(|v| v.as_str()) {
        return ParsedSseLine::Error(err_msg.to_string());
    }
    let choice = json.pointer("/choices/0");
    let content = choice
        .and_then(|c| {
            c.pointer("/delta/content")
                .or_else(|| c.pointer("/message/content"))
        })
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());
    let reasoning = choice
        .and_then(|c| {
            c.pointer("/delta/reasoning_content")
                .or_else(|| c.pointer("/delta/reasoning"))
        })
        .and_then(|v| v.as_str())
        .filter(|s| !s.is_empty())
        .map(|s| s.to_string());

    if content.is_some() || reasoning.is_some() {
        ParsedSseLine::Delta { content, reasoning }
    } else {
        ParsedSseLine::Ignore
    }
}

pub type StreamCancelSender = Arc<tokio::sync::watch::Sender<bool>>;

async fn wait_stream_cancelled(rx: &mut tokio::sync::watch::Receiver<bool>) {
    if *rx.borrow_and_update() {
        return;
    }
    while rx.changed().await.is_ok() {
        if *rx.borrow() {
            return;
        }
    }
}

pub fn cancel_all_streams_in_map(map: &Mutex<HashMap<String, StreamCancelSender>>) {
    if let Ok(mut guard) = map.lock() {
        for (_, tx) in guard.drain() {
            let _ = tx.send(true);
        }
    }
}

fn cancel_stream_in_map(map: &Mutex<HashMap<String, StreamCancelSender>>, request_id: &str) -> bool {
    if let Ok(mut guard) = map.lock() {
        if let Some(tx) = guard.remove(request_id) {
            let _ = tx.send(true);
            return true;
        }
    }
    false
}

#[tauri::command]
pub fn cancel_ai_stream(state: State<'_, AppState>, request_id: String) -> bool {
    cancel_stream_in_map(&state.ai_streams, &request_id)
}

#[tauri::command]
pub async fn fetch_ai_models(
    window: WebviewWindow,
    state: State<'_, AppState>,
    base_url: Option<String>,
    api_key_override: Option<String>,
) -> Result<Vec<String>, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let settings = state.db.load_settings();
    let (raw_url, saved_for_check) = match base_url {
        Some(u) => (u, Some(settings.ai.base_url.as_str())),
        None => (settings.ai.base_url.clone(), None),
    };
    let base = normalize_openai_base_url(&raw_url)?;
    let key = resolve_effective_api_key(&state, &base, saved_for_check, api_key_override)?;

    let client = crate::http::shared_http_client();
    let endpoint = format!("{base}/models");
    let mut req = client
        .get(&endpoint)
        .timeout(Duration::from_secs(15))
        .header(reqwest::header::USER_AGENT, "Doraemon/0.1")
        .header("Accept", "application/json");
    if !key.is_empty() {
        req = req.bearer_auth(&key);
    }

    let resp = req
        .send()
        .await
        .map_err(|e| format!("请求模型列表失败: {e}"))?;
    let status = resp.status();
    let body = crate::http::read_response_text_capped(resp, MAX_AI_HTTP_RESPONSE_BYTES)
        .await
        .map_err(|e| format!("读取响应失败: {e}"))?;
    if !status.is_success() {
        return Err(extract_api_error_message(status, &body));
    }

    let json: Value =
        serde_json::from_str(&body).map_err(|_| "模型列表响应不是有效 JSON".to_string())?;
    let arr = json
        .get("data")
        .and_then(|v| v.as_array())
        .or_else(|| json.get("models").and_then(|v| v.as_array()))
        .ok_or_else(|| "响应中未找到 data 模型数组".to_string())?;

    let mut ids: Vec<String> = arr
        .iter()
        .filter_map(|item| {
            item.get("id")
                .or_else(|| item.get("name"))
                .and_then(|v| v.as_str())
                .map(|s| s.trim().to_string())
                .filter(|s| !s.is_empty())
        })
        .collect();
    ids.sort();
    ids.dedup();
    Ok(ids)
}

#[tauri::command]
pub async fn test_ai_connection(
    window: WebviewWindow,
    state: State<'_, AppState>,
    base_url: Option<String>,
    model: Option<String>,
    api_key_override: Option<String>,
) -> Result<AiTestResult, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let settings = state.db.load_settings();
    let (raw_url, saved_for_check) = match base_url {
        Some(u) => (u, Some(settings.ai.base_url.as_str())),
        None => (settings.ai.base_url.clone(), None),
    };
    let model_name = model.unwrap_or(settings.ai.model).trim().to_string();
    if model_name.is_empty() {
        return Err("请填写模型名称".to_string());
    }
    let base = normalize_openai_base_url(&raw_url)?;
    let key = resolve_effective_api_key(&state, &base, saved_for_check, api_key_override)?;

    let client = crate::http::shared_http_client();
    let endpoint = format!("{base}/chat/completions");
    let mut body = serde_json::json!({
        "model": model_name,
        "messages": [
            { "role": "user", "content": "Reply with OK only." }
        ],
        "max_tokens": 16,
        "stream": false
    });
    if crate::commands::daily::openai_model_supports_temperature(&model_name) {
        if let Some(obj) = body.as_object_mut() {
            obj.insert("temperature".to_string(), serde_json::json!(0));
        }
    }

    let started = Instant::now();
    let mut req = client
        .post(&endpoint)
        .timeout(Duration::from_secs(25))
        .header(reqwest::header::USER_AGENT, "Doraemon/0.1")
        .json(&body);
    if !key.is_empty() {
        req = req.bearer_auth(&key);
    }

    let resp = match req.send().await {
        Ok(r) => r,
        Err(e) => {
            return Ok(AiTestResult {
                ok: false,
                latency_ms: started.elapsed().as_millis() as u64,
                reply: String::new(),
                error: Some(format!("连接失败: {e}")),
            });
        }
    };
    let status = resp.status();
    let text = crate::http::read_response_text_capped(resp, MAX_AI_HTTP_RESPONSE_BYTES)
        .await
        .unwrap_or_default();
    let latency_ms = started.elapsed().as_millis() as u64;
    if !status.is_success() {
        return Ok(AiTestResult {
            ok: false,
            latency_ms,
            reply: String::new(),
            error: Some(extract_api_error_message(status, &text)),
        });
    }

    let reply = serde_json::from_str::<Value>(&text)
        .ok()
        .and_then(|v| {
            v.pointer("/choices/0/message/content")
                .and_then(|c| c.as_str())
                .map(|s| s.trim().to_string())
        })
        .unwrap_or_else(|| "OK".to_string());

    Ok(AiTestResult {
        ok: true,
        latency_ms,
        reply,
        error: None,
    })
}

#[tauri::command]
pub async fn start_ai_chat_stream(
    app: AppHandle,
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    request_id: String,
    messages: Vec<AiChatMessage>,
    temperature: Option<f32>,
) -> Result<(), String> {
    let req_id = request_id.trim().to_string();
    if req_id.is_empty() {
        return Err("requestId 不能为空".to_string());
    }
    if messages.is_empty() {
        return Err("消息列表不能为空".to_string());
    }

    let settings = state.db.load_settings();
    let base = normalize_openai_base_url(&settings.ai.base_url)?;
    let model = settings.ai.model.trim().to_string();
    if model.is_empty() {
        return Err("请先在「偏好设置 → AI 模型」中填写模型名称".to_string());
    }
    let api_key = resolve_effective_api_key(&state, &base, None, None)?;

    let (cancel_tx_raw, mut cancel_rx) = tokio::sync::watch::channel(false);
    let cancel_tx = Arc::new(cancel_tx_raw);
    {
        let mut guard = state.ai_streams.lock().map_err(|e| e.to_string())?;
        if let Some(prev) = guard.insert(req_id.clone(), cancel_tx.clone()) {
            let _ = prev.send(true);
        }
    }

    let target_label = window.label().to_string();
    let endpoint = format!("{base}/chat/completions");
    let temp = temperature.unwrap_or(0.3).clamp(0.0, 2.0);
    let sanitized_msgs: Vec<Value> = messages
        .into_iter()
        .filter(|m| matches!(m.role.as_str(), "system" | "user" | "assistant"))
        .map(|m| serde_json::json!({ "role": m.role, "content": m.content }))
        .collect();
    if sanitized_msgs.is_empty() {
        if let Ok(mut guard) = state.ai_streams.lock() {
            if guard.get(&req_id).is_some_and(|v| Arc::ptr_eq(v, &cancel_tx)) {
                guard.remove(&req_id);
            }
        }
        return Err("没有有效的对话消息".to_string());
    }

    let app_clone = app.clone();
    tauri::async_runtime::spawn(async move {
        let emit_event = |kind: &str, text: Option<String>, error: Option<String>| {
            let ev = AiStreamEvent {
                request_id: req_id.clone(),
                kind: kind.to_string(),
                text,
                error,
            };
            let _ = app_clone.emit_to(&target_label, "doraemon://ai-stream", ev);
        };

        let client = crate::http::shared_http_client();

        let mut body = serde_json::json!({
            "model": model,
            "messages": sanitized_msgs,
            "stream": true
        });
        if crate::commands::daily::openai_model_supports_temperature(&model) {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("temperature".to_string(), serde_json::json!(temp));
            }
        }
        let mut req = client
            .post(&endpoint)
            .header(reqwest::header::USER_AGENT, "Doraemon/0.1")
            .header("Accept", "text/event-stream, application/json")
            .json(&body);
        if !api_key.is_empty() {
            req = req.bearer_auth(&api_key);
        }

        let resp_res = tokio::select! {
            _ = wait_stream_cancelled(&mut cancel_rx) => {
                emit_event("aborted", None, None);
                remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                return;
            }
            r = tokio::time::timeout(Duration::from_secs(35), req.send()) => r,
        };

        let mut resp = match resp_res {
            Ok(Ok(r)) => r,
            Ok(Err(e)) => {
                emit_event("error", None, Some(format!("网络请求失败: {e}")));
                remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                return;
            }
            Err(_) => {
                emit_event("error", None, Some("请求超时，请检查接口地址与网络".to_string()));
                remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                return;
            }
        };

        let status = resp.status();
        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        if !status.is_success() {
            let err_body = tokio::select! {
                _ = wait_stream_cancelled(&mut cancel_rx) => {
                    emit_event("aborted", None, None);
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
                t = tokio::time::timeout(
                    Duration::from_secs(30),
                    crate::http::read_response_text_capped(resp, MAX_AI_HTTP_RESPONSE_BYTES),
                ) => {
                    t.ok().and_then(Result::ok).unwrap_or_default()
                }
            };
            emit_event("error", None, Some(extract_api_error_message(status, &err_body)));
            remove_stream_entry(&app_clone, &req_id, &cancel_tx);
            return;
        }

        // Graceful fallback if an OpenAI-compatible proxy returns plain JSON instead of SSE.
        if content_type.contains("application/json") {
            let raw_text = tokio::select! {
                _ = wait_stream_cancelled(&mut cancel_rx) => {
                    emit_event("aborted", None, None);
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
                t = tokio::time::timeout(
                    Duration::from_secs(30),
                    crate::http::read_response_text_capped(resp, MAX_AI_HTTP_RESPONSE_BYTES),
                ) => {
                    match t {
                        Ok(Ok(s)) => s,
                        Ok(Err(e)) => {
                            emit_event("error", None, Some(format!("读取响应失败: {e}")));
                            remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                            return;
                        }
                        Err(_) => {
                            emit_event("error", None, Some("读取模型响应超时".to_string()));
                            remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                            return;
                        }
                    }
                }
            };
            if let Ok(json) = serde_json::from_str::<Value>(&raw_text) {
                if let Some(msg) = json
                    .pointer("/choices/0/message/content")
                    .and_then(|v| v.as_str())
                {
                    emit_event("delta", Some(msg.to_string()), None);
                    emit_event("done", None, None);
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
                if let Some(err_msg) = json.pointer("/error/message").and_then(|v| v.as_str()) {
                    emit_event("error", None, Some(err_msg.to_string()));
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
            }
            emit_event("error", None, Some("模型返回了无法解析的 JSON 响应".to_string()));
            remove_stream_entry(&app_clone, &req_id, &cancel_tx);
            return;
        }

        let mut line_buf = SseLineBuffer::default();
        let mut batcher = StreamBatcher::new(&emit_event);
        let mut finished = false;
        let mut last_chunk_at = Instant::now();

        loop {
            let idle_remaining = Duration::from_secs(60).saturating_sub(last_chunk_at.elapsed());
            if idle_remaining.is_zero() {
                batcher.flush();
                emit_event("error", None, Some("模型响应超时（超过 60 秒无输出）".to_string()));
                remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                return;
            }

            let has_pending = batcher.has_pending();
            let flush_delay = if has_pending {
                batcher.time_until_flush()
            } else {
                Duration::from_secs(60)
            };

            let next_chunk = tokio::select! {
                _ = wait_stream_cancelled(&mut cancel_rx) => {
                    emit_event("aborted", None, None);
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
                _ = tokio::time::sleep(flush_delay), if has_pending => {
                    batcher.flush();
                    continue;
                }
                c = tokio::time::timeout(idle_remaining, resp.chunk()) => c,
            };

            match next_chunk {
                Ok(Ok(Some(bytes))) => {
                    last_chunk_at = Instant::now();
                    for line in line_buf.push(&bytes) {
                        match parse_sse_line(&line) {
                            ParsedSseLine::Ignore => {}
                            ParsedSseLine::Done => {
                                finished = true;
                                break;
                            }
                            ParsedSseLine::Delta { content, reasoning } => {
                                if let Some(r) = reasoning {
                                    batcher.push("reasoning", &r);
                                }
                                if let Some(c) = content {
                                    batcher.push("delta", &c);
                                }
                            }
                            ParsedSseLine::Error(msg) => {
                                batcher.flush();
                                emit_event("error", None, Some(msg));
                                remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                                return;
                            }
                        }
                    }
                    if finished {
                        break;
                    }
                }
                Ok(Ok(None)) => {
                    if let Some(tail) = line_buf.flush() {
                        match parse_sse_line(&tail) {
                            ParsedSseLine::Delta { content, reasoning } => {
                                if let Some(r) = reasoning {
                                    batcher.push("reasoning", &r);
                                }
                                if let Some(c) = content {
                                    batcher.push("delta", &c);
                                }
                            }
                            ParsedSseLine::Error(msg) => {
                                batcher.flush();
                                emit_event("error", None, Some(msg));
                                remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                                return;
                            }
                            ParsedSseLine::Ignore | ParsedSseLine::Done => {}
                        }
                    }
                    break;
                }
                Ok(Err(e)) => {
                    batcher.flush();
                    emit_event("error", None, Some(format!("读取流式响应中断: {e}")));
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
                Err(_) => {
                    batcher.flush();
                    emit_event("error", None, Some("模型响应超时（超过 60 秒无输出）".to_string()));
                    remove_stream_entry(&app_clone, &req_id, &cancel_tx);
                    return;
                }
            }
        }

        batcher.flush();
        emit_event("done", None, None);
        remove_stream_entry(&app_clone, &req_id, &cancel_tx);
    });

    Ok(())
}

fn remove_stream_entry(app: &AppHandle, req_id: &str, expected: &StreamCancelSender) {
    let state = app.state::<AppState>();
    if let Ok(mut guard) = state.ai_streams.lock() {
        if guard.get(req_id).is_some_and(|v| Arc::ptr_eq(v, expected)) {
            guard.remove(req_id);
        }
    };
}

// ---------------------------------------------------------------------------
// Popup bounds & floating window lifecycle ("ai-popup": bar <-> panel)
// ---------------------------------------------------------------------------

pub fn compute_ai_popup_bounds(
    wx: f64,
    wy: f64,
    ww: f64,
    wh: f64,
    cx: f64,
    cy: f64,
    is_panel: bool,
) -> (f64, f64, f64, f64) {
    let (target_w, target_h) = if is_panel {
        (PANEL_WIDTH, PANEL_HEIGHT)
    } else {
        (BAR_WIDTH, BAR_HEIGHT)
    };
    let width = target_w.min((ww - EDGE_MARGIN * 2.0).max(160.0));
    let height = target_h.min((wh - EDGE_MARGIN * 2.0).max(48.0));

    let min_x = wx + EDGE_MARGIN;
    let max_x = (wx + ww - width - EDGE_MARGIN).max(min_x);
    let min_y = wy + EDGE_MARGIN;
    let max_y = (wy + wh - height - EDGE_MARGIN).max(min_y);

    let x = (cx - width / 2.0).clamp(min_x, max_x).round();
    let y = if !is_panel {
        // Mini bar prefers floating directly above the cursor; flip below if near top edge.
        let above = cy - height - CURSOR_GAP_ABOVE;
        if above >= min_y {
            above.clamp(min_y, max_y).round()
        } else {
            (cy + CURSOR_GAP_BELOW).clamp(min_y, max_y).round()
        }
    } else {
        // Expanded panel prefers fitting below cursor, else above, else centered/clamped.
        let below = cy + 14.0;
        let above = cy - height - 14.0;
        if below + height <= wy + wh - EDGE_MARGIN {
            below.clamp(min_y, max_y).round()
        } else if above >= min_y {
            above.clamp(min_y, max_y).round()
        } else {
            (wy + (wh - height) / 2.0).clamp(min_y, max_y).round()
        }
    };

    (x, y, width, height)
}

fn resolve_work_area(app: &AppHandle, anchor: (f64, f64)) -> (f64, f64, f64, f64) {
    if let Some(area) = crate::commands::clipboard::macos_display_work_area(anchor.0, anchor.1) {
        return area;
    }
    let monitors = app.available_monitors().unwrap_or_default();
    let picked = monitors
        .iter()
        .find(|m| {
            let sf = m.scale_factor();
            let mp = m.position().to_logical::<f64>(sf);
            let ms = m.size().to_logical::<f64>(sf);
            anchor.0 >= mp.x
                && anchor.0 < mp.x + ms.width
                && anchor.1 >= mp.y
                && anchor.1 < mp.y + ms.height
        })
        .or_else(|| monitors.first());
    if let Some(m) = picked {
        let sf = m.scale_factor();
        let mp = m.position().to_logical::<f64>(sf);
        let ms = m.size().to_logical::<f64>(sf);
        (mp.x, mp.y, ms.width, ms.height)
    } else {
        (0.0, 0.0, 1440.0, 900.0)
    }
}

fn show_popup_window(win: &tauri::WebviewWindow, activate: bool) {
    #[cfg(target_os = "macos")]
    {
        let win_main = win.clone();
        let _ = win.run_on_main_thread(move || {
            if let Ok(ns_win) = win_main.ns_window() {
                if !ns_win.is_null() {
                    unsafe {
                        if activate {
                            doraemon_sel_order_front_active(ns_win);
                        } else {
                            doraemon_sel_order_front_inactive(ns_win);
                        }
                    }
                }
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = win.show();
        if activate {
            let _ = win.set_focus();
        }
    }
}

fn should_hide_popup_on_blur(
    is_panel: bool,
    pinned: bool,
    now_ms: i64,
    last_show_ms: i64,
    suppress_until_ms: i64,
) -> bool {
    if now_ms - last_show_ms <= BLUR_DEBOUNCE_MS || now_ms < suppress_until_ms {
        return false;
    }
    if is_panel && pinned {
        return false;
    }
    true
}

fn save_pending_bounds(x: f64, y: f64, w: f64, h: f64) {
    let slot = POPUP_PENDING_BOUNDS.get_or_init(|| Mutex::new((0.0, 0.0, BAR_WIDTH, BAR_HEIGHT)));
    if let Ok(mut guard) = slot.lock() {
        *guard = (x, y, w, h);
    }
}

fn load_pending_bounds() -> (f64, f64, f64, f64) {
    POPUP_PENDING_BOUNDS
        .get()
        .and_then(|m| m.lock().ok().map(|g| *g))
        .unwrap_or((0.0, 0.0, BAR_WIDTH, BAR_HEIGHT))
}

fn claim_pending_popup_reveal(
    pending_seq: &AtomicU64,
    open_seq: &AtomicU64,
    expected_seq: u64,
) -> bool {
    if expected_seq == 0 || open_seq.load(Ordering::SeqCst) != expected_seq {
        return false;
    }
    pending_seq
        .compare_exchange(expected_seq, 0, Ordering::SeqCst, Ordering::SeqCst)
        .is_ok()
}

fn reveal_ai_popup_internal(app: &AppHandle, expected_seq: u64) -> bool {
    if !claim_pending_popup_reveal(&POPUP_PENDING_REVEAL_SEQ, &POPUP_OPEN_SEQ, expected_seq) {
        return false;
    }
    POPUP_WEBVIEW_READY.store(true, Ordering::SeqCst);
    let app_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if POPUP_OPEN_SEQ.load(Ordering::SeqCst) != expected_seq {
            return;
        }
        let Some(win) = app_main.get_webview_window("ai-popup") else {
            POPUP_WEBVIEW_READY.store(false, Ordering::SeqCst);
            return;
        };
        let (x, y, w, h) = load_pending_bounds();
        let now_ms = chrono::Utc::now().timestamp_millis();
        LAST_POPUP_SHOW_MS.store(now_ms, Ordering::SeqCst);
        suppress_blur(360);
        show_popup_window(&win, POPUP_IS_PANEL.load(Ordering::Acquire));
        POPUP_VISIBLE.store(true, Ordering::SeqCst);
        set_native_popup_frame(x, y, w, h, true);
    });
    true
}

fn schedule_pending_popup_reveal_fallback(app: &AppHandle, seq: u64) {
    let app_fallback = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_millis(500)).await;
        let _ = reveal_ai_popup_internal(&app_fallback, seq);
    });
}

pub fn hide_ai_popup_internal(app: &AppHandle, restore_focus: bool) {
    let had_pending = POPUP_PENDING_REVEAL_SEQ.swap(0, Ordering::SeqCst) != 0;
    let was_visible = POPUP_VISIBLE.swap(false, Ordering::SeqCst);
    if !was_visible && !had_pending {
        return;
    }
    POPUP_OPEN_SEQ.fetch_add(1, Ordering::SeqCst);
    POPUP_IS_PANEL.store(false, Ordering::SeqCst);
    set_native_popup_frame(0.0, 0.0, 0.0, 0.0, false);
    if let Some(win) = app.get_webview_window("ai-popup") {
        let _ = win.hide();
    }
    crate::commands::system::schedule_auxiliary_window_idle_destroy(app, "ai-popup", 180);
    if restore_focus && was_visible {
        let pid = POPUP_TARGET_PID.load(Ordering::SeqCst);
        if pid > 0 {
            let _ = crate::commands::clipboard::macos_activate_pid(pid);
        }
    }
}

fn suppress_blur(ms: i64) {
    let until = chrono::Utc::now().timestamp_millis() + ms;
    SUPPRESS_BLUR_UNTIL_MS.store(until, Ordering::SeqCst);
}

fn truncate_selection(raw: &str) -> (String, bool) {
    let normalized = raw.replace("\r\n", "\n");
    let trimmed = normalized.trim();
    let mut iter = trimmed.chars();
    let kept: String = iter.by_ref().take(MAX_SELECTION_CHARS).collect();
    let truncated = iter.next().is_some();
    (kept, truncated)
}

fn show_ai_popup_internal(
    app: &AppHandle,
    text: String,
    source_app: String,
    target_pid: i32,
    mode: &str,
    action: Option<String>,
    anchor: Option<(f64, f64)>,
) -> Result<(), String> {
    let is_panel = mode == "panel";
    crate::commands::system::cancel_auxiliary_window_idle_destroy("ai-popup");
    let (cleaned_text, truncated) = truncate_selection(&text);
    let now_ms = chrono::Utc::now().timestamp_millis();
    let seq = POPUP_OPEN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;

    let state = app.state::<AppState>();
    let settings = state.db.load_settings();
    let has_api_key = has_stored_api_key(&state.db);
    let is_local = is_localhost_url(&settings.ai.base_url);

    let pt = anchor
        .or_else(crate::commands::capture::current_cursor_global_dip)
        .unwrap_or((600.0, 380.0));
    save_anchor(pt.0, pt.1);

    let self_pid = std::process::id() as i32;
    let valid_pid = if target_pid > 0 && target_pid != self_pid {
        target_pid
    } else {
        0
    };
    POPUP_TARGET_PID.store(valid_pid, Ordering::SeqCst);

    let payload = AiPopupOpenedPayload {
        seq,
        mode: if is_panel { "panel" } else { "bar" }.to_string(),
        text: cleaned_text,
        truncated,
        source_app,
        action,
        has_api_key,
        is_local_endpoint: is_local,
        model: settings.ai.model.clone(),
        base_url: settings.ai.base_url.clone(),
        pinned: POPUP_PINNED.load(Ordering::SeqCst),
        has_target_app: POPUP_TARGET_PID.load(Ordering::SeqCst) > 0,
        accessibility_trusted: crate::commands::clipboard::macos_can_post_events(false),
        opened_at: now_ms,
    };
    save_last_payload(payload.clone());

    let (wx, wy, ww, wh) = resolve_work_area(app, pt);
    let (x, y, w, h) = compute_ai_popup_bounds(wx, wy, ww, wh, pt.0, pt.1, is_panel);

    POPUP_IS_PANEL.store(is_panel, Ordering::SeqCst);
    LAST_POPUP_SHOW_MS.store(now_ms, Ordering::SeqCst);
    suppress_blur(360);

    if let Some(win) = app.get_webview_window("ai-popup") {
        let _ = win.set_size(LogicalSize::new(w, h));
        let _ = win.set_position(LogicalPosition::new(x, y));
        let _ = win.set_visible_on_all_workspaces(true);
        let _ = app.emit_to("ai-popup", "doraemon://ai-popup-opened", payload);
        if POPUP_WEBVIEW_READY.load(Ordering::Acquire) {
            POPUP_PENDING_REVEAL_SEQ.store(0, Ordering::SeqCst);
            show_popup_window(&win, is_panel);
            POPUP_VISIBLE.store(true, Ordering::SeqCst);
            set_native_popup_frame(x, y, w, h, true);
        } else {
            save_pending_bounds(x, y, w, h);
            POPUP_PENDING_REVEAL_SEQ.store(seq, Ordering::SeqCst);
            schedule_pending_popup_reveal_fallback(app, seq);
        }
        return Ok(());
    }

    POPUP_WEBVIEW_READY.store(false, Ordering::SeqCst);
    save_pending_bounds(x, y, w, h);
    POPUP_PENDING_REVEAL_SEQ.store(seq, Ordering::SeqCst);

    let win = WebviewWindowBuilder::new(
        app,
        "ai-popup",
        WebviewUrl::App("index.html?window=ai-popup".into()),
    )
    .title("Doraemon AI 划词分析")
    .inner_size(w, h)
    .position(x, y)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(false)
    .accept_first_mouse(true)
    .visible(false)
    .build()
    .map_err(|e| {
        POPUP_PENDING_REVEAL_SEQ.store(0, Ordering::SeqCst);
        format!("创建 AI 划词浮窗失败: {e}")
    })?;

    let _ = win.set_visible_on_all_workspaces(true);

    let app_for_events = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            POPUP_WEBVIEW_READY.store(false, Ordering::SeqCst);
            POPUP_PENDING_REVEAL_SEQ.store(0, Ordering::SeqCst);
            POPUP_VISIBLE.store(false, Ordering::SeqCst);
            POPUP_IS_PANEL.store(false, Ordering::SeqCst);
            set_native_popup_frame(0.0, 0.0, 0.0, 0.0, false);
        }
        WindowEvent::Focused(false) => {
            let now = chrono::Utc::now().timestamp_millis();
            if !should_hide_popup_on_blur(
                POPUP_IS_PANEL.load(Ordering::SeqCst),
                POPUP_PINNED.load(Ordering::SeqCst),
                now,
                LAST_POPUP_SHOW_MS.load(Ordering::SeqCst),
                SUPPRESS_BLUR_UNTIL_MS.load(Ordering::SeqCst),
            ) {
                return;
            }
            hide_ai_popup_internal(&app_for_events, false);
        }
        _ => {}
    });

    // Defer ordering front until AiPopupWindow paints its first transparent frame to avoid a cold-start black bar flash.
    schedule_pending_popup_reveal_fallback(app, seq);
    Ok(())
}

#[tauri::command]
pub fn reveal_ai_popup(app: AppHandle, seq: u64) -> bool {
    reveal_ai_popup_internal(&app, seq)
}

#[tauri::command]
pub fn get_ai_popup_state() -> Option<AiPopupOpenedPayload> {
    LAST_POPUP_PAYLOAD
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
}

#[tauri::command]
pub async fn open_ai_popup_with_text(
    app: AppHandle,
    text: String,
    action: Option<String>,
    mode: Option<String>,
    source_app: Option<String>,
) -> Result<(), String> {
    let front = crate::commands::clipboard::macos_frontmost_pid();
    let resolved_mode = match mode.as_deref() {
        Some("bar") => "bar",
        _ => "panel",
    };
    let source = source_app.unwrap_or_else(|| "Doraemon".to_string());

    #[cfg(target_os = "macos")]
    {
        // Dispatch AppKit work-area & window construction onto the main thread asynchronously
        // so the IPC command never blocks main/Tokio threads and NSScreen stays main-thread safe.
        let (tx, rx) = tokio::sync::oneshot::channel();
        let app_main = app.clone();
        app.run_on_main_thread(move || {
            let res = show_ai_popup_internal(
                &app_main,
                text,
                source,
                front,
                resolved_mode,
                action,
                None,
            );
            let _ = tx.send(res);
        })
        .map_err(|e| format!("调度打开 AI 浮窗失败: {e}"))?;
        rx.await
            .map_err(|_| "打开 AI 浮窗任务已中断".to_string())?
    }
    #[cfg(not(target_os = "macos"))]
    {
        // Avoid Windows WebView2 deadlock by building the window from a blocking worker thread.
        tauri::async_runtime::spawn_blocking(move || {
            show_ai_popup_internal(&app, text, source, front, resolved_mode, action, None)
        })
        .await
        .map_err(|e| format!("打开 AI 浮窗任务异常中断: {e}"))?
    }
}

#[tauri::command]
pub fn hide_ai_popup(app: AppHandle, restore_focus: Option<bool>) {
    MOUSE_TRIGGER_SEQ.fetch_add(1, Ordering::SeqCst);
    hide_ai_popup_internal(&app, restore_focus.unwrap_or(false));
}

#[tauri::command]
pub fn set_ai_popup_mode(app: AppHandle, mode: String) -> Result<bool, String> {
    let is_panel = mode == "panel";
    let Some(win) = app.get_webview_window("ai-popup") else {
        return Ok(false);
    };
    let anchor = load_anchor()
        .or_else(crate::commands::capture::current_cursor_global_dip)
        .unwrap_or((600.0, 380.0));
    let (wx, wy, ww, wh) = resolve_work_area(&app, anchor);
    let (x, y, w, h) = compute_ai_popup_bounds(wx, wy, ww, wh, anchor.0, anchor.1, is_panel);

    suppress_blur(380);
    POPUP_WEBVIEW_READY.store(true, Ordering::SeqCst);
    POPUP_PENDING_REVEAL_SEQ.store(0, Ordering::SeqCst);
    POPUP_IS_PANEL.store(is_panel, Ordering::SeqCst);
    let _ = win.set_size(LogicalSize::new(w, h));
    let _ = win.set_position(LogicalPosition::new(x, y));
    show_popup_window(&win, is_panel);
    POPUP_VISIBLE.store(true, Ordering::SeqCst);
    set_native_popup_frame(x, y, w, h, true);
    Ok(is_panel)
}

#[tauri::command]
pub fn set_ai_popup_pinned(pinned: bool) -> bool {
    POPUP_PINNED.store(pinned, Ordering::SeqCst);
    pinned
}

#[tauri::command]
pub async fn paste_ai_result(app: AppHandle, text: String) -> Result<bool, String> {
    if text.is_empty() {
        return Ok(false);
    }
    let app_for_copy = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        let state = app_for_copy.state::<AppState>();
        crate::commands::clipboard::write_text_to_clipboard(&state, &text)
    })
    .await
    .map_err(|e| format!("写入剪贴板任务异常中断: {e}"))??;

    #[cfg(target_os = "macos")]
    {
        let pid = POPUP_TARGET_PID.load(Ordering::SeqCst);
        if pid <= 0 || !crate::commands::clipboard::macos_can_post_events(false) {
            return Ok(false);
        }
        hide_ai_popup_internal(&app, false);
        let _ = tauri::async_runtime::spawn_blocking(move || {
            crate::commands::clipboard::macos_activate_pid(pid)
        })
        .await;
        tokio::time::sleep(Duration::from_millis(90)).await;
        let posted = tauri::async_runtime::spawn_blocking(move || unsafe {
            doraemon_cb_post_cmd_v(pid)
        })
        .await
        .map_err(|e| format!("发送粘贴按键失败: {e}"))?;
        Ok(posted)
    }
    #[cfg(not(target_os = "macos"))]
    {
        Ok(false)
    }
}

#[tauri::command]
pub fn trigger_ai_selection_shortcut(app: AppHandle) -> Result<(), String> {
    let handle = app.clone();
    std::thread::spawn(move || {
        let _ = trigger_ai_selection_shortcut_internal(&handle);
    });
    Ok(())
}

#[tauri::command]
pub async fn list_selectable_apps() -> Result<Vec<SelectableAppInfo>, String> {
    #[cfg(target_os = "macos")]
    {
        tokio::task::spawn_blocking(|| {
            let raw = unsafe { take_c_string(doraemon_sel_list_apps_json()) }.unwrap_or_default();
            if raw.trim().is_empty() {
                return Ok(Vec::new());
            }
            serde_json::from_str::<Vec<SelectableAppInfo>>(&raw)
                .map_err(|e| format!("解析本机应用列表失败: {e}"))
        })
        .await
        .map_err(|e| format!("读取本机应用列表任务异常: {e}"))?
    }
    #[cfg(not(target_os = "macos"))]
    {
        // shortcut: non-macOS app enumeration deferred; manual app name / executable input remains available
        Ok(Vec::new())
    }
}

pub(crate) fn should_trigger_selection_for_app(
    app_name: &str,
    bundle_id: &str,
    ai: &AiConfig,
) -> bool {
    if ai.selection_app_mode.eq_ignore_ascii_case("whitelist") {
        crate::commands::clipboard::is_ignored_app(app_name, bundle_id, &ai.selection_allowed_apps)
    } else {
        !crate::commands::clipboard::is_ignored_app(app_name, bundle_id, &ai.selection_ignored_apps)
    }
}

#[tauri::command]
pub fn open_ai_settings(app: AppHandle) -> Result<(), String> {
    hide_ai_popup_internal(&app, false);
    crate::commands::system::show_main_window_internal(&app, Some("settings".to_string()))?;
    let _ = app.emit("doraemon://open-settings-tab", "ai");
    Ok(())
}

// ---------------------------------------------------------------------------
// Native text-selection capture & passive mouse monitor
// ---------------------------------------------------------------------------

#[derive(Debug, Default, Clone, Copy, PartialEq, Eq, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct AxElementFacts {
    valid: bool,
    is_secure: bool,
    in_web_area: bool,
    in_chrome: bool,
    in_form: bool,
    is_editable: bool,
    is_non_text_chrome: bool,
}

#[derive(Debug, Default, Clone, serde::Deserialize)]
#[serde(default, rename_all = "camelCase")]
struct AxInspection {
    trusted: bool,
    text: String,
    focused: AxElementFacts,
    down_hit: AxElementFacts,
    up_hit: AxElementFacts,
    web_area_contains_down: Option<bool>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum AxSelectionDecision {
    Allow { skip_cmd_c: bool },
    Block,
}

fn is_lazy_ax_browser_bundle_id(bundle_id: &str) -> bool {
    if crate::translate_bridge::is_chromium_bundle_id(bundle_id) {
        return true;
    }
    let lower = bundle_id.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "com.microsoft.edgemac.canary"
            | "com.brave.browser.nightly"
            | "com.operasoftware.operagx"
            | "com.operasoftware.operaair"
            | "ai.perplexity.comet"
            | "com.openai.atlas"
            | "org.mozilla.firefox"
            | "org.mozilla.firefoxdeveloperedition"
            | "org.mozilla.nightly"
            | "app.zen-browser.zen"
            | "io.github.zen_browser.zen"
            | "org.mozilla.librewolf"
            | "net.waterfox.waterfox"
            | "one.ablaze.floorp"
    )
}

fn is_browser_bundle_id(bundle_id: &str) -> bool {
    if is_lazy_ax_browser_bundle_id(bundle_id) {
        return true;
    }
    let lower = bundle_id.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "com.apple.safari"
            | "com.apple.safaritechnologypreview"
            | "com.kagi.kagimacos"
            | "com.duckduckgo.macos.browser"
            | "com.sigmaos.sigmaos.macos"
    )
}

fn evaluate_ax_selection(
    ax: &AxInspection,
    is_browser: bool,
    is_auto_mini_bar: bool,
) -> AxSelectionDecision {
    if ax.focused.is_secure || ax.down_hit.is_secure || ax.up_hit.is_secure {
        return AxSelectionDecision::Block;
    }

    let skip_cmd_c =
        ax.text.trim().is_empty() && ax.focused.valid && ax.focused.is_non_text_chrome;

    if !is_auto_mini_bar {
        return AxSelectionDecision::Allow { skip_cmd_c };
    }

    if !ax.trusted {
        return AxSelectionDecision::Allow { skip_cmd_c: true };
    }

    let is_form = |f: &AxElementFacts| f.valid && (f.in_form || f.is_editable);
    if is_form(&ax.focused)
        || is_form(&ax.down_hit)
        || (!ax.down_hit.valid && is_form(&ax.up_hit))
    {
        return AxSelectionDecision::Block;
    }

    let is_chrome = |f: &AxElementFacts| f.valid && f.in_chrome;
    if is_chrome(&ax.focused)
        || is_chrome(&ax.down_hit)
        || (!ax.down_hit.valid && is_chrome(&ax.up_hit))
    {
        return AxSelectionDecision::Block;
    }

    if is_browser {
        if ax.focused.valid && !ax.focused.in_web_area {
            return AxSelectionDecision::Block;
        }
        let pointer_hit = if ax.down_hit.valid {
            ax.down_hit
        } else {
            ax.up_hit
        };
        let pointer_in_page = (pointer_hit.valid && pointer_hit.in_web_area)
            || (ax.focused.valid
                && ax.focused.in_web_area
                && ax.web_area_contains_down == Some(true));
        if !pointer_in_page {
            return AxSelectionDecision::Block;
        }
    }

    AxSelectionDecision::Allow { skip_cmd_c }
}

#[cfg(target_os = "macos")]
struct AppMeta {
    name: String,
    bundle_id: String,
    pid: i32,
}

#[cfg(target_os = "macos")]
fn query_app_meta(pid: i32) -> AppMeta {
    let raw = unsafe { take_c_string(doraemon_sel_app_info_json(pid)) }.unwrap_or_default();
    let json = serde_json::from_str::<Value>(&raw).unwrap_or(Value::Null);
    AppMeta {
        name: json
            .get("name")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        bundle_id: json
            .get("bundleId")
            .and_then(|v| v.as_str())
            .unwrap_or("")
            .to_string(),
        pid: json
            .get("pid")
            .and_then(|v| v.as_i64())
            .map(|v| v as i32)
            .unwrap_or(pid),
    }
}

#[cfg(target_os = "macos")]
fn capture_selected_text_macos(
    app: &AppHandle,
    pid: i32,
    bundle_id: &str,
    points: Option<(f64, f64, f64, f64)>,
    is_auto_mini_bar: bool,
    allow_cmd_c_fallback: bool,
    timeout_ms: i32,
    expected_seq: Option<u64>,
) -> Option<String> {
    let is_browser = is_browser_bundle_id(bundle_id);
    let wake_browser_ax = is_auto_mini_bar && is_lazy_ax_browser_bundle_id(bundle_id);
    let (down_x, down_y, up_x, up_y, has_points) = match points {
        Some((dx, dy, ux, uy)) => (dx, dy, ux, uy, true),
        None => (0.0, 0.0, 0.0, 0.0, false),
    };
    let ax_raw = unsafe {
        take_c_string(doraemon_sel_inspect_ax_json(
            pid,
            down_x,
            down_y,
            up_x,
            up_y,
            has_points,
            wake_browser_ax,
        ))
    }
    .unwrap_or_default();
    let ax = serde_json::from_str::<AxInspection>(&ax_raw).unwrap_or_default();
    let skip_cmd_c = match evaluate_ax_selection(&ax, is_browser, is_auto_mini_bar) {
        AxSelectionDecision::Block => return None,
        AxSelectionDecision::Allow { skip_cmd_c } => skip_cmd_c,
    };

    if !ax.text.trim().is_empty() {
        return Some(ax.text);
    }

    if !allow_cmd_c_fallback || skip_cmd_c {
        return None;
    }
    if !crate::commands::clipboard::macos_can_post_events(false) {
        return None;
    }

    let lock = CMD_C_CAPTURE_LOCK.get_or_init(|| Mutex::new(()));
    let _guard = lock.lock().ok()?;
    if let Some(seq) = expected_seq {
        if MOUSE_TRIGGER_SEQ.load(Ordering::SeqCst) != seq {
            return None;
        }
    }
    let state = app.state::<AppState>();
    state
        .clipboard_capture_suppressed
        .store(true, Ordering::SeqCst);

    let mut final_count: isize = -1;
    let captured = unsafe {
        take_c_string(doraemon_sel_capture_cmd_c(
            pid,
            timeout_ms,
            &mut final_count as *mut isize,
        ))
    };

    if final_count >= 0 {
        state
            .clipboard_suppressed_change_count
            .store(final_count, Ordering::SeqCst);
    }
    state
        .clipboard_capture_suppressed
        .store(false, Ordering::SeqCst);

    captured.filter(|s| !s.trim().is_empty())
}

pub fn trigger_ai_selection_shortcut_internal(app: &AppHandle) -> Result<(), String> {
    MOUSE_TRIGGER_SEQ.fetch_add(1, Ordering::SeqCst);

    #[cfg(target_os = "macos")]
    {
        let self_pid = std::process::id() as i32;
        let meta = query_app_meta(0);
        let is_external = meta.pid > 0 && meta.pid != self_pid;
        let text = if is_external {
            // Brief settle pause so global hotkey modifiers finish releasing before Cmd+C fallback.
            std::thread::sleep(Duration::from_millis(35));
            capture_selected_text_macos(
                app,
                meta.pid,
                &meta.bundle_id,
                None,
                false,
                true,
                220,
                None,
            )
            .unwrap_or_default()
        } else {
            String::new()
        };
        let app_clone = app.clone();
        let source = if meta.name.is_empty() {
            "快捷唤起".to_string()
        } else {
            meta.name
        };
        let target_pid = if is_external { meta.pid } else { 0 };
        let anchor = crate::commands::capture::current_cursor_global_dip();
        let _ = app.run_on_main_thread(move || {
            let _ = show_ai_popup_internal(
                &app_clone,
                text,
                source,
                target_pid,
                "panel",
                None,
                anchor,
            );
        });
        Ok(())
    }
    #[cfg(not(target_os = "macos"))]
    {
        // shortcut: global automatic selection capture is implemented via macOS Accessibility/CGEvent; non-macOS shortcut opens the AI panel directly for paste/input.
        // Avoid Windows WebView2 deadlock by building the window from a blocking worker thread.
        let app_clone = app.clone();
        tauri::async_runtime::spawn_blocking(move || {
            let _ = show_ai_popup_internal(
                &app_clone,
                String::new(),
                "快捷唤起".to_string(),
                0,
                "panel",
                None,
                None,
            );
        });
        Ok(())
    }
}

pub fn cancel_pending_mouse_selection() {
    MOUSE_TRIGGER_SEQ.fetch_add(1, Ordering::SeqCst);
}

#[cfg(target_os = "macos")]
struct PendingMouseTrigger {
    seq: u64,
    down_x: f64,
    down_y: f64,
    x: f64,
    y: f64,
    pid: i32,
    deadline: Instant,
}

#[cfg(target_os = "macos")]
static MOUSE_SELECTION_WORKER: OnceLock<Arc<(Mutex<Option<PendingMouseTrigger>>, Condvar)>> =
    OnceLock::new();

#[cfg(target_os = "macos")]
fn mouse_selection_worker() -> &'static Arc<(Mutex<Option<PendingMouseTrigger>>, Condvar)> {
    MOUSE_SELECTION_WORKER.get_or_init(|| {
        let pair = Arc::new((Mutex::new(None::<PendingMouseTrigger>), Condvar::new()));
        let pair_bg = Arc::clone(&pair);
        let _ = std::thread::Builder::new()
            .name("doraemon-ai-selection".to_string())
            .spawn(move || run_mouse_selection_worker(pair_bg));
        pair
    })
}

#[cfg(target_os = "macos")]
fn run_mouse_selection_worker(pair: Arc<(Mutex<Option<PendingMouseTrigger>>, Condvar)>) {
    let (lock, cvar) = &*pair;
    loop {
        let trigger = {
            let Ok(mut pending) = lock.lock() else {
                return;
            };
            loop {
                match pending.as_ref() {
                    None => {
                        pending = match cvar.wait(pending) {
                            Ok(g) => g,
                            Err(_) => return,
                        };
                    }
                    Some(t) => {
                        let now = Instant::now();
                        if now >= t.deadline {
                            break pending.take().unwrap();
                        }
                        let wait_for = t.deadline.saturating_duration_since(now);
                        let (g, _) = match cvar.wait_timeout(pending, wait_for) {
                            Ok(res) => res,
                            Err(_) => return,
                        };
                        pending = g;
                    }
                }
            }
        };

        handle_debounced_mouse_selection(trigger);
    }
}

#[cfg(target_os = "macos")]
fn handle_debounced_mouse_selection(trigger: PendingMouseTrigger) {
    let PendingMouseTrigger {
        seq,
        down_x,
        down_y,
        x,
        y,
        pid,
        deadline: _,
    } = trigger;

    if MOUSE_TRIGGER_SEQ.load(Ordering::SeqCst) != seq {
        return;
    }

    // Do not clobber an open expanded analysis panel.
    if POPUP_VISIBLE.load(Ordering::Acquire) && POPUP_IS_PANEL.load(Ordering::Acquire) {
        return;
    }

    let Some(app) = get_app_handle() else {
        return;
    };

    // Do not send synthetic Cmd+C into underlying apps while capture overlays are active.
    if app.webview_windows().iter().any(|(label, win)| {
        (label == "capture" || label.starts_with("capture-")) && win.is_visible().unwrap_or(false)
    }) {
        return;
    }

    let state = app.state::<AppState>();
    let settings = state.db.load_settings();
    if !settings.ai.selection_enabled {
        return;
    }

    // Fetch frontmost app metadata once and reuse it directly when PID matches (avoiding duplicate ObjC queries).
    let front = query_app_meta(0);
    if front.pid > 0 && pid > 0 && front.pid != pid {
        return;
    }
    let meta = if front.pid > 0 || pid <= 0 {
        front
    } else {
        query_app_meta(pid)
    };
    let effective_pid = if pid > 0 { pid } else { meta.pid };
    if !should_trigger_selection_for_app(&meta.name, &meta.bundle_id, &settings.ai) {
        return;
    }

    let Some(selected) = capture_selected_text_macos(
        &app,
        effective_pid,
        &meta.bundle_id,
        Some((down_x, down_y, x, y)),
        true,
        settings.ai.selection_use_cmd_c_fallback,
        130,
        Some(seq),
    ) else {
        return;
    };

    let min_chars = settings.ai.selection_min_chars.clamp(1, 50) as usize;
    if selected.trim().chars().count() < min_chars {
        return;
    }

    if MOUSE_TRIGGER_SEQ.load(Ordering::SeqCst) != seq {
        return;
    }

    let app_main = app.clone();
    let source_name = meta.name;
    let _ = app.run_on_main_thread(move || {
        if MOUSE_TRIGGER_SEQ.load(Ordering::SeqCst) != seq {
            return;
        }
        let _ = show_ai_popup_internal(
            &app_main,
            selected,
            source_name,
            effective_pid,
            "bar",
            None,
            Some((x, y)),
        );
    });
}

#[cfg(target_os = "macos")]
extern "C" fn on_native_mouse_selection(
    down_x: f64,
    down_y: f64,
    x: f64,
    y: f64,
    pid: i32,
    click_count: i32,
) {
    let seq = MOUSE_TRIGGER_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    // Give triple-click a window to supersede double-click and let apps commit the selection range.
    let wait_ms = if click_count == 2 { 160 } else { 90 };
    let pair = mouse_selection_worker();
    if let Ok(mut pending) = pair.0.lock() {
        *pending = Some(PendingMouseTrigger {
            seq,
            down_x,
            down_y,
            x,
            y,
            pid,
            deadline: Instant::now() + Duration::from_millis(wait_ms),
        });
        pair.1.notify_one();
    }
}

#[cfg(target_os = "macos")]
extern "C" fn on_native_mouse_dismiss(restore_focus: bool) {
    MOUSE_TRIGGER_SEQ.fetch_add(1, Ordering::SeqCst);
    if !POPUP_VISIBLE.load(Ordering::Acquire) || POPUP_IS_PANEL.load(Ordering::Acquire) {
        return;
    }
    if let Some(app) = get_app_handle() {
        let app_main = app.clone();
        let _ = app.run_on_main_thread(move || {
            if POPUP_VISIBLE.load(Ordering::Acquire) && !POPUP_IS_PANEL.load(Ordering::Acquire) {
                hide_ai_popup_internal(&app_main, restore_focus);
            }
        });
    }
}

pub fn sync_selection_monitor(app: &AppHandle, enabled: bool) {
    store_app_handle(app);
    #[cfg(target_os = "macos")]
    unsafe {
        if enabled {
            doraemon_sel_start_mouse_monitor(on_native_mouse_selection, on_native_mouse_dismiss);
        } else {
            doraemon_sel_stop_mouse_monitor();
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = enabled;
    }
}

pub fn stop_selection_monitor() {
    #[cfg(target_os = "macos")]
    unsafe {
        doraemon_sel_stop_mouse_monitor();
    }
}

// ---------------------------------------------------------------------------
// Unit tests
// ---------------------------------------------------------------------------

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn normalizes_openai_base_url_variants_and_rejects_unsafe_schemes() {
        assert_eq!(
            normalize_openai_base_url("https://api.openai.com/v1/").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_openai_base_url("https://api.openai.com/v1/chat/completions").unwrap(),
            "https://api.openai.com/v1"
        );
        assert_eq!(
            normalize_openai_base_url("https://api.deepseek.com/models?foo=1#bar").unwrap(),
            "https://api.deepseek.com"
        );
        assert_eq!(
            normalize_openai_base_url("http://127.0.0.1:12200/v1/chat/completions/").unwrap(),
            "http://127.0.0.1:12200/v1"
        );
        assert!(normalize_openai_base_url("").is_err());
        assert!(normalize_openai_base_url("file:///etc/passwd").is_err());
        assert!(normalize_openai_base_url("ftp://example.com/v1").is_err());
        assert!(normalize_openai_base_url("https://user:pass@api.openai.com/v1").is_err());
    }

    #[test]
    fn detects_localhost_endpoints_accurately() {
        assert!(is_localhost_url("http://127.0.0.1:11434/v1"));
        assert!(is_localhost_url("http://localhost:12200/v1"));
        assert!(is_localhost_url("http://[::1]:8000/v1"));
        assert!(!is_localhost_url("https://api.openai.com/v1"));
        assert!(!is_localhost_url("https://localhost.evil.com/v1"));
    }

    #[test]
    fn buffers_split_utf8_and_parses_sse_events() {
        let mut buf = SseLineBuffer::default();
        let line1 = "data: {\"choices\":[{\"delta\":{\"content\":\"你好世界\"}}]}\r\n";
        let bytes = line1.as_bytes();
        // Split right inside a 3-byte Chinese UTF-8 sequence.
        let split = bytes.iter().position(|&b| b >= 0x80).unwrap() + 1;
        assert!(buf.push(&bytes[..split]).is_empty());
        let out = buf.push(&bytes[split..]);
        assert_eq!(out.len(), 1);
        assert_eq!(
            parse_sse_line(&out[0]),
            ParsedSseLine::Delta {
                content: Some("你好世界".to_string()),
                reasoning: None
            }
        );

        assert_eq!(
            parse_sse_line("data:{\"choices\":[{\"delta\":{\"reasoning_content\":\"思考中\"}}]}"),
            ParsedSseLine::Delta {
                content: None,
                reasoning: Some("思考中".to_string())
            }
        );
        assert_eq!(parse_sse_line("data: [DONE]"), ParsedSseLine::Done);
        assert_eq!(parse_sse_line(": keep-alive"), ParsedSseLine::Ignore);
        assert_eq!(
            parse_sse_line("data: {\"error\":{\"message\":\"rate limit\"}}"),
            ParsedSseLine::Error("rate limit".to_string())
        );
    }

    #[test]
    fn clamps_and_flips_popup_bounds_within_work_area() {
        // Near top edge: mini bar flips below cursor.
        let (x, y, w, h) = compute_ai_popup_bounds(0.0, 25.0, 1440.0, 875.0, 720.0, 40.0, false);
        assert_eq!((w, h), (BAR_WIDTH, BAR_HEIGHT));
        assert!(y >= 40.0 + CURSOR_GAP_BELOW - 1.0);
        assert!(x >= EDGE_MARGIN && x + w <= 1440.0 - EDGE_MARGIN);

        // Normal middle area: mini bar floats above cursor.
        let (_, y_mid, _, _) =
            compute_ai_popup_bounds(0.0, 25.0, 1440.0, 875.0, 720.0, 400.0, false);
        assert_eq!(y_mid, (400.0 - BAR_HEIGHT - CURSOR_GAP_ABOVE).round());

        // Far right edge: panel stays clamped inside monitor work area.
        let (px, py, pw, ph) =
            compute_ai_popup_bounds(100.0, 0.0, 1280.0, 720.0, 1370.0, 700.0, true);
        assert!(px >= 100.0 + EDGE_MARGIN);
        assert!(px + pw <= 100.0 + 1280.0 - EDGE_MARGIN);
        assert!(py >= EDGE_MARGIN);
        assert!(py + ph <= 720.0 - EDGE_MARGIN);
    }

    #[test]
    fn masks_api_keys_safely() {
        assert_eq!(mask_api_key(""), "");
        assert_eq!(mask_api_key("short"), "••••••");
        assert_eq!(mask_api_key("sk-1234567890abcd"), "sk-1••••••••abcd");
    }

    #[test]
    fn watch_cancel_preserves_early_signal_and_cancels_all_streams() {
        let rt = tokio::runtime::Builder::new_current_thread()
            .enable_time()
            .build()
            .expect("tokio runtime");

        rt.block_on(async {
            let map: Mutex<HashMap<String, StreamCancelSender>> = Mutex::new(HashMap::new());
            let (tx1, mut rx1) = tokio::sync::watch::channel(false);
            let tx1 = Arc::new(tx1);
            map.lock().unwrap().insert("req-1".to_string(), tx1.clone());

            // Cancel BEFORE the consumer enters `wait_stream_cancelled` (used to lose signal with Notify::notify_waiters).
            assert!(cancel_stream_in_map(&map, "req-1"));
            assert!(!cancel_stream_in_map(&map, "req-1"));
            tokio::time::timeout(Duration::from_millis(100), wait_stream_cancelled(&mut rx1))
                .await
                .expect("early cancel signal must not be lost");

            let (tx2, mut rx2) = tokio::sync::watch::channel(false);
            let (tx3, mut rx3) = tokio::sync::watch::channel(false);
            let tx2 = Arc::new(tx2);
            let tx3 = Arc::new(tx3);
            {
                let mut guard = map.lock().unwrap();
                guard.insert("req-2".to_string(), tx2.clone());
                guard.insert("req-3".to_string(), tx3.clone());
            }
            cancel_all_streams_in_map(&map);
            assert!(map.lock().unwrap().is_empty());
            tokio::time::timeout(Duration::from_millis(100), wait_stream_cancelled(&mut rx2))
                .await
                .expect("req-2 should cancel");
            tokio::time::timeout(Duration::from_millis(100), wait_stream_cancelled(&mut rx3))
                .await
                .expect("req-3 should cancel");
        });
    }

    #[test]
    fn ai_origin_guard_matches_equivalent_origins_and_blocks_cross_origin() {
        assert!(ai_origin_matches_saved(
            "",
            "https://api.openai.com:443/v1"
        ));
        assert!(ai_origin_matches_saved(
            "https://api.deepseek.com/v1",
            "https://API.DEEPSEEK.COM/v2"
        ));
        assert!(!ai_origin_matches_saved(
            "https://api.openai.com/v1",
            "https://evil.example/v1"
        ));
        assert!(!ai_origin_matches_saved(
            "https://api.openai.com/v1",
            "http://api.openai.com/v1"
        ));
        assert!(!ai_origin_matches_saved(
            "https://api.openai.com/v1",
            "https://api.openai.com:8443/v1"
        ));
    }

    #[test]
    fn selection_app_filter_supports_blacklist_and_whitelist_modes() {
        let mut cfg = AiConfig {
            selection_app_mode: "blacklist".to_string(),
            selection_ignored_apps: vec!["1Password".to_string(), "com.figma.Desktop".to_string()],
            ..AiConfig::default()
        };
        assert!(!should_trigger_selection_for_app("1Password", "com.1password.1password", &cfg));
        assert!(!should_trigger_selection_for_app("Figma", "com.figma.Desktop", &cfg));
        assert!(should_trigger_selection_for_app("Google Chrome", "com.google.Chrome", &cfg));

        cfg.selection_app_mode = "whitelist".to_string();
        cfg.selection_allowed_apps = vec![];
        assert!(!should_trigger_selection_for_app("Google Chrome", "com.google.Chrome", &cfg));

        cfg.selection_allowed_apps = vec!["com.google.Chrome".to_string(), "Safari".to_string()];
        assert!(should_trigger_selection_for_app("Google Chrome", "com.google.Chrome", &cfg));
        assert!(should_trigger_selection_for_app("Safari", "com.apple.Safari", &cfg));
        assert!(!should_trigger_selection_for_app("iTerm2", "com.googlecode.iterm2", &cfg));
    }

    #[test]
    fn sse_line_buffer_drops_overlong_lines_and_recovers() {
        let mut buf = SseLineBuffer::default();
        let huge = vec![b'a'; MAX_SSE_LINE_BYTES + 16];
        assert!(buf.push(&huge).is_empty());
        assert_eq!(
            buf.push(b"still-too-long\ndata: [DONE]\n"),
            vec!["data: [DONE]".to_string()]
        );
        assert!(buf.push(&huge).is_empty());
        assert!(buf.flush().is_none());
    }

    #[test]
    fn popup_blur_policy_hides_focused_bar_and_respects_panel_pin_and_debounce() {
        // Within blur debounce or suppression window: never auto-hide.
        assert!(!should_hide_popup_on_blur(false, false, 1_100, 1_000, 1_360));
        assert!(!should_hide_popup_on_blur(true, false, 1_300, 1_000, 1_360));

        // After debounce: bar hides on blur even if panel was previously pinned.
        assert!(should_hide_popup_on_blur(false, false, 1_500, 1_000, 1_360));
        assert!(should_hide_popup_on_blur(false, true, 1_500, 1_000, 1_360));

        // After debounce: unpinned panel hides, pinned panel stays open.
        assert!(should_hide_popup_on_blur(true, false, 1_500, 1_000, 1_360));
        assert!(!should_hide_popup_on_blur(true, true, 1_500, 1_000, 1_360));
    }

    #[test]
    fn identifies_browser_and_lazy_ax_bundle_ids() {
        assert!(is_browser_bundle_id("com.google.Chrome"));
        assert!(is_lazy_ax_browser_bundle_id("com.google.Chrome"));
        assert!(is_browser_bundle_id("company.thebrowser.Browser"));
        assert!(is_browser_bundle_id("org.mozilla.firefox"));
        assert!(is_lazy_ax_browser_bundle_id("org.mozilla.firefox"));
        assert!(is_browser_bundle_id("com.apple.Safari"));
        assert!(!is_lazy_ax_browser_bundle_id("com.apple.Safari"));
        assert!(!is_browser_bundle_id("com.microsoft.VSCode"));
        assert!(!is_browser_bundle_id("com.apple.Preview"));
    }

    #[test]
    fn auto_selection_restricts_browsers_to_web_page_and_blocks_forms() {
        let page_prose = AxElementFacts {
            valid: true,
            in_web_area: true,
            ..Default::default()
        };
        let address_bar = AxElementFacts {
            valid: true,
            in_chrome: true,
            in_form: true,
            is_editable: true,
            ..Default::default()
        };
        let web_input = AxElementFacts {
            valid: true,
            in_web_area: true,
            in_form: true,
            is_editable: true,
            ..Default::default()
        };
        let browser_tab = AxElementFacts {
            valid: true,
            in_chrome: true,
            is_non_text_chrome: true,
            ..Default::default()
        };
        let scrollbar = AxElementFacts {
            valid: true,
            in_chrome: true,
            is_non_text_chrome: true,
            ..Default::default()
        };

        // Normal webpage text selection -> allowed.
        let ok_page = AxInspection {
            trusted: true,
            text: "Hello world".to_string(),
            focused: page_prose,
            down_hit: page_prose,
            up_hit: page_prose,
            web_area_contains_down: Some(true),
        };
        assert_eq!(
            evaluate_ax_selection(&ok_page, true, true),
            AxSelectionDecision::Allow { skip_cmd_c: false }
        );

        // Drag starting inside webpage and overshooting slightly onto scrollbar -> still allowed.
        let overshoot_page = AxInspection {
            trusted: true,
            text: "Hello world".to_string(),
            focused: page_prose,
            down_hit: page_prose,
            up_hit: scrollbar,
            web_area_contains_down: Some(true),
        };
        assert_eq!(
            evaluate_ax_selection(&overshoot_page, true, true),
            AxSelectionDecision::Allow { skip_cmd_c: false }
        );

        // Browser address bar -> blocked even if AX returns selected URL text.
        let in_address_bar = AxInspection {
            trusted: true,
            text: "https://example.com".to_string(),
            focused: address_bar,
            down_hit: address_bar,
            up_hit: address_bar,
            web_area_contains_down: Some(false),
        };
        assert_eq!(
            evaluate_ax_selection(&in_address_bar, true, true),
            AxSelectionDecision::Block
        );

        // Dragging a tab / toolbar while webpage still holds focus -> blocked.
        let tab_drag_stale_focus = AxInspection {
            trusted: true,
            text: "Stale selection".to_string(),
            focused: page_prose,
            down_hit: browser_tab,
            up_hit: browser_tab,
            web_area_contains_down: Some(false),
        };
        assert_eq!(
            evaluate_ax_selection(&tab_drag_stale_focus, true, true),
            AxSelectionDecision::Block
        );

        // Browser chrome outside AXWebArea (even without chrome role) -> blocked.
        let unknown_browser_chrome = AxInspection {
            trusted: true,
            text: "Sidebar item".to_string(),
            focused: AxElementFacts {
                valid: true,
                ..Default::default()
            },
            down_hit: AxElementFacts {
                valid: true,
                ..Default::default()
            },
            up_hit: AxElementFacts {
                valid: true,
                ..Default::default()
            },
            web_area_contains_down: Some(false),
        };
        assert_eq!(
            evaluate_ax_selection(&unknown_browser_chrome, true, true),
            AxSelectionDecision::Block
        );

        // Webpage form input / textarea / contenteditable -> blocked for auto mini bar,
        // but still allowed for manual shortcut panel invocation.
        let in_web_form = AxInspection {
            trusted: true,
            text: "draft input".to_string(),
            focused: web_input,
            down_hit: web_input,
            up_hit: web_input,
            web_area_contains_down: Some(true),
        };
        assert_eq!(
            evaluate_ax_selection(&in_web_form, true, true),
            AxSelectionDecision::Block
        );
        assert_eq!(
            evaluate_ax_selection(&in_web_form, true, false),
            AxSelectionDecision::Allow { skip_cmd_c: false }
        );

        // Non-browser read-only text (e.g. Preview / Terminal) -> allowed;
        // non-browser editable form input -> blocked for auto mini bar.
        let native_readonly = AxInspection {
            trusted: true,
            text: "PDF paragraph".to_string(),
            focused: AxElementFacts {
                valid: true,
                ..Default::default()
            },
            down_hit: AxElementFacts {
                valid: true,
                ..Default::default()
            },
            up_hit: AxElementFacts {
                valid: true,
                ..Default::default()
            },
            web_area_contains_down: None,
        };
        assert_eq!(
            evaluate_ax_selection(&native_readonly, false, true),
            AxSelectionDecision::Allow { skip_cmd_c: false }
        );

        let native_form = AxInspection {
            trusted: true,
            text: "search query".to_string(),
            focused: AxElementFacts {
                valid: true,
                in_form: true,
                is_editable: true,
                ..Default::default()
            },
            down_hit: AxElementFacts {
                valid: true,
                in_form: true,
                is_editable: true,
                ..Default::default()
            },
            up_hit: AxElementFacts {
                valid: true,
                in_form: true,
                is_editable: true,
                ..Default::default()
            },
            web_area_contains_down: None,
        };
        assert_eq!(
            evaluate_ax_selection(&native_form, false, true),
            AxSelectionDecision::Block
        );

        // Password fields stay blocked for BOTH auto mini bar and manual shortcut.
        let password_field = AxInspection {
            trusted: true,
            text: "".to_string(),
            focused: AxElementFacts {
                valid: true,
                is_secure: true,
                in_form: true,
                is_editable: true,
                ..Default::default()
            },
            down_hit: AxElementFacts::default(),
            up_hit: AxElementFacts::default(),
            web_area_contains_down: None,
        };
        assert_eq!(
            evaluate_ax_selection(&password_field, true, true),
            AxSelectionDecision::Block
        );
        assert_eq!(
            evaluate_ax_selection(&password_field, true, false),
            AxSelectionDecision::Block
        );
    }

    #[test]
    fn pending_popup_reveal_claims_once_and_rejects_stale_or_cancelled_seq() {
        let pending = AtomicU64::new(4);
        let open = AtomicU64::new(4);

        assert!(!claim_pending_popup_reveal(&pending, &open, 0));
        assert!(!claim_pending_popup_reveal(&pending, &open, 3));
        assert!(claim_pending_popup_reveal(&pending, &open, 4));
        // Second claim for the same seq (e.g. fallback timer after JS reveal) is a no-op.
        assert!(!claim_pending_popup_reveal(&pending, &open, 4));

        // Superseded open_seq rejects stale pending reveal.
        pending.store(5, Ordering::SeqCst);
        open.store(6, Ordering::SeqCst);
        assert!(!claim_pending_popup_reveal(&pending, &open, 5));
    }
}
