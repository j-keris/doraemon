use crate::db::{
    secret_delete_with_db, secret_exists_with_db, secret_get_with_db, secret_set_with_db,
    secret_storage_kind, AppState, Database, KeepAwakeHandle, KEYCHAIN_SERVICE,
};
use crate::models::{
    HostsPayload, HostsProfile, HostsProfileInput, KeepAwakeStatus, NetworkInfo,
    NetworkInterfaceInfo, PomodoroDayStat, PomodoroStats, PortInfo, StickyNote, StickyNoteInput,
    TranslateRequest, TranslateResult, TranslationHistoryItem, TranslatorApiKeyStatus,
};
use chrono::{Duration as ChronoDuration, Local, Utc};
use rusqlite::{params, OptionalExtension};
#[cfg(unix)]
use sha2::{Digest, Sha256};
use std::collections::{HashMap, HashSet};
use std::fs;
use std::io::{ErrorKind, Read};
use std::path::Path;
#[cfg(not(target_os = "windows"))]
use std::process::Command;
use std::process::{ExitStatus, Stdio};
use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder};

const MAX_HTTP_RESPONSE_BYTES: usize = 4 * 1024 * 1024;
const CMD_OUTPUT_CAP_BYTES: usize = 4 * 1024 * 1024;
const CMD_DEFAULT_TIMEOUT: Duration = Duration::from_secs(8);
#[cfg(any(target_os = "macos", target_os = "linux"))]
const CMD_ELEVATED_TIMEOUT: Duration = Duration::from_secs(120);
const STICKY_NOTES_LIST_LIMIT: i64 = 500;
const HOSTS_BACKUP_KEEP_COUNT: usize = 5;

struct BoundedCommandOutput {
    status: ExitStatus,
    stdout: Vec<u8>,
    stderr: Vec<u8>,
}

fn read_stream_capped<R: Read>(mut reader: R, max_bytes: usize) -> Vec<u8> {
    let mut out = Vec::new();
    let mut buf = [0u8; 8192];
    loop {
        match reader.read(&mut buf) {
            Ok(0) => break,
            Ok(n) => {
                if out.len() < max_bytes {
                    let take = n.min(max_bytes - out.len());
                    out.extend_from_slice(&buf[..take]);
                }
            }
            Err(_) => break,
        }
    }
    out
}

fn run_command_bounded(
    mut cmd: std::process::Command,
    timeout: Duration,
    max_bytes: usize,
) -> Result<BoundedCommandOutput, String> {
    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| e.to_string())?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_thread = std::thread::spawn(move || {
        stdout_pipe
            .map(|p| read_stream_capped(p, max_bytes))
            .unwrap_or_default()
    });
    let err_thread = std::thread::spawn(move || {
        stderr_pipe
            .map(|p| read_stream_capped(p, max_bytes))
            .unwrap_or_default()
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(st)) => break st,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_thread.join();
                    let _ = err_thread.join();
                    return Err(format!("命令执行超时（超过 {} 秒）", timeout.as_secs()));
                }
                std::thread::sleep(Duration::from_millis(20));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_thread.join();
                let _ = err_thread.join();
                return Err(format!("等待子进程失败: {e}"));
            }
        }
    };

    let stdout = out_thread.join().unwrap_or_default();
    let stderr = err_thread.join().unwrap_or_default();
    Ok(BoundedCommandOutput {
        status,
        stdout,
        stderr,
    })
}

// ── Sticky Notes (#23) ──────────────────────────────────────────────────────

fn normalize_note_color(color: &str) -> String {
    match color.trim().to_ascii_lowercase().as_str() {
        "yellow" | "blue" | "green" | "pink" | "purple" | "gray" => {
            color.trim().to_ascii_lowercase()
        }
        _ => "yellow".to_string(),
    }
}

fn escape_like_pattern(q: &str) -> String {
    let mut out = String::with_capacity(q.len() + 2);
    out.push('%');
    for ch in q.chars() {
        match ch {
            '%' | '_' | '\\' => {
                out.push('\\');
                out.push(ch);
            }
            c => out.push(c),
        }
    }
    out.push('%');
    out
}

fn map_sticky_note_row(row: &rusqlite::Row<'_>) -> rusqlite::Result<StickyNote> {
    let pinned_int: i64 = row.get(4)?;
    let opacity_f64: f64 = row.get(5)?;
    Ok(StickyNote {
        id: row.get(0)?,
        title: row.get(1)?,
        content: row.get(2)?,
        color: row.get(3)?,
        pinned: pinned_int != 0,
        opacity: opacity_f64 as f32,
        created_at: row.get(6)?,
        updated_at: row.get(7)?,
    })
}

#[tauri::command]
pub async fn list_sticky_notes(
    state: State<'_, AppState>,
    query: Option<String>,
) -> Result<Vec<StickyNote>, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || {
        let conn = db.read_conn()?;
        let trimmed = query.as_deref().map(str::trim).unwrap_or("");
        let mut notes = Vec::new();

        if trimmed.is_empty() {
            let mut stmt = conn
                .prepare(
                    "SELECT id, title, content, color, pinned, opacity, created_at, updated_at
                     FROM sticky_notes
                     ORDER BY pinned DESC, updated_at DESC
                     LIMIT ?1",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(params![STICKY_NOTES_LIST_LIMIT], map_sticky_note_row)
                .map_err(|e| e.to_string())?;
            for r in rows {
                notes.push(r.map_err(|e| e.to_string())?);
            }
        } else {
            let pattern = escape_like_pattern(trimmed);
            let mut stmt = conn
                .prepare(
                    "SELECT id, title, content, color, pinned, opacity, created_at, updated_at
                     FROM sticky_notes
                     WHERE title LIKE ?1 ESCAPE '\\' OR content LIKE ?1 ESCAPE '\\'
                     ORDER BY pinned DESC, updated_at DESC
                     LIMIT ?2",
                )
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map(
                    params![pattern, STICKY_NOTES_LIST_LIMIT],
                    map_sticky_note_row,
                )
                .map_err(|e| e.to_string())?;
            for r in rows {
                notes.push(r.map_err(|e| e.to_string())?);
            }
        }

        Ok(notes)
    })
    .await
    .map_err(|e| format!("查询便签任务异常: {e}"))?
}

#[tauri::command]
pub fn get_sticky_note(state: State<'_, AppState>, id: String) -> Option<StickyNote> {
    let conn = state.db.read_conn().ok()?;
    conn.query_row(
        "SELECT id, title, content, color, pinned, opacity, created_at, updated_at
         FROM sticky_notes WHERE id = ?1",
        params![id],
        map_sticky_note_row,
    )
    .optional()
    .ok()
    .flatten()
}

#[tauri::command]
pub fn upsert_sticky_note(
    app: AppHandle,
    state: State<'_, AppState>,
    input: StickyNoteInput,
) -> Result<StickyNote, String> {
    let now = Utc::now().timestamp_millis();
    let color = normalize_note_color(&input.color);
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;

    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());

    let existing: Option<(bool, f32, i64)> = conn
        .query_row(
            "SELECT pinned, opacity, created_at FROM sticky_notes WHERE id = ?1",
            params![&id],
            |r| {
                let p: i64 = r.get(0)?;
                let op: f64 = r.get(1)?;
                let created: i64 = r.get(2)?;
                Ok((p != 0, op as f32, created))
            },
        )
        .optional()
        .map_err(|e| e.to_string())?;

    let (pinned, opacity, created_at) = match existing {
        Some((old_pinned, old_opacity, old_created)) => (
            input.pinned.unwrap_or(old_pinned),
            input.opacity.unwrap_or(old_opacity).clamp(0.3, 1.0),
            old_created,
        ),
        None => (
            input.pinned.unwrap_or(false),
            input.opacity.unwrap_or(1.0).clamp(0.3, 1.0),
            now,
        ),
    };

    conn.execute(
        "INSERT INTO sticky_notes (id, title, content, color, pinned, opacity, created_at, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(id) DO UPDATE SET
            title = excluded.title,
            content = excluded.content,
            color = excluded.color,
            pinned = excluded.pinned,
            opacity = excluded.opacity,
            updated_at = excluded.updated_at",
        params![
            &id,
            &input.title,
            &input.content,
            &color,
            if pinned { 1i64 } else { 0i64 },
            opacity as f64,
            created_at,
            now
        ],
    )
    .map_err(|e| format!("保存便签失败: {e}"))?;

    drop(conn);

    let note = StickyNote {
        id,
        title: input.title,
        content: input.content,
        color,
        pinned,
        opacity,
        created_at,
        updated_at: now,
    };
    let _ = app.emit("doraemon://note-updated", &note);
    Ok(note)
}

#[tauri::command]
pub fn delete_sticky_note(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM sticky_notes WHERE id = ?1", params![&id])
        .map_err(|e| format!("删除便签失败: {e}"))?;
    drop(conn);

    let label = format!("note-{id}");
    if let Some(win) = app.get_webview_window(&label) {
        let _ = win.close();
    }
    Ok(())
}

#[tauri::command]
pub async fn open_sticky_note_window(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    if id.is_empty()
        || !id
            .bytes()
            .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
    {
        return Err("无效的便签 ID".into());
    }

    let db = Arc::clone(&state.db);
    let id_for_db = id.clone();
    let note = tokio::task::spawn_blocking(move || {
        let conn = db.read_conn()?;
        conn.query_row(
            "SELECT id, title, content, color, pinned, opacity, created_at, updated_at
             FROM sticky_notes WHERE id = ?1",
            params![&id_for_db],
            map_sticky_note_row,
        )
        .optional()
        .map_err(|e| e.to_string())?
        .ok_or_else(|| "便签不存在".to_string())
    })
    .await
    .map_err(|e| format!("读取便签任务异常: {e}"))??;

    let label = format!("note-{id}");
    let title = if note.title.trim().is_empty() {
        "悬浮便签".to_string()
    } else {
        note.title.trim().to_string()
    };
    let url = format!("index.html?window=note&id={id}");
    let app_clone = app.clone();
    let create_or_focus = move || -> Result<(), String> {
        if let Some(win) = app_clone.get_webview_window(&label) {
            if crate::window_reveal::is_webview_ready(&label)
                || !crate::window_reveal::has_pending_reveal(&label)
            {
                let _ = win.unminimize();
                crate::window_reveal::show_transparent_window_on_main(
                    &win,
                    crate::window_reveal::TransparentWindowStyle::FLOATING_CURRENT_SPACE,
                    None,
                );
            }
            return Ok(());
        }
        // Defer reveal until StickyNoteWindow hydrates its pastel color & content.
        crate::window_reveal::arm_reveal(
            &app_clone,
            &label,
            None,
            600,
            Box::new(|_app, reveal_win, _fb| {
                crate::window_reveal::show_transparent_window_on_main(
                    reveal_win,
                    crate::window_reveal::TransparentWindowStyle::FLOATING_CURRENT_SPACE,
                    None,
                );
            }),
        );
        let win = WebviewWindowBuilder::new(&app_clone, &label, WebviewUrl::App(url.into()))
            .title(title)
            .inner_size(320.0, 340.0)
            .min_inner_size(220.0, 200.0)
            .resizable(true)
            .decorations(false)
            .transparent(true)
            .initialization_script(crate::window_reveal::TRANSPARENT_INIT_SCRIPT)
            .always_on_top(true)
            .shadow(false)
            .accept_first_mouse(true)
            .visible(false)
            .focused(false)
            .build()
            .map_err(|e| {
                crate::window_reveal::cancel_reveal(&label);
                format!("创建便签窗口失败: {e}")
            })?;
        crate::window_reveal::configure_transparent_window(
            &win,
            crate::window_reveal::TransparentWindowStyle::FLOATING_CURRENT_SPACE,
            None,
        );
        Ok(())
    };

    #[cfg(target_os = "macos")]
    {
        let (tx, rx) = tokio::sync::oneshot::channel::<Result<(), String>>();
        app.run_on_main_thread(move || {
            let _ = tx.send(create_or_focus());
        })
        .map_err(|e| format!("调度主线程创建便签窗口失败: {e}"))?;
        rx.await
            .map_err(|_| "主线程创建便签窗口通道意外关闭".to_string())?
    }

    #[cfg(not(target_os = "macos"))]
    {
        tokio::task::spawn_blocking(create_or_focus)
            .await
            .map_err(|e| format!("创建便签窗口任务异常: {e}"))?
    }
}

// ── Translator (#24) ────────────────────────────────────────────────────────

fn detect_source_lang_for_mymemory(text: &str, target_lang: &str) -> String {
    // shortcut: MyMemory rejects auto|dst so we detect script ratios (CJK/Kana/Hangul/Cyrillic/ASCII); upgrade to whatlang if finer Latin language detection is needed
    let mut total = 0usize;
    let mut cjk = 0usize;
    let mut kana = 0usize;
    let mut hangul = 0usize;
    let mut cyrillic = 0usize;

    for ch in text.chars() {
        if ch.is_whitespace() || ch.is_ascii_punctuation() || ch.is_ascii_digit() {
            continue;
        }
        total += 1;
        match ch as u32 {
            0x3040..=0x30FF => kana += 1,
            0xAC00..=0xD7AF | 0x1100..=0x11FF => hangul += 1,
            0x4E00..=0x9FFF | 0x3400..=0x4DBF => cjk += 1,
            0x0400..=0x04FF => cyrillic += 1,
            _ => {}
        }
    }

    let guessed = if kana > 0 {
        "ja"
    } else if hangul > 0 {
        "ko"
    } else if total > 0 && cjk * 5 >= total {
        "zh-CN"
    } else if total > 0 && cyrillic * 5 >= total {
        "ru"
    } else {
        "en"
    };

    let target_base = target_lang
        .split('-')
        .next()
        .unwrap_or("")
        .to_ascii_lowercase();
    let guessed_base = guessed.split('-').next().unwrap_or("");
    if guessed_base == target_base {
        if target_base == "zh" {
            "en".to_string()
        } else {
            "zh-CN".to_string()
        }
    } else {
        guessed.to_string()
    }
}

fn normalize_mymemory_lang(code: &str) -> String {
    match code.trim().to_ascii_lowercase().as_str() {
        "zh" | "zh-cn" | "zh-hans" => "zh-CN".to_string(),
        "zh-tw" | "zh-hk" | "zh-hant" => "zh-TW".to_string(),
        other => other.to_string(),
    }
}

fn normalize_deepl_lang(code: &str, is_target: bool) -> String {
    match code.trim().to_ascii_uppercase().as_str() {
        "ZH" | "ZH-CN" | "ZH-HANS" => {
            if is_target {
                "ZH-HANS".to_string()
            } else {
                "ZH".to_string()
            }
        }
        "ZH-TW" | "ZH-HK" | "ZH-HANT" => {
            if is_target {
                "ZH-HANT".to_string()
            } else {
                "ZH".to_string()
            }
        }
        "EN" if is_target => "EN-US".to_string(),
        other => other.to_string(),
    }
}

pub(crate) fn parse_http_url(raw: &str) -> Result<reqwest::Url, String> {
    let trimmed = raw.trim();
    let parsed = reqwest::Url::parse(trimmed)
        .map_err(|_| "接口地址格式无效，请以 http:// 或 https:// 开头".to_string())?;
    if !matches!(parsed.scheme(), "http" | "https") {
        return Err("接口地址仅支持 http:// 或 https:// 协议".to_string());
    }
    if parsed.host_str().unwrap_or("").is_empty() {
        return Err("接口地址缺少有效主机名".to_string());
    }
    if !parsed.username().is_empty() || parsed.password().is_some() {
        return Err("接口地址不允许内嵌账号密码".to_string());
    }
    Ok(parsed)
}

pub(crate) fn normalized_url_origin(raw: &str) -> Option<(String, String, u16)> {
    let parsed = parse_http_url(raw).ok()?;
    let host = parsed.host_str()?.to_ascii_lowercase();
    let port = parsed.port_or_known_default()?;
    Some((parsed.scheme().to_string(), host, port))
}

fn default_translator_endpoint(provider: &str, deepl_key_hint: &str) -> &'static str {
    match provider {
        "ollama" => "http://127.0.0.1:11434/v1/chat/completions",
        "deepl" => {
            if deepl_key_hint.trim().ends_with(":fx") {
                "https://api-free.deepl.com/v2/translate"
            } else {
                "https://api.deepl.com/v2/translate"
            }
        }
        "libretranslate" => "https://libretranslate.com/translate",
        _ => "https://api.openai.com/v1/chat/completions",
    }
}

fn is_deepl_default_url_hint(raw: &str) -> bool {
    let trimmed = raw.trim();
    trimmed.is_empty() || trimmed.contains("openai.com") || trimmed.contains("/chat/completions")
}

fn resolve_saved_translator_endpoint(
    provider: &str,
    saved_api_url: &str,
    deepl_key_hint: &str,
) -> String {
    let trimmed = saved_api_url.trim();
    if trimmed.is_empty() {
        return default_translator_endpoint(provider, deepl_key_hint).to_string();
    }
    match provider {
        "openai" | "ollama" => resolve_openai_endpoint(trimmed),
        "deepl" => resolve_deepl_endpoint(trimmed, deepl_key_hint),
        "libretranslate" => {
            if trimmed.contains("openai.com") || trimmed.contains("/chat/completions") {
                "https://libretranslate.com/translate".to_string()
            } else {
                trimmed.to_string()
            }
        }
        _ => trimmed.to_string(),
    }
}

fn translator_origin_matches_saved(
    provider: &str,
    saved_api_url: &str,
    target_api_url: &str,
    deepl_key_hint: &str,
) -> bool {
    let saved_ep = resolve_saved_translator_endpoint(provider, saved_api_url, deepl_key_hint);
    match (
        normalized_url_origin(&saved_ep),
        normalized_url_origin(target_api_url),
    ) {
        (Some(saved), Some(target)) => saved == target,
        _ => false,
    }
}

pub(crate) fn resolve_openai_endpoint(raw_url: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty() {
        return "https://api.openai.com/v1/chat/completions".to_string();
    }
    let no_slash = trimmed.trim_end_matches('/');
    if no_slash.ends_with("/chat/completions") {
        no_slash.to_string()
    } else {
        format!("{no_slash}/chat/completions")
    }
}

pub(crate) fn openai_model_supports_temperature(model: &str) -> bool {
    let lower = model.trim().to_ascii_lowercase();
    !(lower.starts_with("o1")
        || lower.starts_with("o3")
        || lower.starts_with("o4")
        || lower.starts_with("gpt-5"))
}

pub(crate) fn resolve_deepl_endpoint(raw_url: &str, api_key: &str) -> String {
    let trimmed = raw_url.trim();
    if trimmed.is_empty()
        || trimmed.contains("openai.com")
        || trimmed.contains("/chat/completions")
    {
        if api_key.trim().ends_with(":fx") {
            "https://api-free.deepl.com/v2/translate".to_string()
        } else {
            "https://api.deepl.com/v2/translate".to_string()
        }
    } else {
        trimmed.to_string()
    }
}

const KEYED_TRANSLATOR_PROVIDERS: [&str; 4] = ["openai", "deepl", "libretranslate", "ollama"];

fn normalize_keyed_translator_provider(raw: &str) -> Result<&'static str, String> {
    match raw.trim().to_ascii_lowercase().as_str() {
        "openai" => Ok("openai"),
        "deepl" => Ok("deepl"),
        "libretranslate" => Ok("libretranslate"),
        "ollama" => Ok("ollama"),
        "mymemory" | "" => Err("MyMemory 免费接口无需配置 API Key".into()),
        other => Err(format!("不支持的翻译服务商: {other}")),
    }
}

fn translator_api_key_slot(provider: &str) -> String {
    format!("translator_api_key_{provider}")
}

fn mask_translator_api_key(key: &str) -> String {
    let trimmed = key.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    let chars: Vec<char> = trimmed.chars().collect();
    if chars.len() <= 10 {
        return "••••".to_string();
    }
    let head: String = chars[..4].iter().collect();
    let tail: String = chars[chars.len() - 4..].iter().collect();
    format!("{head}••••{tail}")
}

pub(crate) fn list_configured_translator_providers(state: &AppState) -> Vec<String> {
    KEYED_TRANSLATOR_PROVIDERS
        .iter()
        .filter(|&&p| {
            let slot = translator_api_key_slot(p);
            secret_exists_with_db(&state.db, &slot, KEYCHAIN_SERVICE, &slot)
        })
        .map(|&p| p.to_string())
        .collect()
}

fn build_translator_key_status(
    state: &AppState,
    provider: &str,
    key: &str,
    storage: Option<String>,
) -> TranslatorApiKeyStatus {
    let trimmed = key.trim();
    TranslatorApiKeyStatus {
        provider: provider.to_string(),
        has_key: !trimmed.is_empty(),
        masked: mask_translator_api_key(trimmed),
        storage: storage.unwrap_or_else(|| secret_storage_kind().to_string()),
        configured_providers: list_configured_translator_providers(state),
    }
}

fn resolve_translator_api_key(
    state: &AppState,
    provider: &str,
    override_key: Option<&str>,
) -> String {
    if let Some(raw) = override_key.map(str::trim).filter(|s| !s.is_empty()) {
        return raw.to_string();
    }
    let Ok(norm) = normalize_keyed_translator_provider(provider) else {
        return String::new();
    };
    let slot = translator_api_key_slot(norm);
    secret_get_with_db(state, &slot, KEYCHAIN_SERVICE, &slot)
        .map(|s| s.trim().to_string())
        .unwrap_or_default()
}

const TRANSLATOR_ORIGIN_MISMATCH_ERR: &str =
    "翻译接口地址与已保存配置不一致，请先保存新地址或在本次请求中填写 API Key";

fn resolve_translator_api_key_checked(
    state: &AppState,
    provider: &str,
    override_key: Option<&str>,
    has_config_override: bool,
    saved_api_url: &str,
    target_api_url: &str,
) -> Result<String, String> {
    if let Some(raw) = override_key.map(str::trim).filter(|s| !s.is_empty()) {
        return Ok(raw.to_string());
    }
    if has_config_override
        && !translator_origin_matches_saved(provider, saved_api_url, target_api_url, "")
    {
        if crate::commands::ai::is_localhost_url(target_api_url) {
            return Ok(String::new());
        }
        return Err(TRANSLATOR_ORIGIN_MISMATCH_ERR.into());
    }
    Ok(resolve_translator_api_key(state, provider, None))
}

#[tauri::command]
pub async fn get_translator_api_key_status(
    app: AppHandle,
    provider: String,
) -> Result<TranslatorApiKeyStatus, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut settings = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
        let low = provider.trim().to_ascii_lowercase();
        if low == "ai" {
            let ai_key = if crate::commands::ai::has_stored_api_key(&state.db) {
                crate::commands::ai::read_stored_api_key(&state)
            } else {
                String::new()
            };
            return Ok(build_translator_key_status(&state, "ai", &ai_key, None));
        }
        if low.is_empty() || low == "mymemory" {
            return Ok(build_translator_key_status(&state, "mymemory", "", None));
        }
        let norm = normalize_keyed_translator_provider(&low)?;
        let slot = translator_api_key_slot(norm);
        let stored = if secret_exists_with_db(&state.db, &slot, KEYCHAIN_SERVICE, &slot) {
            secret_get_with_db(&state, &slot, KEYCHAIN_SERVICE, &slot).unwrap_or_default()
        } else {
            String::new()
        };
        Ok(build_translator_key_status(&state, norm, &stored, None))
    })
    .await
    .map_err(|e| format!("读取翻译密钥状态任务异常: {e}"))?
}

#[tauri::command]
pub async fn save_translator_api_key(
    window: WebviewWindow,
    app: AppHandle,
    provider: String,
    api_key: String,
) -> Result<TranslatorApiKeyStatus, String> {
    crate::commands::system::ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut settings = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
        let norm = normalize_keyed_translator_provider(&provider)?;
        let slot = translator_api_key_slot(norm);
        let trimmed = api_key.trim();
        let storage = secret_set_with_db(&state, &slot, KEYCHAIN_SERVICE, &slot, trimmed)?;
        Ok(build_translator_key_status(
            &state,
            norm,
            trimmed,
            Some(storage),
        ))
    })
    .await
    .map_err(|e| format!("保存翻译密钥任务异常: {e}"))?
}

#[tauri::command]
pub async fn delete_translator_api_key(
    window: WebviewWindow,
    app: AppHandle,
    provider: String,
) -> Result<TranslatorApiKeyStatus, String> {
    crate::commands::system::ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut settings = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
        let norm = normalize_keyed_translator_provider(&provider)?;
        let slot = translator_api_key_slot(norm);
        secret_delete_with_db(&state, &slot, KEYCHAIN_SERVICE, &slot)?;
        Ok(build_translator_key_status(&state, norm, "", None))
    })
    .await
    .map_err(|e| format!("删除翻译密钥任务异常: {e}"))?
}

#[tauri::command]
pub async fn translate_text(
    state: State<'_, AppState>,
    req: TranslateRequest,
) -> Result<TranslateResult, String> {
    if req.text.trim().is_empty() {
        return Err("待翻译文本不能为空".into());
    }
    let target_lang = req.target_lang.trim().to_string();
    if target_lang.is_empty() {
        return Err("目标语言不能为空".into());
    }
    let source_lang = if req.source_lang.trim().is_empty() {
        "auto".to_string()
    } else {
        req.source_lang.trim().to_string()
    };

    let mut stored_settings = state.db.load_settings();
    crate::db::migrate_legacy_translator_api_key(&state.db, &mut stored_settings);
    let saved_translator_provider = stored_settings.translator.provider.trim().to_ascii_lowercase();
    let saved_translator_url = stored_settings.translator.api_url.clone();
    let saved_ai_config = stored_settings.ai.clone();
    let has_config_override = req.config.is_some();

    let (config, inline_key_owned) = match req.config {
        Some(cfg) => {
            let trimmed = cfg.api_key.trim().to_string();
            let override_key = if trimmed.is_empty() {
                None
            } else {
                Some(trimmed)
            };
            (cfg, override_key)
        }
        None => (stored_settings.translator, None),
    };
    let inline_key = inline_key_owned.as_deref();
    let provider = config.provider.trim().to_ascii_lowercase();
    // Only trust `saved_translator_url` as the saved origin for a provider when that provider
    // actually owns the saved URL (prevents cross-provider stored-key exfiltration).
    let effective_saved_url = if saved_translator_provider == provider {
        saved_translator_url.as_str()
    } else {
        ""
    };

    let client = crate::http::shared_http_client();
    let req_timeout = Duration::from_secs(20);

    let start = Instant::now();
    let (translated_text, detected_lang): (String, Option<String>) = match provider.as_str() {
        "ai" => {
            let base = crate::commands::ai::normalize_openai_base_url(&saved_ai_config.base_url)?;
            let api_url = format!("{base}/chat/completions");
            let model = saved_ai_config.model.trim();
            if model.is_empty() {
                return Err("请先在「偏好设置 → AI 模型」中填写模型名称".into());
            }
            let effective_key = crate::commands::ai::read_stored_api_key(&state);
            if effective_key.is_empty() && !crate::commands::ai::is_localhost_url(&base) {
                return Err("请先在「偏好设置 → AI 模型」中填写并保存 API Key".into());
            }
            let src_hint = if source_lang.eq_ignore_ascii_case("auto") {
                "the detected source language".to_string()
            } else {
                source_lang.clone()
            };
            let system_prompt = format!(
                "You are a professional translator. Translate the user's text from {src_hint} into {target_lang}. Preserve line breaks, code blocks, and formatting. Output ONLY the translated text without explanations or surrounding quotes."
            );
            let mut body = serde_json::Map::new();
            body.insert("model".into(), serde_json::json!(model));
            if openai_model_supports_temperature(model) {
                body.insert("temperature".into(), serde_json::json!(0.2));
            }
            body.insert(
                "messages".into(),
                serde_json::json!([
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": req.text }
                ]),
            );
            let payload = serde_json::Value::Object(body);
            let mut builder = client.post(&api_url).timeout(req_timeout).json(&payload);
            if !effective_key.is_empty() {
                builder = builder.bearer_auth(&effective_key);
            }
            let resp = builder
                .send()
                .await
                .map_err(|e| format!("全局 AI 翻译请求失败: {e}"))?;
            let status = resp.status();
            let raw = crate::http::read_response_text_capped(resp, MAX_HTTP_RESPONSE_BYTES)
                .await
                .map_err(|e| format!("读取响应失败: {e}"))?;
            if !status.is_success() {
                let snippet: String = raw.chars().take(300).collect();
                return Err(format!("全局 AI 接口错误 ({status}): {snippet}"));
            }
            let json: serde_json::Value =
                serde_json::from_str(&raw).map_err(|e| format!("解析 JSON 响应失败: {e}"))?;
            let text = json
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "响应中缺少 choices[0].message.content".to_string())?
                .trim()
                .to_string();
            (text, None)
        }
        "mymemory" | "" => {
            let dst = normalize_mymemory_lang(&target_lang);
            let (src, detected) = if source_lang.eq_ignore_ascii_case("auto") {
                let d = detect_source_lang_for_mymemory(&req.text, &dst);
                (d.clone(), Some(d))
            } else {
                (normalize_mymemory_lang(&source_lang), None)
            };
            let langpair = format!("{src}|{dst}");
            let resp = client
                .get("https://api.mymemory.translated.net/get")
                .timeout(req_timeout)
                .query(&[("q", req.text.as_str()), ("langpair", langpair.as_str())])
                .send()
                .await
                .map_err(|e| format!("MyMemory 请求失败: {e}"))?;
            let status = resp.status();
            if !status.is_success() {
                return Err(format!("MyMemory HTTP 错误 ({status})"));
            }
            let raw = crate::http::read_response_text_capped(resp, MAX_HTTP_RESPONSE_BYTES)
                .await
                .map_err(|e| format!("读取 MyMemory 响应失败: {e}"))?;
            let body: serde_json::Value =
                serde_json::from_str(&raw).map_err(|e| format!("解析 MyMemory 响应失败: {e}"))?;
            let api_status = body
                .get("responseStatus")
                .and_then(|v| v.as_i64().or_else(|| v.as_str()?.parse().ok()))
                .unwrap_or(200);
            if api_status != 200 {
                let detail = body
                    .get("responseDetails")
                    .and_then(|v| v.as_str())
                    .unwrap_or("未知错误");
                return Err(format!("MyMemory 翻译失败 ({api_status}): {detail}"));
            }
            let text = body
                .pointer("/responseData/translatedText")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "MyMemory 响应缺少 translatedText".to_string())?
                .to_string();
            (text, detected)
        }
        "openai" | "ollama" => {
            let raw_url = if provider == "ollama" && config.api_url.trim().is_empty() {
                "http://127.0.0.1:11434/v1/chat/completions"
            } else {
                config.api_url.as_str()
            };
            let api_url = resolve_openai_endpoint(raw_url);
            parse_http_url(&api_url).map_err(|e| format!("OpenAI {e}"))?;
            let model = if config.model.trim().is_empty() {
                if provider == "ollama" {
                    "qwen2.5:7b"
                } else {
                    "gpt-4o-mini"
                }
            } else {
                config.model.trim()
            };
            let src_hint = if source_lang.eq_ignore_ascii_case("auto") {
                "the detected source language".to_string()
            } else {
                source_lang.clone()
            };
            let system_prompt = format!(
                "You are a professional translator. Translate the user's text from {src_hint} into {target_lang}. Preserve line breaks, code blocks, and formatting. Output ONLY the translated text without explanations or surrounding quotes."
            );
            let mut body = serde_json::Map::new();
            body.insert("model".into(), serde_json::json!(model));
            if openai_model_supports_temperature(model) {
                body.insert("temperature".into(), serde_json::json!(0.2));
            }
            body.insert(
                "messages".into(),
                serde_json::json!([
                    { "role": "system", "content": system_prompt },
                    { "role": "user", "content": req.text }
                ]),
            );
            let payload = serde_json::Value::Object(body);

            let effective_key = resolve_translator_api_key_checked(
                &state,
                &provider,
                inline_key,
                has_config_override,
                effective_saved_url,
                &api_url,
            )?;
            let mut builder = client.post(&api_url).timeout(req_timeout).json(&payload);
            if !effective_key.is_empty() {
                builder = builder.bearer_auth(&effective_key);
            }
            let resp = builder
                .send()
                .await
                .map_err(|e| format!("OpenAI 兼容接口请求失败: {e}"))?;
            let status = resp.status();
            let raw = crate::http::read_response_text_capped(resp, MAX_HTTP_RESPONSE_BYTES)
                .await
                .map_err(|e| format!("读取响应失败: {e}"))?;
            if !status.is_success() {
                let snippet: String = raw.chars().take(300).collect();
                return Err(format!("OpenAI 接口错误 ({status}): {snippet}"));
            }
            let json: serde_json::Value =
                serde_json::from_str(&raw).map_err(|e| format!("解析 JSON 响应失败: {e}"))?;
            let text = json
                .pointer("/choices/0/message/content")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "响应中缺少 choices[0].message.content".to_string())?
                .trim()
                .to_string();
            (text, None)
        }
        "deepl" => {
            let (effective_key, api_url) = if let Some(raw_key) =
                inline_key.map(str::trim).filter(|s| !s.is_empty())
            {
                let ep = resolve_deepl_endpoint(&config.api_url, raw_key);
                parse_http_url(&ep).map_err(|e| format!("DeepL {e}"))?;
                (raw_key.to_string(), ep)
            } else {
                let raw_target = config.api_url.trim();
                let target_uses_default = is_deepl_default_url_hint(raw_target);
                if !target_uses_default {
                    parse_http_url(raw_target).map_err(|e| format!("DeepL {e}"))?;
                    if has_config_override {
                        let precheck_ok = if is_deepl_default_url_hint(effective_saved_url) {
                            let target_origin = normalized_url_origin(raw_target);
                            target_origin.is_some()
                                && (target_origin
                                    == normalized_url_origin("https://api-free.deepl.com/v2/translate")
                                    || target_origin
                                        == normalized_url_origin("https://api.deepl.com/v2/translate"))
                        } else {
                            match (
                                normalized_url_origin(effective_saved_url),
                                normalized_url_origin(raw_target),
                            ) {
                                (Some(a), Some(b)) => a == b,
                                _ => false,
                            }
                        };
                        if !precheck_ok {
                            return Err(TRANSLATOR_ORIGIN_MISMATCH_ERR.into());
                        }
                    }
                }
                let stored_key = resolve_translator_api_key(&state, "deepl", None);
                if stored_key.is_empty() {
                    return Err("DeepL 翻译需要配置 API Key".into());
                }
                let ep = resolve_deepl_endpoint(&config.api_url, &stored_key);
                parse_http_url(&ep).map_err(|e| format!("DeepL {e}"))?;
                if has_config_override
                    && !translator_origin_matches_saved("deepl", effective_saved_url, &ep, &stored_key)
                {
                    return Err(TRANSLATOR_ORIGIN_MISMATCH_ERR.into());
                }
                (stored_key, ep)
            };
            let mut body = serde_json::Map::new();
            body.insert("text".into(), serde_json::json!([req.text]));
            body.insert(
                "target_lang".into(),
                serde_json::json!(normalize_deepl_lang(&target_lang, true)),
            );
            if !source_lang.eq_ignore_ascii_case("auto") {
                body.insert(
                    "source_lang".into(),
                    serde_json::json!(normalize_deepl_lang(&source_lang, false)),
                );
            }
            let resp = client
                .post(&api_url)
                .timeout(req_timeout)
                .header(
                    "Authorization",
                    format!("DeepL-Auth-Key {effective_key}"),
                )
                .json(&serde_json::Value::Object(body))
                .send()
                .await
                .map_err(|e| format!("DeepL 请求失败: {e}"))?;
            let status = resp.status();
            let raw = crate::http::read_response_text_capped(resp, MAX_HTTP_RESPONSE_BYTES)
                .await
                .map_err(|e| format!("读取 DeepL 响应失败: {e}"))?;
            if !status.is_success() {
                let snippet: String = raw.chars().take(300).collect();
                return Err(format!("DeepL 接口错误 ({status}): {snippet}"));
            }
            let json: serde_json::Value =
                serde_json::from_str(&raw).map_err(|e| format!("解析 DeepL 响应失败: {e}"))?;
            let text = json
                .pointer("/translations/0/text")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "DeepL 响应缺少 translations[0].text".to_string())?
                .to_string();
            let detected = json
                .pointer("/translations/0/detected_source_language")
                .and_then(|v| v.as_str())
                .map(|s| s.to_ascii_lowercase());
            (text, detected)
        }
        "libretranslate" => {
            let raw_url = config.api_url.trim();
            let api_url = if raw_url.is_empty()
                || raw_url.contains("openai.com")
                || raw_url.contains("/chat/completions")
            {
                "https://libretranslate.com/translate"
            } else {
                raw_url
            };
            parse_http_url(api_url).map_err(|e| format!("LibreTranslate {e}"))?;
            let norm_libre = |code: &str| -> String {
                let c = code.trim().to_ascii_lowercase();
                if c.starts_with("zh") {
                    "zh".to_string()
                } else {
                    c
                }
            };
            let mut body = serde_json::Map::new();
            body.insert("q".into(), serde_json::json!(req.text));
            body.insert("source".into(), serde_json::json!(norm_libre(&source_lang)));
            body.insert("target".into(), serde_json::json!(norm_libre(&target_lang)));
            body.insert("format".into(), serde_json::json!("text"));
            let effective_key = resolve_translator_api_key_checked(
                &state,
                "libretranslate",
                inline_key,
                has_config_override,
                effective_saved_url,
                api_url,
            )?;
            if !effective_key.is_empty() {
                body.insert("api_key".into(), serde_json::json!(effective_key));
            }
            let resp = client
                .post(api_url)
                .timeout(req_timeout)
                .json(&serde_json::Value::Object(body))
                .send()
                .await
                .map_err(|e| format!("LibreTranslate 请求失败: {e}"))?;
            let status = resp.status();
            let raw = crate::http::read_response_text_capped(resp, MAX_HTTP_RESPONSE_BYTES)
                .await
                .map_err(|e| format!("读取 LibreTranslate 响应失败: {e}"))?;
            if !status.is_success() {
                let snippet: String = raw.chars().take(300).collect();
                return Err(format!("LibreTranslate 接口错误 ({status}): {snippet}"));
            }
            let json: serde_json::Value = serde_json::from_str(&raw)
                .map_err(|e| format!("解析 LibreTranslate 响应失败: {e}"))?;
            let text = json
                .get("translatedText")
                .and_then(|v| v.as_str())
                .ok_or_else(|| "LibreTranslate 响应缺少 translatedText".to_string())?
                .to_string();
            let detected = json
                .pointer("/detectedLanguage/language")
                .and_then(|v| v.as_str())
                .map(ToString::to_string);
            (text, detected)
        }
        other => return Err(format!("不支持的翻译服务商: {other}")),
    };

    let duration_ms = start.elapsed().as_millis() as u64;
    let provider_label = if provider.is_empty() {
        "mymemory".to_string()
    } else {
        provider
    };

    // Persist into translation_history (keep latest 200 entries).
    if let Ok(conn) = state.db.conn.lock() {
        let now = Utc::now().timestamp_millis();
        let id = uuid::Uuid::new_v4().to_string();
        let _ = conn.execute(
            "INSERT INTO translation_history
             (id, source_lang, target_lang, source_text, translated_text, provider, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                id,
                detected_lang.as_deref().unwrap_or(&source_lang),
                &target_lang,
                &req.text,
                &translated_text,
                &provider_label,
                now
            ],
        );
        let _ = conn.execute(
            "DELETE FROM translation_history
             WHERE id NOT IN (
                 SELECT id FROM translation_history ORDER BY created_at DESC LIMIT 200
             )",
            [],
        );
    }

    Ok(TranslateResult {
        translated_text,
        detected_lang,
        provider: provider_label,
        duration_ms,
    })
}

#[tauri::command]
pub fn list_translation_history(
    state: State<'_, AppState>,
    limit: Option<u32>,
) -> Result<Vec<TranslationHistoryItem>, String> {
    let cap = limit.unwrap_or(50).clamp(1, 200) as i64;
    let conn = state.db.read_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, source_lang, target_lang, source_text, translated_text, provider, created_at
             FROM translation_history
             ORDER BY created_at DESC
             LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![cap], |r| {
            Ok(TranslationHistoryItem {
                id: r.get(0)?,
                source_lang: r.get(1)?,
                target_lang: r.get(2)?,
                source_text: r.get(3)?,
                translated_text: r.get(4)?,
                provider: r.get(5)?,
                created_at: r.get(6)?,
            })
        })
        .map_err(|e| e.to_string())?;

    let mut items = Vec::new();
    for r in rows {
        items.push(r.map_err(|e| e.to_string())?);
    }
    Ok(items)
}

#[tauri::command]
pub fn clear_translation_history(state: State<'_, AppState>) -> Result<(), String> {
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM translation_history", [])
        .map_err(|e| format!("清空翻译历史失败: {e}"))?;
    Ok(())
}

// ── Keep Awake (#25) ────────────────────────────────────────────────────────

#[cfg(target_os = "windows")]
mod win_keep_awake {
    use std::sync::{mpsc, Mutex, OnceLock};

    const ES_CONTINUOUS: u32 = 0x8000_0000;
    const ES_SYSTEM_REQUIRED: u32 = 0x0000_0001;
    const ES_DISPLAY_REQUIRED: u32 = 0x0000_0002;

    #[link(name = "kernel32")]
    extern "system" {
        fn SetThreadExecutionState(es_flags: u32) -> u32;
    }

    enum Cmd {
        Enable {
            prevent_display: bool,
            reply: mpsc::SyncSender<Result<(), String>>,
        },
        Disable,
    }

    static WORKER_TX: OnceLock<Mutex<Option<mpsc::Sender<Cmd>>>> = OnceLock::new();

    fn get_or_spawn_tx() -> Result<mpsc::Sender<Cmd>, String> {
        let slot = WORKER_TX.get_or_init(|| Mutex::new(None));
        let mut guard = slot.lock().map_err(|e| e.to_string())?;
        if let Some(tx) = guard.as_ref() {
            return Ok(tx.clone());
        }
        let (tx, rx) = mpsc::channel::<Cmd>();
        std::thread::Builder::new()
            .name("doraemon-win-keep-awake".to_string())
            .spawn(move || {
                while let Ok(cmd) = rx.recv() {
                    match cmd {
                        Cmd::Enable {
                            prevent_display,
                            reply,
                        } => {
                            let flags = if prevent_display {
                                ES_CONTINUOUS | ES_SYSTEM_REQUIRED | ES_DISPLAY_REQUIRED
                            } else {
                                ES_CONTINUOUS | ES_SYSTEM_REQUIRED
                            };
                            let prev = unsafe { SetThreadExecutionState(flags) };
                            let res = if prev == 0 {
                                Err("调用 SetThreadExecutionState 启用防休眠失败".into())
                            } else {
                                Ok(())
                            };
                            let _ = reply.send(res);
                        }
                        Cmd::Disable => unsafe {
                            let _ = SetThreadExecutionState(ES_CONTINUOUS);
                        },
                    }
                }
                unsafe {
                    let _ = SetThreadExecutionState(ES_CONTINUOUS);
                }
            })
            .map_err(|e| format!("无法启动 Windows 防休眠线程: {e}"))?;
        *guard = Some(tx.clone());
        Ok(tx)
    }

    pub fn enable(prevent_display: bool) -> Result<(), String> {
        let tx = get_or_spawn_tx()?;
        let (reply_tx, reply_rx) = mpsc::sync_channel(1);
        tx.send(Cmd::Enable {
            prevent_display,
            reply: reply_tx,
        })
        .map_err(|_| "Windows 防休眠线程已关闭".to_string())?;
        reply_rx
            .recv()
            .map_err(|_| "Windows 防休眠线程响应超时".to_string())?
    }

    pub fn disable() {
        if let Some(slot) = WORKER_TX.get() {
            if let Ok(guard) = slot.lock() {
                if let Some(tx) = guard.as_ref() {
                    let _ = tx.send(Cmd::Disable);
                }
            }
        }
    }
}

fn keep_awake_to_status(ka: &KeepAwakeHandle) -> KeepAwakeStatus {
    KeepAwakeStatus {
        active: ka.active,
        prevent_display: ka.prevent_display,
        started_at: ka.started_at,
        expires_at: ka.expires_at,
        backend: ka.backend.clone(),
    }
}

fn cleanup_keep_awake_child(ka: &mut KeepAwakeHandle) {
    if let Some(mut child) = ka.child.take() {
        let _ = child.kill();
        let _ = child.wait();
    }
    #[cfg(target_os = "windows")]
    win_keep_awake::disable();
    ka.active = false;
    ka.started_at = None;
    ka.expires_at = None;
}

pub(crate) fn refresh_keep_awake_if_expired(ka: &mut KeepAwakeHandle) -> bool {
    if !ka.active {
        return false;
    }
    let child_exited = ka
        .child
        .as_mut()
        .and_then(|c| c.try_wait().ok())
        .flatten()
        .is_some();
    let time_expired = ka
        .expires_at
        .is_some_and(|exp| Utc::now().timestamp_millis() >= exp);

    if child_exited || time_expired {
        cleanup_keep_awake_child(ka);
        true
    } else {
        false
    }
}

fn start_keep_awake_backend(
    prevent_display: bool,
    duration_secs: Option<u64>,
) -> Result<(Option<std::process::Child>, &'static str), String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/bin/caffeinate");
        if prevent_display {
            cmd.args(["-d", "-i"]);
        } else {
            cmd.arg("-i");
        }
        if let Some(secs) = duration_secs {
            cmd.args(["-t", &secs.to_string()]);
        }
        let child = cmd
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动 caffeinate: {e}"))?;
        Ok((Some(child), "caffeinate"))
    }

    #[cfg(target_os = "windows")]
    {
        let _ = duration_secs;
        win_keep_awake::enable(prevent_display)?;
        Ok((None, "win32-execution-state"))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = prevent_display;
        let sleep_arg = duration_secs
            .map(|s| s.to_string())
            .unwrap_or_else(|| "infinity".to_string());
        let child = Command::new("systemd-inhibit")
            .args([
                "--what=idle:sleep",
                "--who=Doraemon",
                "--why=Keep Awake",
                "sleep",
                &sleep_arg,
            ])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法启动 systemd-inhibit（请确认系统已安装 systemd）: {e}"))?;
        Ok((Some(child), "systemd-inhibit"))
    }
}

const MAX_KEEP_AWAKE_MINUTES: u64 = 10_080;
type KeepAwakeOutcome = Result<(KeepAwakeStatus, Option<(u64, u64)>), (KeepAwakeStatus, String)>;
static KEEP_AWAKE_GEN: AtomicU64 = AtomicU64::new(0);
static KEEP_AWAKE_TIMER: OnceLock<Mutex<Option<tauri::async_runtime::JoinHandle<()>>>> =
    OnceLock::new();

pub fn abort_keep_awake_timer() {
    if let Some(slot) = KEEP_AWAKE_TIMER.get() {
        if let Ok(mut guard) = slot.lock() {
            if let Some(prev) = guard.take() {
                prev.abort();
            }
        }
    }
    #[cfg(target_os = "windows")]
    win_keep_awake::disable();
}

pub fn set_keep_awake_internal(
    app: &AppHandle,
    state: &AppState,
    enabled: bool,
    duration_minutes: Option<u64>,
    prevent_display: Option<bool>,
) -> Result<KeepAwakeStatus, String> {
    let session_gen = KEEP_AWAKE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    abort_keep_awake_timer();

    let outcome: KeepAwakeOutcome = {
        let mut ka = state
            .keep_awake
            .lock()
            .map_err(|e| format!("防休眠状态锁异常: {e}"))?;
        cleanup_keep_awake_child(&mut ka);

        if enabled {
            let prevent_disp = prevent_display.unwrap_or(true);
            let duration_secs = duration_minutes
                .filter(|&m| m > 0)
                .map(|m| m.min(MAX_KEEP_AWAKE_MINUTES).saturating_mul(60));
            match start_keep_awake_backend(prevent_disp, duration_secs) {
                Ok((child, backend)) => {
                    let now = Utc::now().timestamp_millis();
                    let expires_at =
                        duration_secs.map(|s| now.saturating_add((s as i64).saturating_mul(1000)));

                    ka.active = true;
                    ka.prevent_display = prevent_disp;
                    ka.started_at = Some(now);
                    ka.expires_at = expires_at;
                    ka.backend = backend.to_string();
                    ka.child = child;

                    let watch = duration_secs.map(|secs| (session_gen, secs));
                    Ok((keep_awake_to_status(&ka), watch))
                }
                Err(err) => Err((keep_awake_to_status(&ka), err)),
            }
        } else {
            if let Some(pd) = prevent_display {
                ka.prevent_display = pd;
            }
            Ok((keep_awake_to_status(&ka), None))
        }
    };

    let (status, watcher_args) = match outcome {
        Ok(pair) => pair,
        Err((inactive_status, err)) => {
            crate::tray::set_keep_awake_badge(app, false);
            let _ = app.emit("doraemon://keep-awake-changed", &inactive_status);
            return Err(err);
        }
    };

    crate::tray::set_keep_awake_badge(app, status.active);
    let _ = app.emit("doraemon://keep-awake-changed", &status);

    if let Some((expected_gen, secs)) = watcher_args {
        let app_handle = app.clone();
        let handle = tauri::async_runtime::spawn(async move {
            tokio::time::sleep(
                Duration::from_secs(secs).saturating_add(Duration::from_millis(200)),
            )
            .await;
            if KEEP_AWAKE_GEN.load(Ordering::SeqCst) != expected_gen {
                return;
            }
            let state = app_handle.state::<AppState>();
            let expired_status = {
                let Ok(mut ka) = state.keep_awake.lock() else {
                    return;
                };
                if ka.active && KEEP_AWAKE_GEN.load(Ordering::SeqCst) == expected_gen {
                    cleanup_keep_awake_child(&mut ka);
                    Some(keep_awake_to_status(&ka))
                } else {
                    None
                }
            };
            if let Some(st) = expired_status {
                crate::tray::set_keep_awake_badge(&app_handle, false);
                let _ = app_handle.emit("doraemon://keep-awake-changed", &st);
            }
        });
        let slot = KEEP_AWAKE_TIMER.get_or_init(|| Mutex::new(None));
        if let Ok(mut guard) = slot.lock() {
            if KEEP_AWAKE_GEN.load(Ordering::SeqCst) != expected_gen {
                handle.abort();
            } else if let Some(prev) = guard.replace(handle) {
                prev.abort();
            }
        }
    }

    Ok(status)
}

pub(crate) fn get_keep_awake_status_sync(state: &AppState) -> KeepAwakeStatus {
    match state.keep_awake.lock() {
        Ok(mut ka) => {
            refresh_keep_awake_if_expired(&mut ka);
            keep_awake_to_status(&ka)
        }
        Err(_) => keep_awake_to_status(&KeepAwakeHandle::default()),
    }
}

#[tauri::command]
pub async fn get_keep_awake_status(app: AppHandle) -> KeepAwakeStatus {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        get_keep_awake_status_sync(&state)
    })
    .await
    .unwrap_or_else(|_| keep_awake_to_status(&KeepAwakeHandle::default()))
}

#[tauri::command]
pub async fn set_keep_awake(
    app: AppHandle,
    enabled: bool,
    duration_minutes: Option<u64>,
    prevent_display: Option<bool>,
) -> Result<KeepAwakeStatus, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        set_keep_awake_internal(&app, &state, enabled, duration_minutes, prevent_display)
    })
    .await
    .map_err(|e| format!("切换防休眠任务异常: {e}"))?
}

// ── Pomodoro (#26) ──────────────────────────────────────────────────────────

fn get_pomodoro_stats_blocking(db: &Database) -> Result<PomodoroStats, String> {
    let conn = db.read_conn()?;
    let today = Local::now().date_naive();
    let today_str = today.format("%Y-%m-%d").to_string();

    let (today_count, today_minutes): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(duration_minutes), 0)
             FROM pomodoro_sessions
             WHERE day = ?1 AND LOWER(kind) NOT LIKE '%break%'",
            params![&today_str],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;

    let (total_count, total_minutes): (i64, i64) = conn
        .query_row(
            "SELECT COUNT(*), COALESCE(SUM(duration_minutes), 0)
             FROM pomodoro_sessions
             WHERE LOWER(kind) NOT LIKE '%break%'",
            [],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .map_err(|e| e.to_string())?;

    let start_day = (today - ChronoDuration::days(6))
        .format("%Y-%m-%d")
        .to_string();
    let mut day_map: HashMap<String, (u32, u32)> = HashMap::new();
    let mut stmt = conn
        .prepare(
            "SELECT day, COUNT(*), COALESCE(SUM(duration_minutes), 0)
             FROM pomodoro_sessions
             WHERE day >= ?1 AND LOWER(kind) NOT LIKE '%break%'
             GROUP BY day",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![start_day], |r| {
            let day: String = r.get(0)?;
            let count: i64 = r.get(1)?;
            let mins: i64 = r.get(2)?;
            Ok((day, count.max(0) as u32, mins.max(0) as u32))
        })
        .map_err(|e| e.to_string())?;
    for r in rows {
        let (day, count, mins) = r.map_err(|e| e.to_string())?;
        day_map.insert(day, (count, mins));
    }

    let mut recent_days = Vec::with_capacity(7);
    for offset in (0..7).rev() {
        let day_key = (today - ChronoDuration::days(offset))
            .format("%Y-%m-%d")
            .to_string();
        let (count, minutes) = day_map.get(&day_key).copied().unwrap_or((0, 0));
        recent_days.push(PomodoroDayStat {
            day: day_key,
            count,
            minutes,
        });
    }

    Ok(PomodoroStats {
        today_count: today_count.max(0) as u32,
        today_minutes: today_minutes.max(0) as u32,
        total_count: total_count.max(0) as u32,
        total_minutes: total_minutes.max(0) as u32,
        recent_days,
    })
}

#[tauri::command]
pub async fn get_pomodoro_stats(state: State<'_, AppState>) -> Result<PomodoroStats, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || get_pomodoro_stats_blocking(&db))
        .await
        .map_err(|e| format!("查询番茄钟统计任务异常: {e}"))?
}

#[tauri::command]
pub async fn record_pomodoro_session(
    state: State<'_, AppState>,
    kind: String,
    duration_minutes: u32,
) -> Result<PomodoroStats, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || {
        let clean_kind = if kind.trim().is_empty() {
            "focus".to_string()
        } else {
            kind.trim().to_string()
        };
        let day = Local::now().format("%Y-%m-%d").to_string();
        let now = Utc::now().timestamp_millis();
        let id = uuid::Uuid::new_v4().to_string();

        {
            let conn = db.conn.lock().map_err(|e| e.to_string())?;
            conn.execute(
                "INSERT INTO pomodoro_sessions (id, kind, duration_minutes, day, created_at)
                 VALUES (?1, ?2, ?3, ?4, ?5)",
                params![id, clean_kind, duration_minutes as i64, day, now],
            )
            .map_err(|e| format!("记录番茄钟失败: {e}"))?;
        }

        get_pomodoro_stats_blocking(&db)
    })
    .await
    .map_err(|e| format!("记录番茄钟任务异常: {e}"))?
}

#[tauri::command]
pub fn update_tray_status(app: AppHandle, title: Option<String>) {
    let cleaned = title.filter(|t| !t.trim().is_empty());
    crate::tray::set_pomodoro_title(&app, cleaned);
}

// ── Ports / Hosts / Network (#27) ───────────────────────────────────────────

fn split_host_port(endpoint: &str) -> Option<(String, u16)> {
    let trimmed = endpoint.trim();
    if trimmed.is_empty() || trimmed.contains("->") {
        return None;
    }
    let (raw_addr, raw_port) = trimmed.rsplit_once(':')?;
    let port: u16 = raw_port.parse().ok()?;
    let addr = raw_addr
        .trim_start_matches('[')
        .trim_end_matches(']')
        .to_string();
    Some((if addr.is_empty() { "*".into() } else { addr }, port))
}

fn finalize_ports(ports: Vec<PortInfo>) -> Vec<PortInfo> {
    let mut seen: HashSet<(String, String, u16, u32)> = HashSet::new();
    let mut unique = Vec::new();
    for p in ports {
        let key = (p.protocol.clone(), p.address.clone(), p.port, p.pid);
        if seen.insert(key) {
            unique.push(p);
        }
    }
    unique.sort_by(|a, b| {
        a.port
            .cmp(&b.port)
            .then_with(|| a.pid.cmp(&b.pid))
            .then_with(|| a.protocol.cmp(&b.protocol))
            .then_with(|| a.address.cmp(&b.address))
    });
    unique
}

/// Parses `lsof -nP -F pcLPun` field-oriented output into deduplicated listening `PortInfo` entries.
#[cfg(any(unix, test))]
pub(crate) fn parse_lsof_field_output(output: &str, default_protocol: &str) -> Vec<PortInfo> {
    let mut results = Vec::new();
    let mut cur_pid: u32 = 0;
    let mut cur_cmd = String::new();
    let mut cur_user = String::new();
    let mut cur_uid = String::new();
    let mut cur_proto = default_protocol.to_ascii_uppercase();

    for line in output.lines() {
        let mut chars = line.chars();
        let Some(tag) = chars.next() else {
            continue;
        };
        let val = chars.as_str();
        match tag {
            'p' => {
                cur_pid = val.parse().unwrap_or(0);
                cur_cmd.clear();
                cur_user.clear();
                cur_uid.clear();
                cur_proto = default_protocol.to_ascii_uppercase();
            }
            'c' => {
                cur_cmd = val.replace("\\x20", " ");
            }
            'L' => {
                cur_user = val.to_string();
            }
            'u' => {
                cur_uid = val.to_string();
            }
            'P' => {
                if !val.is_empty() {
                    cur_proto = val.to_ascii_uppercase();
                }
            }
            'n' => {
                if cur_pid == 0 {
                    continue;
                }
                if let Some((address, port)) = split_host_port(val) {
                    let user = if !cur_user.is_empty() {
                        cur_user.clone()
                    } else {
                        cur_uid.clone()
                    };
                    results.push(PortInfo {
                        protocol: cur_proto.clone(),
                        address,
                        port,
                        pid: cur_pid,
                        process_name: cur_cmd.clone(),
                        user,
                    });
                }
            }
            _ => {}
        }
    }

    finalize_ports(results)
}

#[cfg(any(target_os = "linux", test))]
fn nth_whitespace_col_tail(line: &str, col_idx: usize) -> &str {
    let mut rest = line.trim_start();
    for _ in 0..col_idx {
        let Some(ws) = rest.find(char::is_whitespace) else {
            return "";
        };
        rest = rest[ws..].trim_start();
    }
    rest
}

#[cfg(any(target_os = "linux", test))]
fn parse_ss_output(output: &str) -> Vec<PortInfo> {
    let mut results = Vec::new();
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().take(6).collect();
        if cols.len() < 5 {
            continue;
        }
        let proto = cols[0].to_ascii_uppercase();
        let local = cols[4];
        let Some((address, port)) = split_host_port(local) else {
            continue;
        };
        // Keep the full tail starting at column 6 so spaces inside quoted process names stay intact.
        let proc_col = nth_whitespace_col_tail(line, 6);
        let mut pid = 0u32;
        let mut name = String::new();
        if let Some(q1) = proc_col.find('"') {
            if let Some(q2) = proc_col[q1 + 1..].find('"') {
                name = proc_col[q1 + 1..q1 + 1 + q2].to_string();
            }
        }
        if let Some(pid_pos) = proc_col.find("pid=") {
            let digits: String = proc_col[pid_pos + 4..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            pid = digits.parse().unwrap_or(0);
        }
        results.push(PortInfo {
            protocol: proto,
            address,
            port,
            pid,
            process_name: name,
            user: String::new(),
        });
    }
    finalize_ports(results)
}

#[cfg(target_os = "windows")]
fn parse_windows_netstat(output: &str, pid_names: &HashMap<u32, String>) -> Vec<PortInfo> {
    let mut results = Vec::new();
    for line in output.lines() {
        let cols: Vec<&str> = line.split_whitespace().collect();
        if cols.len() < 4 {
            continue;
        }
        let proto = cols[0].to_ascii_uppercase();
        let (local, pid_str) = if proto == "TCP" && cols.len() >= 5 && cols[3].eq_ignore_ascii_case("LISTENING") {
            (cols[1], cols[4])
        } else if proto == "UDP" && cols.len() >= 4 {
            (cols[1], cols[3])
        } else {
            continue;
        };
        let Ok(pid) = pid_str.parse::<u32>() else {
            continue;
        };
        let Some((address, port)) = split_host_port(local) else {
            continue;
        };
        results.push(PortInfo {
            protocol: proto,
            address,
            port,
            pid,
            process_name: pid_names.get(&pid).cloned().unwrap_or_default(),
            user: String::new(),
        });
    }
    finalize_ports(results)
}

#[tauri::command]
pub async fn list_listening_ports() -> Result<Vec<PortInfo>, String> {
    tokio::task::spawn_blocking(list_listening_ports_blocking)
        .await
        .map_err(|e| format!("端口扫描任务异常: {e}"))?
}

fn list_listening_ports_blocking() -> Result<Vec<PortInfo>, String> {
    #[cfg(target_os = "macos")]
    {
        let (tcp_res, udp_res) = std::thread::scope(|s| {
            let tcp_handle = s.spawn(|| {
                let mut primary = Command::new("/usr/sbin/lsof");
                primary.args(["-iTCP", "-sTCP:LISTEN", "-nP", "-F", "pcLPun"]);
                run_command_bounded(primary, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES).or_else(
                    |_| {
                        let mut fallback = Command::new("lsof");
                        fallback.args(["-iTCP", "-sTCP:LISTEN", "-nP", "-F", "pcLPun"]);
                        run_command_bounded(fallback, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
                    },
                )
            });
            let udp_handle = s.spawn(|| {
                let mut primary = Command::new("/usr/sbin/lsof");
                primary.args(["-iUDP", "-nP", "-F", "pcLPun"]);
                run_command_bounded(primary, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES).or_else(
                    |_| {
                        let mut fallback = Command::new("lsof");
                        fallback.args(["-iUDP", "-nP", "-F", "pcLPun"]);
                        run_command_bounded(fallback, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
                    },
                )
            });
            (
                tcp_handle
                    .join()
                    .unwrap_or_else(|_| Err("TCP lsof 线程异常".into())),
                udp_handle
                    .join()
                    .unwrap_or_else(|_| Err("UDP lsof 线程异常".into())),
            )
        });

        let tcp_out = tcp_res.map_err(|e| format!("无法执行 lsof: {e}"))?;
        let mut all = parse_lsof_field_output(&String::from_utf8_lossy(&tcp_out.stdout), "TCP");

        if let Ok(udp_out) = udp_res {
            all.extend(parse_lsof_field_output(
                &String::from_utf8_lossy(&udp_out.stdout),
                "UDP",
            ));
        }

        Ok(finalize_ports(all))
    }

    #[cfg(target_os = "linux")]
    {
        let (tcp_res, udp_res) = std::thread::scope(|s| {
            let tcp_handle = s.spawn(|| {
                let mut cmd = Command::new("lsof");
                cmd.args(["-iTCP", "-sTCP:LISTEN", "-nP", "-F", "pcLPun"]);
                run_command_bounded(cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            });
            let udp_handle = s.spawn(|| {
                let mut cmd = Command::new("lsof");
                cmd.args(["-iUDP", "-nP", "-F", "pcLPun"]);
                run_command_bounded(cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            });
            (
                tcp_handle
                    .join()
                    .unwrap_or_else(|_| Err("TCP lsof 线程异常".into())),
                udp_handle
                    .join()
                    .unwrap_or_else(|_| Err("UDP lsof 线程异常".into())),
            )
        });
        if let Ok(tcp_out) = tcp_res {
            let mut all =
                parse_lsof_field_output(&String::from_utf8_lossy(&tcp_out.stdout), "TCP");
            if let Ok(udp_out) = udp_res {
                all.extend(parse_lsof_field_output(
                    &String::from_utf8_lossy(&udp_out.stdout),
                    "UDP",
                ));
            }
            return Ok(finalize_ports(all));
        }
        let mut ss_cmd = Command::new("ss");
        ss_cmd.args(["-tulpnH"]);
        let ss_out = run_command_bounded(ss_cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            .map_err(|e| format!("未找到 lsof 或 ss 命令: {e}"))?;
        Ok(parse_ss_output(&String::from_utf8_lossy(&ss_out.stdout)))
    }

    #[cfg(target_os = "windows")]
    {
        let mut pid_names = HashMap::new();
        let mut tl_cmd = crate::db::hidden_command("tasklist");
        tl_cmd.args(["/FO", "CSV", "/NH"]);
        if let Ok(tl) = run_command_bounded(tl_cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES) {
            for line in String::from_utf8_lossy(&tl.stdout).lines() {
                let mut parts = line.split("\",\"");
                if let (Some(name), Some(pid_raw)) = (parts.next(), parts.next()) {
                    let clean_name = name.trim_matches('"').to_string();
                    if let Ok(pid) = pid_raw.trim_matches('"').parse::<u32>() {
                        pid_names.insert(pid, clean_name);
                    }
                }
            }
        }
        let mut ns_cmd = crate::db::hidden_command("netstat");
        ns_cmd.args(["-ano"]);
        let out = run_command_bounded(ns_cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            .map_err(|e| format!("无法执行 netstat: {e}"))?;
        Ok(parse_windows_netstat(
            &String::from_utf8_lossy(&out.stdout),
            &pid_names,
        ))
    }
}

#[tauri::command]
pub async fn kill_process_by_pid(
    window: WebviewWindow,
    pid: u32,
    force: Option<bool>,
) -> Result<(), String> {
    crate::commands::system::ensure_main_window(&window)?;
    if pid > i32::MAX as u32 {
        return Err(format!("无效的进程 PID: {pid}"));
    }
    if pid == 0 || pid == 1 || (cfg!(target_os = "windows") && pid == 4) {
        return Err(format!("出于安全限制，禁止终止系统核心进程 PID {pid}"));
    }
    if pid == std::process::id() {
        return Err("禁止终止 Doraemon 自身进程".into());
    }
    let force_kill = force.unwrap_or(false);
    tokio::task::spawn_blocking(move || kill_process_by_pid_blocking(pid, force_kill))
        .await
        .map_err(|e| format!("终止进程任务异常: {e}"))?
}

fn kill_process_by_pid_blocking(pid: u32, force_kill: bool) -> Result<(), String> {

    #[cfg(unix)]
    {
        let sig = if force_kill { "-KILL" } else { "-TERM" };
        let pid_str = pid.to_string();
        let mut primary = Command::new("/bin/kill");
        primary.args([sig, &pid_str]);
        let output = run_command_bounded(primary, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            .or_else(|_| {
                let mut fb = Command::new("kill");
                fb.args([sig, &pid_str]);
                run_command_bounded(fb, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            })
            .map_err(|e| format!("无法执行 kill: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(if err.is_empty() {
                format!("终止进程 PID {pid} 失败（可能需要管理员权限）")
            } else {
                format!("终止进程 PID {pid} 失败: {err}")
            });
        }
        Ok(())
    }

    #[cfg(windows)]
    {
        let mut cmd = crate::db::hidden_command("taskkill");
        if force_kill {
            cmd.arg("/F");
        }
        cmd.args(["/PID", &pid.to_string()]);
        let output = run_command_bounded(cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            .map_err(|e| format!("无法执行 taskkill: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!("终止进程 PID {pid} 失败: {err}"));
        }
        Ok(())
    }
}

fn system_hosts_path() -> String {
    #[cfg(target_os = "windows")]
    {
        let root = std::env::var("SystemRoot")
            .ok()
            .map(|s| s.trim().trim_end_matches('\\').to_string())
            .filter(|s| !s.is_empty())
            .unwrap_or_else(|| r"C:\Windows".to_string());
        format!(r"{root}\System32\drivers\etc\hosts")
    }
    #[cfg(not(target_os = "windows"))]
    {
        "/etc/hosts".to_string()
    }
}

#[tauri::command]
pub async fn read_system_hosts(state: State<'_, AppState>) -> Result<HostsPayload, String> {
    let db = Arc::clone(&state.db);
    tokio::task::spawn_blocking(move || {
        let hosts_path_owned = system_hosts_path();
        let hosts_path = hosts_path_owned.as_str();
        let system_content =
            fs::read_to_string(hosts_path).map_err(|e| format!("读取 {hosts_path} 失败: {e}"))?;

        let conn = db.read_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, content, enabled, updated_at
                 FROM hosts_profiles
                 ORDER BY updated_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows = stmt
            .query_map([], |r| {
                let enabled: i64 = r.get(3)?;
                Ok(HostsProfile {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    content: r.get(2)?,
                    enabled: enabled != 0,
                    updated_at: r.get(4)?,
                })
            })
            .map_err(|e| e.to_string())?;

        let mut profiles = Vec::new();
        for r in rows {
            profiles.push(r.map_err(|e| e.to_string())?);
        }

        Ok(HostsPayload {
            hosts_path: hosts_path.to_string(),
            system_content,
            profiles,
        })
    })
    .await
    .map_err(|e| format!("读取系统 Hosts 任务异常: {e}"))?
}

#[tauri::command]
pub fn save_hosts_profile(
    window: WebviewWindow,
    state: State<'_, AppState>,
    input: HostsProfileInput,
) -> Result<HostsProfile, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("方案名称不能为空".into());
    }
    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(ToString::to_string)
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let now = Utc::now().timestamp_millis();

    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO hosts_profiles (id, name, content, enabled, updated_at)
         VALUES (?1, ?2, ?3, ?4, ?5)
         ON CONFLICT(id) DO UPDATE SET
            name = excluded.name,
            content = excluded.content,
            enabled = excluded.enabled,
            updated_at = excluded.updated_at",
        params![
            &id,
            &name,
            &input.content,
            if input.enabled { 1i64 } else { 0i64 },
            now
        ],
    )
    .map_err(|e| format!("保存 Hosts 方案失败: {e}"))?;

    Ok(HostsProfile {
        id,
        name,
        content: input.content,
        enabled: input.enabled,
        updated_at: now,
    })
}

#[tauri::command]
pub fn delete_hosts_profile(
    window: WebviewWindow,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    crate::commands::system::ensure_main_window(&window)?;
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM hosts_profiles WHERE id = ?1", params![id])
        .map_err(|e| format!("删除 Hosts 方案失败: {e}"))?;
    Ok(())
}

#[cfg(any(target_os = "macos", test))]
fn shell_single_quote(s: &str) -> String {
    format!("'{}'", s.replace('\'', "'\\''"))
}

#[cfg(any(target_os = "macos", test))]
fn applescript_escape(s: &str) -> String {
    s.replace('\\', "\\\\").replace('"', "\\\"")
}

#[cfg(unix)]
fn current_euid() -> u32 {
    extern "C" {
        fn geteuid() -> u32;
    }
    unsafe { geteuid() }
}

#[cfg(unix)]
fn ensure_private_hosts_temp_dir(uid: u32) -> Result<std::path::PathBuf, String> {
    use std::os::unix::fs::{DirBuilderExt, MetadataExt, PermissionsExt};

    let dir = std::env::temp_dir().join(format!("doraemon-hosts-{uid}"));
    match fs::symlink_metadata(&dir) {
        Ok(meta) => {
            if meta.file_type().is_symlink() || !meta.is_dir() {
                return Err("临时目录校验失败：检测到非目录或符号链接".into());
            }
            if meta.uid() != uid {
                return Err("临时目录属主校验失败，已拒绝写入".into());
            }
            if meta.permissions().mode() & 0o077 != 0 {
                fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                    .map_err(|e| format!("收紧临时目录权限失败: {e}"))?;
            }
        }
        Err(e) if e.kind() == ErrorKind::NotFound => {
            let mut builder = fs::DirBuilder::new();
            builder.mode(0o700);
            match builder.create(&dir) {
                Ok(()) => {}
                Err(err) if err.kind() == ErrorKind::AlreadyExists => {}
                Err(err) => return Err(format!("创建私有临时目录失败: {err}")),
            }
            let meta = fs::symlink_metadata(&dir)
                .map_err(|err| format!("校验私有临时目录失败: {err}"))?;
            if meta.file_type().is_symlink() || !meta.is_dir() || meta.uid() != uid {
                return Err("私有临时目录安全校验失败，已拒绝写入".into());
            }
            if meta.permissions().mode() & 0o077 != 0 {
                fs::set_permissions(&dir, fs::Permissions::from_mode(0o700))
                    .map_err(|err| format!("收紧临时目录权限失败: {err}"))?;
            }
        }
        Err(e) => return Err(format!("访问临时目录失败: {e}")),
    }
    Ok(dir)
}

#[cfg(unix)]
fn create_private_temp_hosts_file(dir: &Path, content: &[u8]) -> Result<std::path::PathBuf, String> {
    use std::io::Write;
    use std::os::unix::fs::OpenOptionsExt;

    let tmp_path = dir.join(format!("hosts-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o600)
        .open(&tmp_path)
        .map_err(|e| format!("创建临时 Hosts 文件失败: {e}"))?;
    if let Err(e) = file.write_all(content).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("写入临时 Hosts 文件失败: {e}"));
    }
    Ok(tmp_path)
}

#[cfg(not(unix))]
fn create_temp_hosts_file_windows(content: &[u8]) -> Result<std::path::PathBuf, String> {
    use std::io::Write;

    let tmp_path =
        std::env::temp_dir().join(format!("doraemon-hosts-{}.tmp", uuid::Uuid::new_v4()));
    let mut file = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .open(&tmp_path)
        .map_err(|e| format!("创建临时 Hosts 文件失败: {e}"))?;
    if let Err(e) = file.write_all(content).and_then(|_| file.sync_all()) {
        let _ = fs::remove_file(&tmp_path);
        return Err(format!("写入临时 Hosts 文件失败: {e}"));
    }
    Ok(tmp_path)
}

fn rotate_hosts_backups(hosts_path: &str, keep: usize) {
    let path = Path::new(hosts_path);
    let Some(parent) = path.parent() else {
        return;
    };
    let Some(base_name) = path.file_name().and_then(|n| n.to_str()) else {
        return;
    };
    let prefix = format!("{base_name}.doraemon.bak.");
    let Ok(rd) = fs::read_dir(parent) else {
        return;
    };
    let mut backups: Vec<(String, std::path::PathBuf)> = Vec::new();
    for entry in rd.flatten() {
        let name = entry.file_name().to_string_lossy().to_string();
        if name.starts_with(&prefix) {
            let p = entry.path();
            if fs::symlink_metadata(&p)
                .map(|m| m.is_file() && !m.file_type().is_symlink())
                .unwrap_or(false)
            {
                backups.push((name, p));
            }
        }
    }
    if backups.len() <= keep {
        return;
    }
    // Timestamp suffix (`%Y%m%d_%H%M%S_%3f`) sorts chronologically in lexicographical order.
    backups.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, old_path) in backups.into_iter().skip(keep) {
        let _ = fs::remove_file(old_path);
    }
}

/// Builds the elevated macOS `/bin/sh` script that rejects symlinks, verifies owner UID,
/// stages into a root-only `0600` file under `/private/etc`, checks SHA-256 on the staged
/// copy (closing the TOCTOU window), backs up `/etc/hosts`, rotates old backups (keeping 5),
/// and atomically swaps via `mv -f`.
#[cfg(any(target_os = "macos", test))]
fn build_macos_hosts_elevated_shell(
    hosts_path: &str,
    backup_path: &str,
    tmp_path: &str,
    expected_uid: u32,
    expected_sha256: &str,
) -> String {
    format!(
        "set -e; \
tmp={t}; hosts={h}; bak={b}; stage=\"\"; \
cleanup() {{ if [ -n \"$stage\" ]; then /bin/rm -f -- \"$stage\"; fi; }}; trap cleanup EXIT; umask 077; \
[ ! -L \"$tmp\" ] && [ -f \"$tmp\" ] || {{ echo 'temp hosts symlink/type check failed' >&2; exit 1; }}; \
uid=\"$(/usr/bin/stat -f %u \"$tmp\")\"; \
[ \"$uid\" = {u} ] || {{ echo 'temp hosts owner check failed' >&2; exit 1; }}; \
stage=\"$(/usr/bin/mktemp /private/etc/.hosts.doraemon.tmp.XXXXXX)\"; \
/bin/cp -- \"$tmp\" \"$stage\"; \
actual=\"$(/usr/bin/shasum -a 256 \"$stage\" | /usr/bin/awk '{{print $1}}')\"; \
[ \"$actual\" = {s} ] || {{ echo 'temp hosts sha256 check failed' >&2; exit 1; }}; \
/bin/chmod 644 \"$stage\"; \
/bin/cp -p -- \"$hosts\" \"$bak\"; \
/bin/mv -f -- \"$stage\" \"$hosts\"; \
trap - EXIT; \
/bin/ls -1t -- \"${{hosts}}.doraemon.bak.\"* 2>/dev/null | /usr/bin/tail -n +6 | while IFS= read -r old_bak; do [ -f \"$old_bak\" ] && [ ! -L \"$old_bak\" ] && /bin/rm -f -- \"$old_bak\"; done || true; \
/usr/bin/dscacheutil -flushcache 2>/dev/null || true; \
/usr/bin/killall -HUP mDNSResponder 2>/dev/null || true",
        t = shell_single_quote(tmp_path),
        h = shell_single_quote(hosts_path),
        b = shell_single_quote(backup_path),
        u = shell_single_quote(&expected_uid.to_string()),
        s = shell_single_quote(expected_sha256),
    )
}

/// Positional-argument `sh -c` script executed via `pkexec` on Linux:
/// `$1` = hosts_path, `$2` = backup_path, `$3` = tmp_path, `$4` = expected_uid, `$5` = expected_sha256.
#[cfg(any(target_os = "linux", test))]
const LINUX_HOSTS_ELEVATED_SCRIPT: &str = "\
set -e
hosts=\"$1\"
bak=\"$2\"
tmp=\"$3\"
expected_uid=\"$4\"
expected_sha=\"$5\"
stage=\"\"
cleanup() { if [ -n \"$stage\" ]; then rm -f -- \"$stage\"; fi; }
trap cleanup EXIT
umask 077
[ ! -L \"$tmp\" ] && [ -f \"$tmp\" ] || { echo 'temp hosts symlink/type check failed' >&2; exit 1; }
uid=\"$(stat -c %u \"$tmp\")\"
[ \"$uid\" = \"$expected_uid\" ] || { echo 'temp hosts owner check failed' >&2; exit 1; }
stage=\"$(mktemp /etc/.hosts.doraemon.tmp.XXXXXX)\"
cp -- \"$tmp\" \"$stage\"
actual=\"$(sha256sum \"$stage\" | awk '{print $1}')\"
[ \"$actual\" = \"$expected_sha\" ] || { echo 'temp hosts sha256 check failed' >&2; exit 1; }
chmod 644 \"$stage\"
cp -p -- \"$hosts\" \"$bak\"
mv -f -- \"$stage\" \"$hosts\"
trap - EXIT
ls -1t -- \"${hosts}.doraemon.bak.\"* 2>/dev/null | tail -n +6 | while IFS= read -r old_bak; do [ -f \"$old_bak\" ] && [ ! -L \"$old_bak\" ] && rm -f -- \"$old_bak\"; done || true";

#[cfg(unix)]
fn try_direct_atomic_hosts_write(
    hosts_path: &str,
    backup_path: &str,
    content: &[u8],
) -> std::io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{OpenOptionsExt, PermissionsExt};

    let parent = Path::new(hosts_path)
        .parent()
        .unwrap_or_else(|| Path::new("/etc"));
    let stage_path = parent.join(format!(".hosts.doraemon.tmp.{}", uuid::Uuid::new_v4()));
    let mut stage = fs::OpenOptions::new()
        .write(true)
        .create_new(true)
        .mode(0o644)
        .open(&stage_path)?;

    let res = (|| -> std::io::Result<()> {
        stage.write_all(content)?;
        stage.sync_all()?;
        drop(stage);
        let _ = fs::set_permissions(&stage_path, fs::Permissions::from_mode(0o644));
        fs::copy(hosts_path, backup_path)?;
        fs::rename(&stage_path, hosts_path)?;
        Ok(())
    })();

    if res.is_err() {
        let _ = fs::remove_file(&stage_path);
    }
    res
}

#[tauri::command]
pub async fn apply_system_hosts(window: WebviewWindow, content: String) -> Result<String, String> {
    crate::commands::system::ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || apply_system_hosts_blocking(&content))
        .await
        .map_err(|e| format!("应用 Hosts 任务异常: {e}"))?
}

fn apply_system_hosts_blocking(content: &str) -> Result<String, String> {
    const MAX_HOSTS_BYTES: usize = 2 * 1024 * 1024;
    if content.contains('\0') {
        return Err("Hosts 内容不能包含 NUL 字符".into());
    }
    if content.len() > MAX_HOSTS_BYTES {
        return Err("Hosts 内容超过 2MB 安全上限".into());
    }

    let hosts_path_owned = system_hosts_path();
    let hosts_path = hosts_path_owned.as_str();
    let ts = Local::now().format("%Y%m%d_%H%M%S_%3f");
    let backup_path = format!("{hosts_path}.doraemon.bak.{ts}");

    #[cfg(unix)]
    let caller_uid = current_euid();
    #[cfg(unix)]
    let expected_sha256 = hex::encode(Sha256::digest(content.as_bytes()));
    #[cfg(unix)]
    let tmp_path = {
        let private_dir = ensure_private_hosts_temp_dir(caller_uid)?;
        create_private_temp_hosts_file(&private_dir, content.as_bytes())?
    };
    #[cfg(not(unix))]
    let tmp_path = create_temp_hosts_file_windows(content.as_bytes())?;

    // Guarantee cleanup of the temporary file when exiting this command.
    struct Cleanup<'a>(&'a Path);
    impl Drop for Cleanup<'_> {
        fn drop(&mut self) {
            let _ = fs::remove_file(self.0);
        }
    }
    let _cleanup = Cleanup(&tmp_path);

    // Attempt direct backup + atomic write first (succeeds if process already has write permission).
    #[cfg(unix)]
    let direct_res = try_direct_atomic_hosts_write(hosts_path, &backup_path, content.as_bytes());
    #[cfg(not(unix))]
    let direct_res = fs::copy(hosts_path, &backup_path)
        .and_then(|_| fs::copy(&tmp_path, hosts_path))
        .map(|_| ());

    match direct_res {
        Ok(()) => {
            rotate_hosts_backups(hosts_path, HOSTS_BACKUP_KEEP_COUNT);
            #[cfg(target_os = "macos")]
            {
                let mut cmd = Command::new("/usr/bin/dscacheutil");
                cmd.arg("-flushcache");
                let _ = run_command_bounded(cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES);
            }
            #[cfg(target_os = "windows")]
            {
                let mut cmd = crate::db::hidden_command("ipconfig");
                cmd.arg("/flushdns");
                let _ = run_command_bounded(cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES);
            }
            return Ok(format!("已成功更新 {hosts_path}（备份: {backup_path}）"));
        }
        Err(e) if e.kind() == ErrorKind::PermissionDenied => {}
        Err(e) => {
            return Err(format!("写入 {hosts_path} 失败: {e}"));
        }
    }

    #[cfg(target_os = "macos")]
    {
        let tmp_str = tmp_path
            .to_str()
            .ok_or_else(|| "临时文件路径包含无效 UTF-8".to_string())?;
        // Only validated file paths, UID and SHA-256 are passed — never user content.
        let shell_cmd = build_macos_hosts_elevated_shell(
            hosts_path,
            &backup_path,
            tmp_str,
            caller_uid,
            &expected_sha256,
        );
        let script = format!(
            "do shell script \"{}\" with administrator privileges",
            applescript_escape(&shell_cmd)
        );
        let mut cmd = Command::new("/usr/bin/osascript");
        cmd.args(["-e", &script]);
        let output = run_command_bounded(cmd, CMD_ELEVATED_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            .map_err(|e| format!("无法调用管理员授权弹窗: {e}"))?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            if err.contains("User canceled") || err.contains("-128") {
                return Err("已取消管理员授权".into());
            }
            return Err(format!("管理员写入 Hosts 失败: {err}"));
        }
        Ok(format!("已成功更新 {hosts_path}（备份: {backup_path}）"))
    }

    #[cfg(target_os = "linux")]
    {
        let tmp_str = tmp_path
            .to_str()
            .ok_or_else(|| "临时文件路径包含无效 UTF-8".to_string())?;
        let uid_str = caller_uid.to_string();
        let mut cmd = Command::new("pkexec");
        cmd.args([
            "sh",
            "-c",
            LINUX_HOSTS_ELEVATED_SCRIPT,
            "--",
            hosts_path,
            &backup_path,
            tmp_str,
            &uid_str,
            &expected_sha256,
        ]);
        let output = run_command_bounded(cmd, CMD_ELEVATED_TIMEOUT, CMD_OUTPUT_CAP_BYTES)
            .map_err(|_| {
                format!("权限不足且未检测到 pkexec，请使用 sudo 手动备份并更新 {hosts_path}")
            })?;
        if !output.status.success() {
            let err = String::from_utf8_lossy(&output.stderr).trim().to_string();
            return Err(format!("提权写入 Hosts 失败: {err}"));
        }
        Ok(format!("已成功更新 {hosts_path}（备份: {backup_path}）"))
    }

    #[cfg(target_os = "windows")]
    {
        // shortcut: Windows hosts elevation instructs running as Administrator instead of invoking UAC ShellExecute; add runas helper when shipping Windows installer
        Err(format!(
            "写入 {hosts_path} 权限不足，请以管理员身份运行 Doraemon 后重试。"
        ))
    }
}

#[cfg(any(target_os = "macos", target_os = "linux", test))]
pub(crate) fn parse_ifconfig_output(output: &str) -> Vec<NetworkInterfaceInfo> {
    let mut interfaces: Vec<NetworkInterfaceInfo> = Vec::new();
    let mut current: Option<NetworkInterfaceInfo> = None;

    for line in output.lines() {
        if !line.is_empty() && !line.starts_with(char::is_whitespace) {
            if let Some(prev) = current.take() {
                if !prev.ipv4.is_empty() || !prev.ipv6.is_empty() {
                    interfaces.push(prev);
                }
            }
            let name = line
                .split(':')
                .next()
                .unwrap_or("")
                .split_whitespace()
                .next()
                .unwrap_or("")
                .to_string();
            if !name.is_empty() {
                current = Some(NetworkInterfaceInfo {
                    name,
                    ipv4: Vec::new(),
                    ipv6: Vec::new(),
                });
            }
            continue;
        }

        let Some(iface) = current.as_mut() else {
            continue;
        };
        let trimmed = line.trim_start();
        if let Some(rest) = trimmed.strip_prefix("inet ") {
            if let Some(token) = rest.split_whitespace().next() {
                let ip = token.trim_start_matches("addr:").to_string();
                if !ip.is_empty() && !iface.ipv4.contains(&ip) {
                    iface.ipv4.push(ip);
                }
            }
        } else if let Some(rest) = trimmed.strip_prefix("inet6 ") {
            if let Some(token) = rest.split_whitespace().next() {
                let ip = token
                    .trim_start_matches("addr:")
                    .split('%')
                    .next()
                    .unwrap_or("")
                    .split('/')
                    .next()
                    .unwrap_or("")
                    .to_string();
                if !ip.is_empty() && !iface.ipv6.contains(&ip) {
                    iface.ipv6.push(ip);
                }
            }
        }
    }

    if let Some(prev) = current {
        if !prev.ipv4.is_empty() || !prev.ipv6.is_empty() {
            interfaces.push(prev);
        }
    }

    interfaces
}

fn collect_local_network_info() -> NetworkInfo {
    let hostname = run_command_bounded(
        crate::db::hidden_command("hostname"),
        CMD_DEFAULT_TIMEOUT,
        CMD_OUTPUT_CAP_BYTES,
    )
    .ok()
    .filter(|o| o.status.success())
    .map(|o| String::from_utf8_lossy(&o.stdout).trim().to_string())
    .filter(|s| !s.is_empty())
    .unwrap_or_else(|| "unknown".to_string());

    #[cfg(target_os = "windows")]
    let (interfaces, dns_servers) = collect_windows_interfaces_and_dns();

    #[cfg(not(target_os = "windows"))]
    let (interfaces, dns_servers) = (collect_interfaces(), collect_dns_servers());

    NetworkInfo {
        hostname,
        interfaces,
        dns_servers,
        public_ip: None,
    }
}

#[cfg(target_os = "windows")]
fn collect_windows_interfaces_and_dns() -> (Vec<NetworkInterfaceInfo>, Vec<String>) {
    let mut cmd = crate::db::hidden_command("ipconfig");
    cmd.arg("/all");
    let Ok(o) = run_command_bounded(cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES) else {
        return (Vec::new(), Vec::new());
    };
    let text = String::from_utf8_lossy(&o.stdout);
    let mut list = Vec::new();
    let mut current: Option<NetworkInterfaceInfo> = None;
    let mut servers = Vec::new();
    let mut in_dns = false;

    for line in text.lines() {
        if !line.starts_with(char::is_whitespace) && line.trim_end().ends_with(':') {
            in_dns = false;
            if let Some(prev) = current.take() {
                if !prev.ipv4.is_empty() || !prev.ipv6.is_empty() {
                    list.push(prev);
                }
            }
            let name = line.trim().trim_end_matches(':').to_string();
            current = Some(NetworkInterfaceInfo {
                name,
                ipv4: Vec::new(),
                ipv6: Vec::new(),
            });
            continue;
        }

        if let Some((k, v)) = line.split_once(':') {
            let key = k.to_ascii_lowercase();
            // Matches both English ("DNS Servers") and localized Windows labels (e.g. "DNS 服务器").
            in_dns = key.contains("dns servers")
                || (key.contains("dns")
                    && v.trim()
                        .split('%')
                        .next()
                        .and_then(|s| s.parse::<std::net::IpAddr>().ok())
                        .is_some());
            if in_dns {
                if let Some(ip) = v.trim().split('%').next() {
                    push_unique_dns(&mut servers, ip);
                }
            }
            if let Some(iface) = current.as_mut() {
                let val = v.trim().split('(').next().unwrap_or("").trim();
                let val = val.split('%').next().unwrap_or("").trim();
                if !val.is_empty() {
                    if key.contains("ipv4") && !iface.ipv4.contains(&val.to_string()) {
                        iface.ipv4.push(val.to_string());
                    } else if key.contains("ipv6") && !iface.ipv6.contains(&val.to_string()) {
                        iface.ipv6.push(val.to_string());
                    }
                }
            }
        } else if in_dns && line.starts_with("   ") {
            let cand = line.trim().split('%').next().unwrap_or("");
            if cand.parse::<std::net::IpAddr>().is_ok() {
                push_unique_dns(&mut servers, cand);
            } else {
                in_dns = false;
            }
        } else {
            in_dns = false;
        }
    }

    if let Some(prev) = current {
        if !prev.ipv4.is_empty() || !prev.ipv6.is_empty() {
            list.push(prev);
        }
    }
    (list, servers)
}

#[cfg(not(target_os = "windows"))]
fn collect_interfaces() -> Vec<NetworkInterfaceInfo> {
    #[cfg(target_os = "macos")]
    {
        let out = run_command_bounded(
            Command::new("/sbin/ifconfig"),
            CMD_DEFAULT_TIMEOUT,
            CMD_OUTPUT_CAP_BYTES,
        )
        .or_else(|_| {
            run_command_bounded(
                Command::new("ifconfig"),
                CMD_DEFAULT_TIMEOUT,
                CMD_OUTPUT_CAP_BYTES,
            )
        });
        match out {
            Ok(o) => parse_ifconfig_output(&String::from_utf8_lossy(&o.stdout)),
            Err(_) => Vec::new(),
        }
    }

    #[cfg(target_os = "linux")]
    {
        let mut ip_cmd = Command::new("ip");
        ip_cmd.args(["-j", "addr"]);
        if let Ok(o) = run_command_bounded(ip_cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES) {
            if o.status.success() {
                if let Ok(arr) = serde_json::from_slice::<Vec<serde_json::Value>>(&o.stdout) {
                    let mut list = Vec::new();
                    for item in arr {
                        let name = item
                            .get("ifname")
                            .and_then(|v| v.as_str())
                            .unwrap_or("")
                            .to_string();
                        let mut ipv4 = Vec::new();
                        let mut ipv6 = Vec::new();
                        if let Some(addrs) = item.get("addr_info").and_then(|v| v.as_array()) {
                            for a in addrs {
                                let family = a.get("family").and_then(|v| v.as_str()).unwrap_or("");
                                let local = a.get("local").and_then(|v| v.as_str()).unwrap_or("");
                                if local.is_empty() {
                                    continue;
                                }
                                if family == "inet" {
                                    ipv4.push(local.to_string());
                                } else if family == "inet6" {
                                    ipv6.push(local.to_string());
                                }
                            }
                        }
                        if !name.is_empty() && (!ipv4.is_empty() || !ipv6.is_empty()) {
                            list.push(NetworkInterfaceInfo { name, ipv4, ipv6 });
                        }
                    }
                    return list;
                }
            }
        }
        run_command_bounded(
            Command::new("ifconfig"),
            CMD_DEFAULT_TIMEOUT,
            CMD_OUTPUT_CAP_BYTES,
        )
        .map(|o| parse_ifconfig_output(&String::from_utf8_lossy(&o.stdout)))
        .unwrap_or_default()
    }
}

fn push_unique_dns(servers: &mut Vec<String>, ip: &str) {
    let s = ip.trim();
    if !s.is_empty() && !servers.iter().any(|x| x == s) {
        servers.push(s.to_string());
    }
}

#[cfg(not(target_os = "windows"))]
fn collect_dns_servers() -> Vec<String> {
    let mut servers = Vec::new();

    if let Ok(resolv) = fs::read_to_string("/etc/resolv.conf") {
        for line in resolv.lines() {
            let trimmed = line.trim();
            if let Some(rest) = trimmed.strip_prefix("nameserver") {
                if let Some(ip) = rest.split_whitespace().next() {
                    push_unique_dns(&mut servers, ip);
                }
            }
        }
    }
    #[cfg(target_os = "macos")]
    if servers.is_empty() {
        let mut sc_cmd = Command::new("/usr/sbin/scutil");
        sc_cmd.arg("--dns");
        if let Ok(out) = run_command_bounded(sc_cmd, CMD_DEFAULT_TIMEOUT, CMD_OUTPUT_CAP_BYTES) {
            for line in String::from_utf8_lossy(&out.stdout).lines() {
                let trimmed = line.trim();
                if trimmed.starts_with("nameserver[") {
                    if let Some((_, ip)) = trimmed.split_once(':') {
                        push_unique_dns(&mut servers, ip);
                    }
                }
            }
        }
    }

    servers
}

#[tauri::command]
pub async fn get_network_info(fetch_public_ip: Option<bool>) -> Result<NetworkInfo, String> {
    let mut info = tokio::task::spawn_blocking(collect_local_network_info)
        .await
        .map_err(|e| format!("获取网络信息失败: {e}"))?;

    if fetch_public_ip == Some(true) {
        let client = crate::http::shared_http_client();
        if let Ok(resp) = client
            .get("https://api.ipify.org?format=text")
            .timeout(Duration::from_secs(5))
            .send()
            .await
        {
            if resp.status().is_success() {
                if let Ok(text) =
                    crate::http::read_response_text_capped(resp, MAX_HTTP_RESPONSE_BYTES).await
                {
                    let ip = text.trim();
                    if ip.parse::<std::net::IpAddr>().is_ok() {
                        info.public_ip = Some(ip.to_string());
                    }
                }
            }
        }
    }

    Ok(info)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_parse_lsof_field_output() {
        let sample = "\
p1234
cnode
Ljuanpk
u501
PTCP
n127.0.0.1:3000
PTCP
n127.0.0.1:3000
PTCP
n[::1]:1420
PTCP
n127.0.0.1:3000->127.0.0.1:54321
p42
cMy\\x20Server
u0
PTCP
n*:80
";
        let ports = parse_lsof_field_output(sample, "TCP");
        assert_eq!(ports.len(), 3);

        assert_eq!(ports[0].port, 80);
        assert_eq!(ports[0].pid, 42);
        assert_eq!(ports[0].address, "*");
        assert_eq!(ports[0].process_name, "My Server");
        assert_eq!(ports[0].user, "0");

        assert_eq!(ports[1].port, 1420);
        assert_eq!(ports[1].address, "::1");
        assert_eq!(ports[1].pid, 1234);
        assert_eq!(ports[1].user, "juanpk");

        assert_eq!(ports[2].port, 3000);
        assert_eq!(ports[2].address, "127.0.0.1");
        assert_eq!(ports[2].protocol, "TCP");
    }

    #[test]
    fn test_parse_ifconfig_output() {
        let sample = "\
lo0: flags=8049<UP,LOOPBACK,RUNNING,MULTICAST> mtu 16384
\tinet 127.0.0.1 netmask 0xff000000
\tinet6 ::1 prefixlen 128
\tinet6 fe80::1%lo0 prefixlen 64 scopeid 0x1
en0: flags=8863<UP,BROADCAST,SMART,RUNNING> mtu 1500
\tinet6 fe80::aabb:ccdd%en0 prefixlen 64 secured scopeid 0x6
\tinet 192.168.1.42 netmask 0xffffff00 broadcast 192.168.1.255
utun0: flags=8051<UP,POINTOPOINT,RUNNING> mtu 1380
";
        let ifaces = parse_ifconfig_output(sample);
        assert_eq!(ifaces.len(), 2);
        assert_eq!(ifaces[0].name, "lo0");
        assert_eq!(ifaces[0].ipv4, vec!["127.0.0.1"]);
        assert_eq!(ifaces[0].ipv6, vec!["::1", "fe80::1"]);
        assert_eq!(ifaces[1].name, "en0");
        assert_eq!(ifaces[1].ipv4, vec!["192.168.1.42"]);
        assert_eq!(ifaces[1].ipv6, vec!["fe80::aabb:ccdd"]);
    }

    #[test]
    fn test_detect_source_lang_for_mymemory() {
        assert_eq!(detect_source_lang_for_mymemory("你好世界", "en"), "zh-CN");
        assert_eq!(detect_source_lang_for_mymemory("Hello world", "zh-CN"), "en");
        assert_eq!(detect_source_lang_for_mymemory("こんにちは", "en"), "ja");
        assert_eq!(detect_source_lang_for_mymemory("안녕하세요", "en"), "ko");
        // Avoid identical src/dst pair
        assert_eq!(detect_source_lang_for_mymemory("Hello world", "en"), "zh-CN");
    }

    #[test]
    fn test_resolve_deepl_and_openai_endpoints() {
        assert_eq!(
            resolve_deepl_endpoint("", "abc-123:fx"),
            "https://api-free.deepl.com/v2/translate"
        );
        assert_eq!(
            resolve_deepl_endpoint("https://api.openai.com/v1/chat/completions", "abc-123:fx"),
            "https://api-free.deepl.com/v2/translate"
        );
        assert_eq!(
            resolve_deepl_endpoint("", "abc-123-pro"),
            "https://api.deepl.com/v2/translate"
        );
        assert_eq!(
            resolve_deepl_endpoint("https://proxy.example.com/v2/translate", "abc-123:fx"),
            "https://proxy.example.com/v2/translate"
        );

        assert_eq!(
            resolve_openai_endpoint(""),
            "https://api.openai.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_endpoint("http://localhost:11434/v1"),
            "http://localhost:11434/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_endpoint("https://api.deepseek.com/v1/"),
            "https://api.deepseek.com/v1/chat/completions"
        );
        assert_eq!(
            resolve_openai_endpoint("https://api.openai.com/v1/chat/completions"),
            "https://api.openai.com/v1/chat/completions"
        );

        assert!(openai_model_supports_temperature("gpt-4o-mini"));
        assert!(!openai_model_supports_temperature("o1-mini"));
        assert!(!openai_model_supports_temperature("O3"));
        assert!(!openai_model_supports_temperature("o4-mini"));
        assert!(!openai_model_supports_temperature("GPT-5-mini"));
    }

    #[test]
    fn test_translator_provider_allowlist_and_mask() {
        assert_eq!(normalize_keyed_translator_provider("OpenAI").unwrap(), "openai");
        assert_eq!(normalize_keyed_translator_provider(" deepl ").unwrap(), "deepl");
        assert_eq!(
            normalize_keyed_translator_provider("libretranslate").unwrap(),
            "libretranslate"
        );
        assert_eq!(normalize_keyed_translator_provider("ollama").unwrap(), "ollama");
        assert!(normalize_keyed_translator_provider("mymemory").is_err());
        assert!(normalize_keyed_translator_provider("").is_err());
        assert!(normalize_keyed_translator_provider("../evil").is_err());

        assert_eq!(translator_api_key_slot("openai"), "translator_api_key_openai");
        assert_eq!(mask_translator_api_key(""), "");
        assert_eq!(mask_translator_api_key("short"), "••••");
        assert_eq!(mask_translator_api_key("1234567890"), "••••");
        assert_eq!(mask_translator_api_key("sk-proj-abcdef1234"), "sk-p••••1234");
    }

    #[test]
    fn test_elevated_hosts_scripts_enforce_security_checks_and_quoting() {
        let sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let weird_tmp = "/tmp/doraemon's \"dir\" \\$(id)/hosts.tmp";
        let mac = build_macos_hosts_elevated_shell(
            "/etc/hosts",
            "/etc/hosts.doraemon.bak.20260101_000000_000",
            weird_tmp,
            501,
            sha,
        );
        assert!(mac.contains("[ ! -L \"$tmp\" ] && [ -f \"$tmp\" ]"));
        assert!(mac.contains("/usr/bin/stat -f %u \"$tmp\""));
        assert!(mac.contains("'501'"));
        assert!(mac.contains("stage=\"$(/usr/bin/mktemp /private/etc/.hosts.doraemon.tmp.XXXXXX)\""));
        assert!(mac.contains("/bin/cp -- \"$tmp\" \"$stage\""));
        assert!(mac.contains("/usr/bin/shasum -a 256 \"$stage\""));
        assert!(mac.contains(&format!("'{sha}'")));
        assert!(mac.contains("trap cleanup EXIT"));
        assert!(mac.contains("umask 077"));
        assert!(mac.contains("/bin/chmod 644 \"$stage\""));
        assert!(mac.contains("/bin/cp -p -- \"$hosts\" \"$bak\""));
        assert!(mac.contains("/bin/mv -f -- \"$stage\" \"$hosts\""));
        assert!(mac.contains("'/tmp/doraemon'\\''s \"dir\" \\$(id)/hosts.tmp'"));

        let escaped = applescript_escape(&mac);
        assert!(!escaped.contains(" \"dir\" "));
        assert!(escaped.contains("\\\"dir\\\""));
        assert!(escaped.contains("\\\\$(id)"));

        // Linux script checks
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("[ ! -L \"$tmp\" ] && [ -f \"$tmp\" ]"));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("stat -c %u \"$tmp\""));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("stage=\"$(mktemp /etc/.hosts.doraemon.tmp.XXXXXX)\""));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("cp -- \"$tmp\" \"$stage\""));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("sha256sum \"$stage\""));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("trap cleanup EXIT"));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("umask 077"));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("chmod 644 \"$stage\""));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("cp -p -- \"$hosts\" \"$bak\""));
        assert!(LINUX_HOSTS_ELEVATED_SCRIPT.contains("mv -f -- \"$stage\" \"$hosts\""));
    }

    #[cfg(unix)]
    #[test]
    fn test_private_hosts_temp_file_permissions() {
        use std::os::unix::fs::PermissionsExt;

        let uid = current_euid();
        let dir = ensure_private_hosts_temp_dir(uid).expect("create private temp dir");
        let dir_mode = fs::symlink_metadata(&dir).unwrap().permissions().mode() & 0o777;
        assert_eq!(dir_mode, 0o700);

        let file = create_private_temp_hosts_file(&dir, b"127.0.0.1 localhost\n")
            .expect("create private temp file");
        let file_mode = fs::symlink_metadata(&file).unwrap().permissions().mode() & 0o777;
        assert_eq!(file_mode, 0o600);
        assert_eq!(fs::read_to_string(&file).unwrap(), "127.0.0.1 localhost\n");
        let _ = fs::remove_file(&file);
    }

    #[test]
    fn test_parse_http_url_and_translator_origin_matching() {
        assert!(parse_http_url("https://api.openai.com/v1").is_ok());
        assert!(parse_http_url("http://127.0.0.1:11434/v1").is_ok());
        assert!(parse_http_url("https://").is_err());
        assert!(parse_http_url("http://user:pass@api.openai.com/v1").is_err());
        assert!(parse_http_url("https://token@api.openai.com/v1").is_err());
        assert!(parse_http_url("file:///etc/passwd").is_err());
        assert!(parse_http_url("javascript:alert(1)").is_err());

        assert_eq!(
            normalized_url_origin("https://API.OpenAI.com:443/v1"),
            normalized_url_origin("https://api.openai.com/v1/chat/completions")
        );
        assert_ne!(
            normalized_url_origin("https://api.openai.com/v1"),
            normalized_url_origin("https://api.openai.com:8443/v1")
        );

        assert!(translator_origin_matches_saved(
            "openai",
            "",
            "https://api.openai.com:443/v1/chat/completions",
            ""
        ));
        assert!(!translator_origin_matches_saved(
            "openai",
            "",
            "https://evil.example/v1/chat/completions",
            ""
        ));
        assert!(translator_origin_matches_saved(
            "openai",
            "https://proxy.example.com/v1",
            "https://proxy.example.com/v1/chat/completions",
            ""
        ));
        assert!(!translator_origin_matches_saved(
            "openai",
            "https://proxy.example.com/v1",
            "http://proxy.example.com/v1/chat/completions",
            ""
        ));
        assert!(translator_origin_matches_saved(
            "deepl",
            "",
            "https://api-free.deepl.com/v2/translate",
            "abc:fx"
        ));
        assert!(!translator_origin_matches_saved(
            "deepl",
            "",
            "https://evil.example/v2/translate",
            "abc:fx"
        ));
    }

    #[test]
    fn test_parse_ss_output_preserves_spaces_in_process_name() {
        let sample = "tcp LISTEN 0 128 127.0.0.1:8080 0.0.0.0:* users:((\"My  Web Server\",pid=4242,fd=7))\n";
        let ports = parse_ss_output(sample);
        assert_eq!(ports.len(), 1);
        assert_eq!(ports[0].port, 8080);
        assert_eq!(ports[0].pid, 4242);
        assert_eq!(ports[0].process_name, "My  Web Server");
    }
}
