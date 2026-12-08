use crate::commands::ai::{
    extract_api_error_message, frontmost_app_bundle_id, parse_sse_line, resolve_ai_runtime_config,
    ParsedSseLine, SseLineBuffer,
};
use crate::db::AppState;
use axum::body::{Body, Bytes};
use axum::extract::{DefaultBodyLimit, Query, State as AxumState};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, options, post};
use axum::{Json, Router};
use futures_core::Stream;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::collections::{HashMap, HashSet};
use std::path::{Path, PathBuf};
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU16, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::task::{Context, Poll};
use std::time::Duration;
use tauri::{AppHandle, Manager, State};
use tokio::sync::{broadcast, mpsc, oneshot};

pub const DEFAULT_BRIDGE_PORT: u16 = 39427;
const MAX_BATCH_ITEMS: usize = 96;
const MAX_BATCH_BODY_BYTES: usize = 512 * 1024;
const SSE_KEEPALIVE_SECS: u64 = 20;

const EXT_MANIFEST: &str = include_str!("../../extensions/doraemon-translate/manifest.json");
const EXT_BACKGROUND: &str = include_str!("../../extensions/doraemon-translate/background.js");
const EXT_CONTENT_JS: &str = include_str!("../../extensions/doraemon-translate/content.js");
const EXT_CONTENT_CSS: &str = include_str!("../../extensions/doraemon-translate/content.css");
const EXT_POPUP_HTML: &str = include_str!("../../extensions/doraemon-translate/popup.html");
const EXT_POPUP_JS: &str = include_str!("../../extensions/doraemon-translate/popup.js");
const EXT_ICON_16: &[u8] = include_bytes!("../../extensions/doraemon-translate/icons/icon-16.png");
const EXT_ICON_48: &[u8] = include_bytes!("../../extensions/doraemon-translate/icons/icon-48.png");
const EXT_ICON_128: &[u8] = include_bytes!("../../extensions/doraemon-translate/icons/icon-128.png");

struct MpscByteStream(mpsc::Receiver<Result<Bytes, std::io::Error>>);

impl Stream for MpscByteStream {
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(mut self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        self.0.poll_recv(cx)
    }
}

pub struct TranslateBridgeRuntime {
    pub running: AtomicBool,
    pub port: AtomicU16,
    pub token: Mutex<String>,
    pub connected_clients: AtomicUsize,
    pub last_client_seen_ms: AtomicI64,
    pub last_client_browser: Mutex<String>,
    cmd_tx: broadcast::Sender<String>,
    shutdown_tx: Mutex<Option<oneshot::Sender<()>>>,
}

impl TranslateBridgeRuntime {
    pub fn new() -> Self {
        let (cmd_tx, _) = broadcast::channel(32);
        Self {
            running: AtomicBool::new(false),
            port: AtomicU16::new(DEFAULT_BRIDGE_PORT),
            token: Mutex::new(String::new()),
            connected_clients: AtomicUsize::new(0),
            last_client_seen_ms: AtomicI64::new(0),
            last_client_browser: Mutex::new(String::new()),
            cmd_tx,
            shutdown_tx: Mutex::new(None),
        }
    }

    pub fn current_token(&self) -> String {
        self.token.lock().map(|g| g.clone()).unwrap_or_default()
    }

    pub fn has_connected_extension(&self) -> bool {
        self.connected_clients.load(Ordering::SeqCst) > 0
    }

    pub fn broadcast_command(&self, action: &str) -> bool {
        if !self.has_connected_extension() {
            return false;
        }
        let payload = serde_json::json!({ "action": action }).to_string();
        self.cmd_tx.send(payload).is_ok()
    }

    pub fn shutdown(&self) {
        self.running.store(false, Ordering::SeqCst);
        if let Ok(mut guard) = self.shutdown_tx.lock() {
            if let Some(tx) = guard.take() {
                let _ = tx.send(());
            }
        }
    }
}

impl Default for TranslateBridgeRuntime {
    fn default() -> Self {
        Self::new()
    }
}

#[derive(Clone)]
struct BridgeCtx {
    app: AppHandle,
}

struct ClientGuard {
    runtime: Arc<TranslateBridgeRuntime>,
}

impl Drop for ClientGuard {
    fn drop(&mut self) {
        let _ = self.runtime.connected_clients.fetch_update(
            Ordering::SeqCst,
            Ordering::SeqCst,
            |v| Some(v.saturating_sub(1)),
        );
    }
}

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranslateBridgeStatus {
    pub running: bool,
    pub port: u16,
    pub token: String,
    pub connected_clients: usize,
    pub last_browser: String,
    pub extension_dir: String,
    pub extension_exported: bool,
    pub default_download_dir: String,
    pub cache_entries: u64,
    pub ai_configured: bool,
    pub model: String,
}

#[derive(Debug, Deserialize)]
struct EventsQuery {
    token: Option<String>,
    browser: Option<String>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct TranslateBatchRequest {
    #[serde(default)]
    target_lang: String,
    #[serde(default)]
    page_title: String,
    #[serde(default)]
    items: Vec<TranslateBatchItem>,
}

#[derive(Debug, Deserialize, Clone)]
struct TranslateBatchItem {
    id: i64,
    text: String,
}

pub fn is_chromium_bundle_id(bundle_id: &str) -> bool {
    let lower = bundle_id.trim().to_ascii_lowercase();
    matches!(
        lower.as_str(),
        "com.google.chrome"
            | "com.google.chrome.canary"
            | "com.google.chrome.beta"
            | "com.google.chrome.dev"
            | "com.microsoft.edgemac"
            | "com.microsoft.edgemac.beta"
            | "com.microsoft.edgemac.dev"
            | "com.brave.browser"
            | "com.brave.browser.beta"
            | "company.thebrowser.browser"
            | "company.thebrowser.dia"
            | "com.vivaldi.vivaldi"
            | "org.chromium.chromium"
            | "com.operasoftware.opera"
    )
}

pub fn try_dispatch_to_chromium_extension(state: &AppState) -> bool {
    if !state.translate_bridge.has_connected_extension() {
        return false;
    }
    let Some(bundle) = frontmost_app_bundle_id() else {
        return false;
    };
    if !is_chromium_bundle_id(&bundle) {
        return false;
    }
    state.translate_bridge.broadcast_command("toggle-translate")
}

pub fn extension_export_dir(data_dir: &Path) -> PathBuf {
    data_dir.join("chrome-extension")
}

pub fn resolve_extension_target_dir(chosen: &Path) -> Result<PathBuf, String> {
    if !chosen.is_absolute() {
        return Err("请选择有效的绝对目录路径".to_string());
    }
    if chosen
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("目录路径不允许包含上级跳转 (..)".to_string());
    }
    let already_ext_dir = chosen.join("manifest.json").exists()
        || chosen
            .file_name()
            .and_then(|n| n.to_str())
            .map(|n| {
                let low = n.to_ascii_lowercase();
                low == "doraemon-translate" || low == "chrome-extension"
            })
            .unwrap_or(false);
    if already_ext_dir {
        Ok(chosen.to_path_buf())
    } else {
        Ok(chosen.join("doraemon-translate"))
    }
}

fn resolve_active_extension_dir(db: &crate::db::Database, download_dir: Option<&Path>) -> PathBuf {
    if let Some(saved) = db.get_translate_extension_dir() {
        return PathBuf::from(saved);
    }
    let legacy = extension_export_dir(&db.data_dir);
    if legacy.join("manifest.json").exists() {
        return legacy;
    }
    if let Some(dl) = download_dir {
        return dl.join("doraemon-translate");
    }
    legacy
}

fn reveal_directory(dir: &Path) {
    #[cfg(target_os = "macos")]
    {
        let _ = std::process::Command::new("open").arg(dir).spawn();
    }
    #[cfg(target_os = "windows")]
    {
        let _ = std::process::Command::new("explorer").arg(dir).spawn();
    }
    #[cfg(all(unix, not(target_os = "macos")))]
    {
        let _ = std::process::Command::new("xdg-open").arg(dir).spawn();
    }
}

pub fn export_chrome_extension_to_dir(
    dir: &Path,
    port: u16,
    token: &str,
) -> Result<PathBuf, String> {
    let icons_dir = dir.join("icons");
    std::fs::create_dir_all(&icons_dir)
        .map_err(|e| format!("创建扩展目录失败: {e}"))?;

    let text_files: &[(&str, &str)] = &[
        ("manifest.json", EXT_MANIFEST),
        ("background.js", EXT_BACKGROUND),
        ("content.js", EXT_CONTENT_JS),
        ("content.css", EXT_CONTENT_CSS),
        ("popup.html", EXT_POPUP_HTML),
        ("popup.js", EXT_POPUP_JS),
    ];
    for (name, content) in text_files {
        std::fs::write(dir.join(name), content)
            .map_err(|e| format!("写入扩展文件 {name} 失败: {e}"))?;
    }

    let icon_files: &[(&str, &[u8])] = &[
        ("icon-16.png", EXT_ICON_16),
        ("icon-48.png", EXT_ICON_48),
        ("icon-128.png", EXT_ICON_128),
    ];
    for (name, bytes) in icon_files {
        std::fs::write(icons_dir.join(name), bytes)
            .map_err(|e| format!("写入扩展图标 {name} 失败: {e}"))?;
    }

    let cfg_path = dir.join("bridge-config.json");
    let cfg_json = serde_json::to_string_pretty(&serde_json::json!({
        "port": port,
        "token": token,
    }))
    .map_err(|e| e.to_string())?;
    std::fs::write(&cfg_path, cfg_json)
        .map_err(|e| format!("写入桥接配置文件失败: {e}"))?;

    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let _ = std::fs::set_permissions(&cfg_path, std::fs::Permissions::from_mode(0o600));
    }

    Ok(dir.to_path_buf())
}

pub fn export_chrome_extension_files(
    data_dir: &Path,
    port: u16,
    token: &str,
) -> Result<PathBuf, String> {
    export_chrome_extension_to_dir(&extension_export_dir(data_dir), port, token)
}

fn validate_extension_origin(headers: &HeaderMap) -> Result<Option<String>, StatusCode> {
    let Some(raw) = headers.get(header::ORIGIN) else {
        return Ok(None);
    };
    let Ok(origin) = raw.to_str() else {
        return Err(StatusCode::FORBIDDEN);
    };
    let trimmed = origin.trim();
    if trimmed.starts_with("chrome-extension://") || trimmed.starts_with("moz-extension://") {
        Ok(Some(trimmed.to_string()))
    } else {
        Err(StatusCode::FORBIDDEN)
    }
}

fn verify_token_constant_time(provided: &str, expected: &str) -> bool {
    let a = provided.as_bytes();
    let b = expected.as_bytes();
    if b.is_empty() || a.len() != b.len() {
        return false;
    }
    let mut diff: u8 = 0;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

fn extract_request_token(headers: &HeaderMap, query_token: Option<&str>) -> String {
    if let Some(v) = headers.get("x-doraemon-token").and_then(|h| h.to_str().ok()) {
        let trimmed = v.trim();
        if !trimmed.is_empty() {
            return trimmed.to_string();
        }
    }
    query_token.unwrap_or("").trim().to_string()
}

fn attach_cors(mut resp: Response, origin: Option<String>) -> Response {
    if let Some(orig) = origin {
        if let Ok(val) = HeaderValue::from_str(&orig) {
            let h = resp.headers_mut();
            h.insert(header::ACCESS_CONTROL_ALLOW_ORIGIN, val);
            h.insert(
                header::ACCESS_CONTROL_ALLOW_HEADERS,
                HeaderValue::from_static("content-type, x-doraemon-token"),
            );
            h.insert(
                header::ACCESS_CONTROL_ALLOW_METHODS,
                HeaderValue::from_static("GET, POST, OPTIONS"),
            );
            h.insert(header::VARY, HeaderValue::from_static("Origin"));
        }
    }
    resp
}

async fn handle_options(headers: HeaderMap) -> Response {
    match validate_extension_origin(&headers) {
        Ok(origin) => attach_cors(StatusCode::NO_CONTENT.into_response(), origin),
        Err(code) => code.into_response(),
    }
}

async fn handle_health(AxumState(ctx): AxumState<BridgeCtx>, headers: HeaderMap) -> Response {
    let origin = match validate_extension_origin(&headers) {
        Ok(o) => o,
        Err(code) => return code.into_response(),
    };
    let state = ctx.app.state::<AppState>();
    let expected = state.translate_bridge.current_token();
    let provided = extract_request_token(&headers, None);
    if !verify_token_constant_time(&provided, &expected) {
        return attach_cors((StatusCode::UNAUTHORIZED, "Invalid token").into_response(), origin);
    }

    let app_for_blocking = ctx.app.clone();
    let (port, connected_clients, model, ai_ok, cache_entries) =
        match tokio::task::spawn_blocking(move || {
            let state = app_for_blocking.state::<AppState>();
            let settings = state.db.load_settings();
            let ai_ok = resolve_ai_runtime_config(&state).is_ok();
            let cache_entries = state.db.count_translation_cache();
            (
                state.translate_bridge.port.load(Ordering::SeqCst),
                state.translate_bridge.connected_clients.load(Ordering::SeqCst),
                settings.ai.model,
                ai_ok,
                cache_entries,
            )
        })
        .await
        {
            Ok(v) => v,
            Err(_) => {
                return attach_cors(
                    (StatusCode::INTERNAL_SERVER_ERROR, "Internal error").into_response(),
                    origin,
                );
            }
        };
    let payload = serde_json::json!({
        "ok": true,
        "app": "doraemon",
        "version": env!("CARGO_PKG_VERSION"),
        "port": port,
        "aiConfigured": ai_ok,
        "model": model,
        "cacheEntries": cache_entries,
        "connectedClients": connected_clients,
    });
    attach_cors(Json(payload).into_response(), origin)
}

async fn handle_events(
    AxumState(ctx): AxumState<BridgeCtx>,
    headers: HeaderMap,
    Query(query): Query<EventsQuery>,
) -> Response {
    let origin = match validate_extension_origin(&headers) {
        Ok(o) => o,
        Err(code) => return code.into_response(),
    };
    let state = ctx.app.state::<AppState>();
    let expected = state.translate_bridge.current_token();
    let provided = extract_request_token(&headers, query.token.as_deref());
    if !verify_token_constant_time(&provided, &expected) {
        return attach_cors((StatusCode::UNAUTHORIZED, "Invalid token").into_response(), origin);
    }

    let runtime = state.translate_bridge.clone();
    runtime.connected_clients.fetch_add(1, Ordering::SeqCst);
    runtime
        .last_client_seen_ms
        .store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
    if let Some(browser) = query.browser.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        if let Ok(mut g) = runtime.last_client_browser.lock() {
            *g = browser.chars().take(32).collect();
        }
    }

    let mut cmd_rx = runtime.cmd_tx.subscribe();
    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(32);

    tokio::spawn(async move {
        let _guard = ClientGuard { runtime: runtime.clone() };
        if tx
            .send(Ok(Bytes::from_static(
                b"event: connected\ndata: {\"ok\":true}\n\n",
            )))
            .await
            .is_err()
        {
            return;
        }
        let mut ticker = tokio::time::interval(Duration::from_secs(SSE_KEEPALIVE_SECS));
        ticker.tick().await;
        loop {
            tokio::select! {
                _ = ticker.tick() => {
                    runtime.last_client_seen_ms.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
                    if tx.send(Ok(Bytes::from_static(b": keepalive\n\n"))).await.is_err() {
                        break;
                    }
                }
                msg = cmd_rx.recv() => {
                    match msg {
                        Ok(data) => {
                            let frame = format!("event: command\ndata: {data}\n\n");
                            if tx.send(Ok(Bytes::from(frame))).await.is_err() {
                                break;
                            }
                        }
                        Err(broadcast::error::RecvError::Lagged(_)) => continue,
                        Err(broadcast::error::RecvError::Closed) => break,
                    }
                }
            }
        }
    });

    let mut resp = Response::new(Body::from_stream(MpscByteStream(rx)));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-store"),
    );
    attach_cors(resp, origin)
}

fn is_han(c: char) -> bool {
    matches!(c, '\u{3400}'..='\u{4dbf}' | '\u{4e00}'..='\u{9fff}' | '\u{f900}'..='\u{faff}')
}

fn is_kana(c: char) -> bool {
    matches!(c, '\u{3040}'..='\u{30ff}' | '\u{31f0}'..='\u{31ff}')
}

fn is_hangul(c: char) -> bool {
    matches!(c, '\u{ac00}'..='\u{d7af}' | '\u{1100}'..='\u{11ff}')
}

pub fn resolve_effective_target_lang(texts: &[String], requested: &str) -> String {
    let trimmed = requested.trim();
    if !trimmed.is_empty() && trimmed != "auto" {
        return match trimmed {
            "zh-CN" | "en" | "ja" | "ko" | "zh-TW" => trimmed.to_string(),
            _ => "zh-CN".to_string(),
        };
    }
    let mut han = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut letters = 0usize;
    for s in texts {
        for c in s.chars() {
            if is_han(c) {
                han += 1;
            } else if is_kana(c) {
                kana += 1;
            } else if is_hangul(c) {
                hangul += 1;
            }
            if c.is_alphabetic() {
                letters += 1;
            }
        }
    }
    if letters == 0 {
        return "zh-CN".to_string();
    }
    if han >= 4
        && (kana as f64) < (han as f64) * 0.2
        && (hangul as f64) < (han as f64) * 0.2
        && (han as f64) / (letters as f64) >= 0.35
    {
        "en".to_string()
    } else {
        "zh-CN".to_string()
    }
}

fn lang_prompt_name(code: &str) -> &'static str {
    match code {
        "en" => "natural, idiomatic English",
        "ja" => "natural Japanese (日本語)",
        "ko" => "natural Korean (한국어)",
        "zh-TW" => "Traditional Chinese (繁體中文)",
        _ => "Simplified Chinese (简体中文)",
    }
}

struct JsonlBatchParser {
    allowed: HashSet<i64>,
    emitted: HashSet<i64>,
    buf: String,
    full: String,
}

impl JsonlBatchParser {
    fn new(ids: impl IntoIterator<Item = i64>) -> Self {
        Self {
            allowed: ids.into_iter().collect(),
            emitted: HashSet::new(),
            buf: String::new(),
            full: String::new(),
        }
    }

    fn extract_obj(&mut self, obj: &Value) -> Option<(i64, String)> {
        let map = obj.as_object()?;
        let id = map
            .get("id")
            .and_then(|v| v.as_i64().or_else(|| v.as_str().and_then(|s| s.parse::<i64>().ok())))?;
        if !self.allowed.contains(&id) || self.emitted.contains(&id) {
            return None;
        }
        let text = map
            .get("t")
            .or_else(|| map.get("text"))
            .or_else(|| map.get("translation"))
            .and_then(|v| v.as_str())?
            .trim();
        if text.is_empty() {
            return None;
        }
        self.emitted.insert(id);
        Some((id, text.to_string()))
    }

    fn try_parse_line(&mut self, line: &str) -> Vec<(i64, String)> {
        let mut cleaned = line.trim();
        if cleaned.is_empty() || cleaned.starts_with("```") || cleaned == "[" || cleaned == "]" {
            return Vec::new();
        }
        if let Some(s) = cleaned.strip_suffix(',') {
            cleaned = s.trim();
        }
        if !cleaned.starts_with('{') {
            if let (Some(start), Some(end)) = (cleaned.find('{'), cleaned.rfind('}')) {
                if end > start {
                    cleaned = &cleaned[start..=end];
                } else {
                    return Vec::new();
                }
            } else {
                return Vec::new();
            }
        }
        let Ok(val) = serde_json::from_str::<Value>(cleaned) else {
            return Vec::new();
        };
        if let Some(pair) = self.extract_obj(&val) {
            return vec![pair];
        }
        if let Some(arr) = val.get("translations").and_then(|v| v.as_array()) {
            let mut out = Vec::new();
            for item in arr {
                if let Some(pair) = self.extract_obj(item) {
                    out.push(pair);
                }
            }
            return out;
        }
        Vec::new()
    }

    fn push(&mut self, chunk: &str) -> Vec<(i64, String)> {
        if chunk.is_empty() {
            return Vec::new();
        }
        self.full.push_str(chunk);
        self.buf.push_str(chunk);
        let mut out = Vec::new();
        while let Some(nl) = self.buf.find('\n') {
            let line = self.buf[..nl].to_string();
            self.buf.drain(..=nl);
            out.extend(self.try_parse_line(&line));
        }
        out
    }

    fn flush(&mut self) -> Vec<(i64, String)> {
        let mut out = Vec::new();
        if !self.buf.trim().is_empty() {
            let rem = std::mem::take(&mut self.buf);
            out.extend(self.try_parse_line(&rem));
        }
        if self.emitted.len() < self.allowed.len() && !self.full.trim().is_empty() {
            let stripped: String = self
                .full
                .lines()
                .filter(|l| !l.trim_start().starts_with("```"))
                .collect::<Vec<_>>()
                .join("\n");
            let trimmed = stripped.trim();
            // Recover multi-line pretty-printed JSON objects, concatenated objects, or JSON arrays
            let start_idx = trimmed
                .find(|c| c == '{' || c == '[')
                .unwrap_or(trimmed.len());
            if start_idx < trimmed.len() {
                let slice = &trimmed[start_idx..];
                let stream = serde_json::Deserializer::from_str(slice).into_iter::<Value>();
                for parsed in stream {
                    let Ok(val) = parsed else {
                        break;
                    };
                    if let Some(pair) = self.extract_obj(&val) {
                        out.push(pair);
                    } else if let Some(arr) = val
                        .as_array()
                        .or_else(|| val.get("translations").and_then(|v| v.as_array()))
                    {
                        for item in arr {
                            if let Some(pair) = self.extract_obj(item) {
                                out.push(pair);
                            }
                        }
                    }
                }
            }
        }
        out
    }
}

fn sse_data_frame(val: &Value) -> Bytes {
    Bytes::from(format!("data: {}\n\n", val))
}

async fn handle_translate_batch(
    AxumState(ctx): AxumState<BridgeCtx>,
    headers: HeaderMap,
    Json(req): Json<TranslateBatchRequest>,
) -> Response {
    let origin = match validate_extension_origin(&headers) {
        Ok(o) => o,
        Err(code) => return code.into_response(),
    };
    let state = ctx.app.state::<AppState>();
    let expected = state.translate_bridge.current_token();
    let provided = extract_request_token(&headers, None);
    if !verify_token_constant_time(&provided, &expected) {
        return attach_cors((StatusCode::UNAUTHORIZED, "Invalid token").into_response(), origin);
    }

    let items: Vec<TranslateBatchItem> = req
        .items
        .into_iter()
        .take(MAX_BATCH_ITEMS)
        .filter_map(|it| {
            let cleaned = it.text.trim();
            if cleaned.is_empty() || cleaned.chars().count() > 6000 {
                None
            } else {
                Some(TranslateBatchItem {
                    id: it.id,
                    text: cleaned.to_string(),
                })
            }
        })
        .collect();

    let texts: Vec<String> = items.iter().map(|i| i.text.clone()).collect();
    let effective_target = resolve_effective_target_lang(&texts, &req.target_lang);
    let page_title = req.page_title.trim().chars().take(160).collect::<String>();

    let (tx, rx) = mpsc::channel::<Result<Bytes, std::io::Error>>(64);
    let app_clone = ctx.app.clone();

    tokio::spawn(async move {
        let app_for_cfg = app_clone.clone();
        let target_for_lookup = effective_target.clone();
        let texts_for_lookup = texts;
        let pre_res = tokio::task::spawn_blocking(move || {
            let state = app_for_cfg.state::<AppState>();
            let (base_url, model, api_key) = resolve_ai_runtime_config(&state)?;
            let model_key = format!("ai|{base_url}|{model}");
            let cached_map = state.db.lookup_translation_cache(
                &target_for_lookup,
                &model_key,
                &texts_for_lookup,
            );
            Ok::<_, String>((base_url, model, api_key, model_key, cached_map))
        })
        .await;

        let (base_url, model, api_key, model_key, cached_map) = match pre_res {
            Ok(Ok(v)) => v,
            Ok(Err(err)) => {
                let _ = tx
                    .send(Ok(sse_data_frame(&serde_json::json!({ "error": err }))))
                    .await;
                return;
            }
            Err(e) => {
                let _ = tx
                    .send(Ok(sse_data_frame(
                        &serde_json::json!({ "error": format!("初始化翻译任务失败: {e}") }),
                    )))
                    .await;
                return;
            }
        };
        let mut cached_count: usize = 0;
        let mut misses: Vec<TranslateBatchItem> = Vec::new();
        for item in &items {
            if let Some(hit) = cached_map.get(item.text.as_str()) {
                cached_count += 1;
                if tx
                    .send(Ok(sse_data_frame(&serde_json::json!({
                        "id": item.id,
                        "t": hit,
                        "cached": true
                    }))))
                    .await
                    .is_err()
                {
                    return;
                }
            } else {
                misses.push(item.clone());
            }
        }

        if misses.is_empty() {
            let _ = tx
                .send(Ok(sse_data_frame(&serde_json::json!({
                    "done": true,
                    "effectiveTarget": effective_target,
                    "cachedCount": cached_count,
                    "translatedCount": 0
                }))))
                .await;
            return;
        }

        // Deduplicate identical source texts within misses so we only translate each unique string once
        let mut unique_misses: Vec<TranslateBatchItem> = Vec::new();
        let mut text_to_rep_id: HashMap<String, i64> = HashMap::new();
        let mut ids_by_rep_id: HashMap<i64, Vec<i64>> = HashMap::new();
        for m in &misses {
            if let Some(&rep_id) = text_to_rep_id.get(&m.text) {
                ids_by_rep_id.entry(rep_id).or_default().push(m.id);
            } else {
                text_to_rep_id.insert(m.text.clone(), m.id);
                ids_by_rep_id.insert(m.id, vec![m.id]);
                unique_misses.push(m.clone());
            }
        }

        // Phase 2: Stream only unique cache misses from the user's configured AI model.
        let mut system_lines = vec![
            format!(
                "You translate web page text (paragraphs, headings, navigation items, buttons, category tags, and tooltips) into {}.",
                lang_prompt_name(&effective_target)
            ),
            "Output STRICT JSON Lines (JSONL): exactly ONE JSON object per line with keys \"id\" (integer) and \"t\" (string).".to_string(),
            "Example: {\"id\":1,\"t\":\"示例译文\"}".to_string(),
            "Rules:".to_string(),
            "- Preserve every id from input. Do not merge, split, or skip ids.".to_string(),
            "- Keep code identifiers, keyboard shortcuts, URLs, numbers, and product/brand names intact.".to_string(),
            "- Translate short UI labels, buttons, tags, and units concisely and idiomatically.".to_string(),
            "- Keep translations natural, fluent, and faithful to the original tone.".to_string(),
            "- Output ONLY JSONL lines: NO markdown fences, NO explanations, NO extra text.".to_string(),
        ];
        if !page_title.is_empty() {
            system_lines.push(format!("Page title context: {page_title}"));
        }
        let user_content = unique_misses
            .iter()
            .map(|m| serde_json::json!({ "id": m.id, "s": m.text }).to_string())
            .collect::<Vec<_>>()
            .join("\n");

        let client = crate::http::shared_http_client();

        let endpoint = format!("{base_url}/chat/completions");
        let mut body = serde_json::json!({
            "model": model,
            "messages": [
                { "role": "system", "content": system_lines.join("\n") },
                { "role": "user", "content": user_content }
            ],
            "stream": true
        });
        if crate::commands::daily::openai_model_supports_temperature(&model) {
            if let Some(obj) = body.as_object_mut() {
                obj.insert("temperature".to_string(), serde_json::json!(0.2));
            }
        }

        let mut http_req = client
            .post(&endpoint)
            .timeout(Duration::from_secs(60))
            .header("User-Agent", "Doraemon/0.1")
            .header("Accept", "text/event-stream, application/json")
            .json(&body);
        if !api_key.is_empty() {
            http_req = http_req.bearer_auth(&api_key);
        }

        let mut resp = match http_req.send().await {
            Ok(r) => r,
            Err(e) => {
                let _ = tx
                    .send(Ok(sse_data_frame(
                        &serde_json::json!({ "error": format!("AI 翻译请求失败: {e}") }),
                    )))
                    .await;
                return;
            }
        };

        let status = resp.status();
        if !status.is_success() {
            let err_body = crate::http::read_response_text_capped(resp, 512 * 1024)
                .await
                .unwrap_or_default();
            let msg = extract_api_error_message(status, &err_body);
            let _ = tx
                .send(Ok(sse_data_frame(&serde_json::json!({ "error": msg }))))
                .await;
            return;
        }

        let content_type = resp
            .headers()
            .get(reqwest::header::CONTENT_TYPE)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_ascii_lowercase();

        let source_by_id: HashMap<i64, String> = unique_misses
            .iter()
            .map(|m| (m.id, m.text.clone()))
            .collect();
        let mut parser = JsonlBatchParser::new(unique_misses.iter().map(|m| m.id));
        let mut new_cache_rows: Vec<(String, String)> = Vec::new();
        let mut translated_count: usize = 0;

        if content_type.contains("application/json") && !content_type.contains("event-stream") {
            let body_text = crate::http::read_response_text_capped(resp, 4 * 1024 * 1024)
                .await
                .unwrap_or_default();
            if let Ok(json) = serde_json::from_str::<Value>(&body_text) {
                if let Some(content) = json
                    .pointer("/choices/0/message/content")
                    .and_then(|v| v.as_str())
                {
                    let mut rows = parser.push(content);
                    rows.extend(parser.flush());
                    'outer_json: for (rep_id, t) in rows {
                        if let Some(src) = source_by_id.get(&rep_id) {
                            new_cache_rows.push((src.clone(), t.clone()));
                        }
                        if let Some(all_ids) = ids_by_rep_id.get(&rep_id) {
                            for &id in all_ids {
                                translated_count += 1;
                                if tx
                                    .send(Ok(sse_data_frame(&serde_json::json!({
                                        "id": id,
                                        "t": t,
                                        "cached": false
                                    }))))
                                    .await
                                    .is_err()
                                {
                                    break 'outer_json;
                                }
                            }
                        }
                    }
                }
            }
        } else {
            let mut line_buf = SseLineBuffer::default();
            let mut stream_err: Option<String> = None;
            while let Ok(Some(chunk)) = resp.chunk().await {
                for sse_line in line_buf.push(&chunk) {
                    match parse_sse_line(&sse_line) {
                        ParsedSseLine::Ignore => {}
                        ParsedSseLine::Done => break,
                        ParsedSseLine::Error(err) => {
                            stream_err = Some(err);
                            break;
                        }
                        ParsedSseLine::Delta { content, .. } => {
                            if let Some(delta) = content {
                                for (rep_id, t) in parser.push(&delta) {
                                    if let Some(src) = source_by_id.get(&rep_id) {
                                        new_cache_rows.push((src.clone(), t.clone()));
                                    }
                                    if let Some(all_ids) = ids_by_rep_id.get(&rep_id) {
                                        for &id in all_ids {
                                            translated_count += 1;
                                            if tx
                                                .send(Ok(sse_data_frame(&serde_json::json!({
                                                    "id": id,
                                                    "t": t,
                                                    "cached": false
                                                }))))
                                                .await
                                                .is_err()
                                            {
                                                return;
                                            }
                                        }
                                    }
                                }
                            }
                        }
                    }
                }
                if stream_err.is_some() {
                    break;
                }
            }
            if let Some(rem) = line_buf.flush() {
                if let ParsedSseLine::Delta {
                    content: Some(delta),
                    ..
                } = parse_sse_line(&rem)
                {
                    for (rep_id, t) in parser.push(&delta) {
                        if let Some(src) = source_by_id.get(&rep_id) {
                            new_cache_rows.push((src.clone(), t.clone()));
                        }
                        if let Some(all_ids) = ids_by_rep_id.get(&rep_id) {
                            for &id in all_ids {
                                translated_count += 1;
                                let _ = tx
                                    .send(Ok(sse_data_frame(&serde_json::json!({
                                        "id": id,
                                        "t": t,
                                        "cached": false
                                    }))))
                                    .await;
                            }
                        }
                    }
                }
            }
            for (rep_id, t) in parser.flush() {
                if let Some(src) = source_by_id.get(&rep_id) {
                    new_cache_rows.push((src.clone(), t.clone()));
                }
                if let Some(all_ids) = ids_by_rep_id.get(&rep_id) {
                    for &id in all_ids {
                        translated_count += 1;
                        let _ = tx
                            .send(Ok(sse_data_frame(&serde_json::json!({
                                "id": id,
                                "t": t,
                                "cached": false
                            }))))
                            .await;
                    }
                }
            }
            if let Some(err) = stream_err {
                let _ = tx
                    .send(Ok(sse_data_frame(&serde_json::json!({ "error": err }))))
                    .await;
                return;
            }
        }

        if !new_cache_rows.is_empty() {
            let db_for_save = app_clone.state::<AppState>().db.clone();
            let target_for_save = effective_target.clone();
            let model_for_save = model_key.clone();
            let _ = tokio::task::spawn_blocking(move || {
                let _ = db_for_save.upsert_translation_cache(
                    &target_for_save,
                    &model_for_save,
                    &new_cache_rows,
                );
            })
            .await;
        }

        let _ = tx
            .send(Ok(sse_data_frame(&serde_json::json!({
                "done": true,
                "effectiveTarget": effective_target,
                "cachedCount": cached_count,
                "translatedCount": translated_count
            }))))
            .await;
    });

    let mut resp = Response::new(Body::from_stream(MpscByteStream(rx)));
    resp.headers_mut().insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("text/event-stream; charset=utf-8"),
    );
    resp.headers_mut().insert(
        header::CACHE_CONTROL,
        HeaderValue::from_static("no-cache, no-store"),
    );
    attach_cors(resp, origin)
}

pub fn init_translate_bridge(app: AppHandle) {
    let state = app.state::<AppState>();
    let token = match state.db.get_or_create_translate_bridge_token() {
        Ok(t) => t,
        Err(e) => {
            eprintln!("[doraemon][translate-bridge] token init failed: {e}");
            return;
        }
    };
    if let Ok(mut g) = state.translate_bridge.token.lock() {
        *g = token.clone();
    }

    let runtime = state.translate_bridge.clone();
    let data_dir = state.db.data_dir.clone();
    let app_clone = app.clone();

    tauri::async_runtime::spawn(async move {
        let listener = match tokio::net::TcpListener::bind(("127.0.0.1", DEFAULT_BRIDGE_PORT)).await
        {
            Ok(l) => l,
            Err(_) => match tokio::net::TcpListener::bind(("127.0.0.1", 0)).await {
                Ok(l) => l,
                Err(e) => {
                    eprintln!("[doraemon][translate-bridge] bind failed: {e}");
                    return;
                }
            },
        };
        let actual_port = listener
            .local_addr()
            .map(|a| a.port())
            .unwrap_or(DEFAULT_BRIDGE_PORT);
        runtime.port.store(actual_port, Ordering::SeqCst);
        runtime.running.store(true, Ordering::SeqCst);

        // Keep previously exported extension directory (custom + legacy) in sync off the async worker.
        let sync_app = app_clone.clone();
        let sync_data_dir = data_dir.clone();
        let sync_token = token.clone();
        tokio::task::spawn_blocking(move || {
            let saved_ext_dir = sync_app
                .state::<AppState>()
                .db
                .get_translate_extension_dir()
                .map(PathBuf::from);
            if let Some(ref custom_dir) = saved_ext_dir {
                if custom_dir.join("manifest.json").exists() {
                    let _ = export_chrome_extension_to_dir(custom_dir, actual_port, &sync_token);
                }
            }
            let legacy_dir = extension_export_dir(&sync_data_dir);
            if legacy_dir.join("manifest.json").exists()
                && saved_ext_dir.as_deref() != Some(legacy_dir.as_path())
            {
                let _ = export_chrome_extension_to_dir(&legacy_dir, actual_port, &sync_token);
            }
        });

        let (shutdown_tx, shutdown_rx) = oneshot::channel::<()>();
        if let Ok(mut g) = runtime.shutdown_tx.lock() {
            *g = Some(shutdown_tx);
        }

        let router = Router::new()
            .route("/api/health", get(handle_health))
            .route("/api/health", options(handle_options))
            .route("/api/events", get(handle_events))
            .route("/api/events", options(handle_options))
            .route("/api/translate-batch", post(handle_translate_batch))
            .route("/api/translate-batch", options(handle_options))
            .layer(DefaultBodyLimit::max(MAX_BATCH_BODY_BYTES))
            .with_state(BridgeCtx { app: app_clone });

        let server = axum::serve(listener, router).with_graceful_shutdown(async move {
            let _ = shutdown_rx.await;
        });
        if let Err(e) = server.await {
            eprintln!("[doraemon][translate-bridge] server stopped: {e}");
        }
        runtime.running.store(false, Ordering::SeqCst);
    });
}

#[tauri::command]
pub async fn get_translate_bridge_status(app: AppHandle) -> Result<TranslateBridgeStatus, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let port = state.translate_bridge.port.load(Ordering::SeqCst);
        let token = state.translate_bridge.current_token();
        let dl_dir = app.path().download_dir().ok();
        let dir = resolve_active_extension_dir(&state.db, dl_dir.as_deref());
        let exported = dir.join("manifest.json").exists();
        let settings = state.db.load_settings();
        let ai_configured = resolve_ai_runtime_config(&state).is_ok();
        let last_browser = state
            .translate_bridge
            .last_client_browser
            .lock()
            .map(|g| g.clone())
            .unwrap_or_default();

        TranslateBridgeStatus {
            running: state.translate_bridge.running.load(Ordering::SeqCst),
            port,
            token,
            connected_clients: state
                .translate_bridge
                .connected_clients
                .load(Ordering::SeqCst),
            last_browser,
            extension_dir: dir.to_string_lossy().to_string(),
            extension_exported: exported,
            default_download_dir: dl_dir
                .as_ref()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default(),
            cache_entries: state.db.count_translation_cache(),
            ai_configured,
            model: settings.ai.model,
        }
    })
    .await
    .map_err(|e| format!("读取翻译桥接状态失败: {e}"))
}

#[tauri::command]
pub async fn export_chrome_extension(
    app: AppHandle,
    target_dir: Option<String>,
    reveal: Option<bool>,
) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let port = state.translate_bridge.port.load(Ordering::SeqCst);
        let token = {
            let cur = state.translate_bridge.current_token();
            if cur.is_empty() {
                let created = state.db.get_or_create_translate_bridge_token()?;
                if let Ok(mut g) = state.translate_bridge.token.lock() {
                    *g = created.clone();
                }
                created
            } else {
                cur
            }
        };

        let target = match target_dir.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
            Some(custom) => resolve_extension_target_dir(Path::new(custom))?,
            None => {
                let dl_dir = app.path().download_dir().ok();
                resolve_active_extension_dir(&state.db, dl_dir.as_deref())
            }
        };

        let dir = export_chrome_extension_to_dir(&target, port, &token)?;
        let path_str = dir.to_string_lossy().to_string();
        let _ = state.db.set_translate_extension_dir(&path_str);

        if reveal.unwrap_or(true) {
            reveal_directory(&dir);
        }

        Ok(path_str)
    })
    .await
    .map_err(|e| format!("导出扩展失败: {e}"))?
}

fn current_cache_model_key(state: &AppState) -> String {
    let settings = state.db.load_settings();
    let base = crate::commands::ai::normalize_openai_base_url(&settings.ai.base_url)
        .unwrap_or_else(|_| settings.ai.base_url.trim().to_string());
    format!("ai|{base}|{}", settings.ai.model.trim())
}

#[tauri::command]
pub async fn lookup_translation_cache(
    app: AppHandle,
    target_lang: String,
    sources: Vec<String>,
) -> Result<HashMap<String, String>, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let model_key = current_cache_model_key(&state);
        state
            .db
            .lookup_translation_cache(target_lang.trim(), &model_key, &sources)
    })
    .await
    .map_err(|e| format!("查询翻译缓存失败: {e}"))
}

#[tauri::command]
pub async fn save_translation_cache(
    app: AppHandle,
    target_lang: String,
    entries: Vec<(String, String)>,
) -> Result<(), String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let model_key = current_cache_model_key(&state);
        state
            .db
            .upsert_translation_cache(target_lang.trim(), &model_key, &entries)
    })
    .await
    .map_err(|e| format!("保存翻译缓存失败: {e}"))?
}

#[tauri::command]
pub async fn clear_translation_cache(state: State<'_, AppState>) -> Result<(), String> {
    let db = state.db.clone();
    tokio::task::spawn_blocking(move || db.clear_translation_cache())
        .await
        .map_err(|e| format!("清空翻译缓存失败: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn validates_only_extension_origins_and_blocks_web_pages() {
        let mut h = HeaderMap::new();
        assert_eq!(validate_extension_origin(&h), Ok(None));

        h.insert(
            header::ORIGIN,
            HeaderValue::from_static("chrome-extension://abcdefghijklmnop"),
        );
        assert_eq!(
            validate_extension_origin(&h),
            Ok(Some("chrome-extension://abcdefghijklmnop".to_string()))
        );

        h.insert(
            header::ORIGIN,
            HeaderValue::from_static("https://evil.example.com"),
        );
        assert_eq!(validate_extension_origin(&h), Err(StatusCode::FORBIDDEN));

        h.insert(
            header::ORIGIN,
            HeaderValue::from_static("http://localhost:3000"),
        );
        assert_eq!(validate_extension_origin(&h), Err(StatusCode::FORBIDDEN));
    }

    #[test]
    fn jsonl_batch_parser_streams_and_flushes_fenced_arrays() {
        let mut p = JsonlBatchParser::new([1, 2, 3]);
        assert!(p.push("{\"id\":1,\"t\":\"你好").is_empty());
        assert_eq!(
            p.push("\"}\n{\"id\":2,\"t\":\"世界\"}\n"),
            vec![(1, "你好".to_string()), (2, "世界".to_string())]
        );
        assert_eq!(
            p.push("{\"id\":3,\"t\":\"测试\"}"),
            Vec::<(i64, String)>::new()
        );
        assert_eq!(p.flush(), vec![(3, "测试".to_string())]);

        let mut fenced = JsonlBatchParser::new([10, 11]);
        fenced.push("```json\n[{\"id\":10,\"t\":\"甲\"},{\"id\":11,\"t\":\"乙\"}]\n```");
        assert_eq!(
            fenced.flush(),
            vec![(10, "甲".to_string()), (11, "乙".to_string())]
        );

        let mut multiline = JsonlBatchParser::new([20, 21]);
        multiline.push("Here are the translations:\n{\n  \"id\": 20,\n  \"t\": \"动作\"\n}\n{\n  \"id\": 21,\n  \"t\": \"策略\"\n}\n");
        assert_eq!(
            multiline.flush(),
            vec![(20, "动作".to_string()), (21, "策略".to_string())]
        );
    }

    #[test]
    fn detects_chromium_bundle_ids_and_target_lang() {
        assert!(is_chromium_bundle_id("com.google.Chrome"));
        assert!(is_chromium_bundle_id("company.thebrowser.Browser"));
        assert!(is_chromium_bundle_id("com.microsoft.edgemac"));
        assert!(!is_chromium_bundle_id("com.apple.Safari"));
        assert!(!is_chromium_bundle_id("com.microsoft.VSCode"));

        assert_eq!(
            resolve_effective_target_lang(&["Hello world from Rust".into()], "auto"),
            "zh-CN"
        );
        assert_eq!(
            resolve_effective_target_lang(&["这是一段需要翻译成英文的中文".into()], "auto"),
            "en"
        );
        assert_eq!(
            resolve_effective_target_lang(&["Hello".into()], "ja"),
            "ja"
        );
    }

    #[test]
    fn exports_valid_chrome_extension_bundle() {
        let tmp = std::env::temp_dir().join(format!("dora-ext-test-{}", uuid::Uuid::new_v4()));
        let dir = export_chrome_extension_files(&tmp, 39427, "secret-token-123456").unwrap();
        let manifest: Value =
            serde_json::from_str(&std::fs::read_to_string(dir.join("manifest.json")).unwrap())
                .unwrap();
        assert_eq!(manifest["manifest_version"], 3);
        let cfg: Value = serde_json::from_str(
            &std::fs::read_to_string(dir.join("bridge-config.json")).unwrap(),
        )
        .unwrap();
        assert_eq!(cfg["port"], 39427);
        assert_eq!(cfg["token"], "secret-token-123456");
        assert!(dir.join("icons/icon-128.png").exists());
        let _ = std::fs::remove_dir_all(&tmp);
    }

    #[test]
    fn resolves_custom_extension_target_dir_safely() {
        let base = std::env::temp_dir().join(format!("dora-custom-ext-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base).unwrap();

        // Picking a generic folder appends /doraemon-translate
        let resolved = resolve_extension_target_dir(&base).unwrap();
        assert_eq!(resolved, base.join("doraemon-translate"));

        // Picking a folder already named doraemon-translate writes directly into it
        let direct = resolve_extension_target_dir(&resolved).unwrap();
        assert_eq!(direct, resolved);

        // Picking any folder already containing manifest.json writes directly into it
        let existing = base.join("my-ext");
        std::fs::create_dir_all(&existing).unwrap();
        std::fs::write(existing.join("manifest.json"), "{}").unwrap();
        assert_eq!(resolve_extension_target_dir(&existing).unwrap(), existing);

        // Rejects relative paths and parent traversal
        assert!(resolve_extension_target_dir(Path::new("relative/path")).is_err());
        assert!(resolve_extension_target_dir(&base.join("../escape")).is_err());

        let _ = std::fs::remove_dir_all(&base);
    }
}
