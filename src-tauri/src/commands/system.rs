use crate::commands::capture::{
    capture_all_displays_with_frames, current_cursor_global_dip,
    inspect_ui_element_chain_cancellable, normalize_hex_color,
};
use crate::db::{command_exists, AppState, CaptureFrameEntry, CaptureSessionPhase};
use crate::models::{
    AppSettings, CaptureOverlayState, CaptureRect, CaptureSnapshot, ColorHistoryItem,
    HostsProfile, MenubarStatusSnapshot, PermissionStatus, PlatformInfo, SigningCertStatus,
    SnippetItem, StickyNote,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::{HashMap, HashSet};
#[cfg(not(target_os = "windows"))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicI64, AtomicU64, Ordering};
use std::sync::{Mutex, OnceLock};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder, WindowEvent};

pub(crate) fn ensure_main_window(window: &WebviewWindow) -> Result<(), String> {
    if window.label() != "main" {
        return Err("该操作仅限应用主页面".to_string());
    }
    Ok(())
}

const PALETTE_WIDTH: f64 = 680.0;
const PALETTE_HEIGHT: f64 = 460.0;
const PALETTE_EDGE_MARGIN: f64 = 12.0;
static LAST_PALETTE_SHOW_MS: AtomicI64 = AtomicI64::new(0);
#[cfg(target_os = "macos")]
static LAST_PALETTE_HIDE_MS: AtomicI64 = AtomicI64::new(0);
#[cfg(target_os = "macos")]
static PALETTE_TARGET_PID: AtomicI32 = AtomicI32::new(0);
static PALETTE_VISIBLE: AtomicBool = AtomicBool::new(false);

static LAST_CLIPBOARD_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static CLIPBOARD_SUPPRESS_BLUR_UNTIL_MS: AtomicI64 = AtomicI64::new(0);
static CLIPBOARD_TARGET_PID: AtomicI32 = AtomicI32::new(0);
static CLIPBOARD_OPEN_SEQ: AtomicU64 = AtomicU64::new(0);
static CLIPBOARD_VISIBLE: AtomicBool = AtomicBool::new(false);
static CLIPBOARD_PINNED: AtomicBool = AtomicBool::new(false);
static CLIPBOARD_EXPANDED: AtomicBool = AtomicBool::new(false);
static CLIPBOARD_PASTE_STACK_ACTIVE: AtomicBool = AtomicBool::new(false);
static LAST_CLIPBOARD_PAYLOAD: OnceLock<Mutex<Option<ClipboardWindowOpenedPayload>>> =
    OnceLock::new();
const CLIPBOARD_COMPACT_WIDTH: f64 = 460.0;
const CLIPBOARD_COMPACT_HEIGHT: f64 = 800.0;
const CLIPBOARD_EXPANDED_WIDTH: f64 = 680.0;
const CLIPBOARD_EXPANDED_HEIGHT: f64 = 800.0;
const CLIPBOARD_EDGE_MARGIN: f64 = 12.0;
static LAST_MENUBAR_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static LAST_MENUBAR_HIDE_MS: AtomicI64 = AtomicI64::new(0);
static MENUBAR_VISIBLE: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static MENUBAR_TARGET_PID: AtomicI32 = AtomicI32::new(0);
const MENUBAR_WIDTH: f64 = 340.0;
const MENUBAR_HEIGHT: f64 = 368.0;
const MENUBAR_BLUR_DEBOUNCE_MS: i64 = 240;
const MENUBAR_REOPEN_GUARD_MS: i64 = 180;
static CAPTURE_GEN: AtomicU64 = AtomicU64::new(0);
static CAPTURE_ACTIVE: AtomicBool = AtomicBool::new(false);
static CAPTURE_IN_FLIGHT: AtomicBool = AtomicBool::new(false);
static CAPTURE_SUSPENDED: AtomicBool = AtomicBool::new(false);
static CAPTURE_FOCUS_LABEL: std::sync::OnceLock<std::sync::Mutex<String>> =
    std::sync::OnceLock::new();
static CAPTURE_DESTROYING: AtomicBool = AtomicBool::new(false);
static AUX_DESTROYING: OnceLock<Mutex<HashSet<String>>> = OnceLock::new();
static AUX_IDLE_GEN: OnceLock<Mutex<HashMap<String, u64>>> = OnceLock::new();
static CAPTURE_POOL_GEN: AtomicU64 = AtomicU64::new(0);
static INSPECT_GEN: AtomicU64 = AtomicU64::new(0);
static INSPECT_SEM: std::sync::OnceLock<tokio::sync::Semaphore> = std::sync::OnceLock::new();
#[cfg(target_os = "macos")]
static CAPTURE_TARGET_PID: AtomicI32 = AtomicI32::new(0);
#[cfg(target_os = "macos")]
static CAPTURE_SUPPRESSED_MAIN: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static POPUP_SUPPRESSED_MAIN: AtomicBool = AtomicBool::new(false);
#[cfg(target_os = "macos")]
static POPUP_MAIN_RESTORE_GEN: AtomicU64 = AtomicU64::new(0);
#[cfg(any(target_os = "macos", test))]
const CAPTURE_LAUNCHER_HIDE_WINDOW_MS: i64 = 1500;
#[cfg(target_os = "macos")]
const CAPTURE_MAIN_REFOCUS_GUARD_MS: u64 = 150;
const PALETTE_BLUR_DEBOUNCE_MS: i64 = 300;
const OVERLAY_IDLE_TIMEOUT_SECS: u64 = 300;
const PALETTE_IDLE_TIMEOUT_SECS: u64 = 120;
const MENUBAR_IDLE_TIMEOUT_SECS: u64 = 120;
const CLIPBOARD_IDLE_TIMEOUT_SECS: u64 = 180;
const MAX_IMPORT_JSON_BYTES: usize = 10 * 1024 * 1024;
const MAX_SAVE_TEXT_FILE_BYTES: usize = 64 * 1024 * 1024;
const ALLOWED_TEXT_EXPORT_EXTENSIONS: &[&str] = &[
    "json", "svg", "txt", "md", "patch", "csv", "yaml", "yml", "toml", "ts", "css", "html", "xml",
    "ovpn", "log",
];
const SIGNING_CERT_NAME: &str = "DevDeck Code Signing";
const SIGNING_CERT_SHA1: &str = "C94602CFC24D7184971E86F563F701F9145435DF";
const SIGNING_CERT_VALID_FROM: &str = "2026-12-03";
const SIGNING_CERT_VALID_UNTIL: &str = "2036-11-30";
const SIGNING_CERT_FILENAME: &str = "DevDeck-Code-Signing.cer";
const SIGNING_CERT_BYTES: &[u8] = include_bytes!("../../../docs/DevDeck-Code-Signing.cer");
const ALLOWED_CERT_EXPORT_EXTENSIONS: &[&str] = &["cer", "crt", "der"];

#[cfg(target_os = "macos")]
fn record_external_frontmost_pid(slot: &AtomicI32) {
    let self_pid = std::process::id() as i32;
    let front = crate::commands::clipboard::macos_frontmost_pid();
    let valid = if front > 0 && front != self_pid {
        front
    } else {
        0
    };
    slot.store(valid, Ordering::SeqCst);
}

#[cfg(target_os = "macos")]
fn sync_main_window_focusable(app: &AppHandle) {
    let suppressed = CAPTURE_SUPPRESSED_MAIN.load(Ordering::SeqCst)
        || POPUP_SUPPRESSED_MAIN.load(Ordering::SeqCst);
    if let Some(main) = app.get_webview_window("main") {
        let _ = main.set_focusable(!suppressed);
    }
}

#[cfg(target_os = "macos")]
fn set_main_capture_focus_suppressed(app: &AppHandle, suppressed: bool) {
    let prev = CAPTURE_SUPPRESSED_MAIN.swap(suppressed, Ordering::SeqCst);
    if prev != suppressed {
        sync_main_window_focusable(app);
    }
}

/// Returns `true` when any transient popup or capture overlay is logically open or pending reveal.
pub fn has_any_active_popup_state() -> bool {
    CLIPBOARD_VISIBLE.load(Ordering::SeqCst)
        || PALETTE_VISIBLE.load(Ordering::SeqCst)
        || MENUBAR_VISIBLE.load(Ordering::SeqCst)
        || CAPTURE_ACTIVE.load(Ordering::SeqCst)
        || crate::commands::ai::is_ai_popup_visible()
        || crate::tray::is_ibar_visible()
}

/// Suppress `main` window focusability when a floating popup opens on another macOS Space
/// (especially a fullscreen Space), so AppKit cannot auto-promote `main` and swoosh Spaces.
pub fn suppress_main_focus_if_off_space(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        let Some(main) = app.get_webview_window("main") else {
            return;
        };
        if !main.is_visible().unwrap_or(false) {
            return;
        }
        if crate::window_reveal::is_window_on_active_space(&main) {
            return;
        }
        POPUP_MAIN_RESTORE_GEN.fetch_add(1, Ordering::SeqCst);
        if !POPUP_SUPPRESSED_MAIN.swap(true, Ordering::SeqCst) {
            sync_main_window_focusable(app);
        }
        // Arm a self-healing watcher so focusability can never remain stuck even if a build fails,
        // another transient popup outlives the first, or a window is destroyed without hiding.
        schedule_restore_main_focus_if_idle(app, 1000);
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

/// Restore `main` window focusability once transient floating popups have finished hiding.
/// Keeps re-checking while other transient popups (e.g. iBar or capture overlays) remain active
/// so focusability is always restored after the last popup closes.
pub fn schedule_restore_main_focus_if_idle(app: &AppHandle, delay_ms: u64) {
    #[cfg(target_os = "macos")]
    {
        if !POPUP_SUPPRESSED_MAIN.load(Ordering::SeqCst) {
            return;
        }
        let gen = POPUP_MAIN_RESTORE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
        let app_clone = app.clone();
        tauri::async_runtime::spawn(async move {
            let mut wait_ms = delay_ms;
            loop {
                tokio::time::sleep(Duration::from_millis(wait_ms)).await;
                if POPUP_MAIN_RESTORE_GEN.load(Ordering::SeqCst) != gen
                    || !POPUP_SUPPRESSED_MAIN.load(Ordering::SeqCst)
                {
                    return;
                }
                if has_any_active_popup_state()
                    || crate::window_reveal::has_any_active_transient_popup(&app_clone)
                {
                    wait_ms = 500;
                    continue;
                }
                if POPUP_MAIN_RESTORE_GEN.load(Ordering::SeqCst) != gen {
                    return;
                }
                if POPUP_SUPPRESSED_MAIN.swap(false, Ordering::SeqCst) {
                    sync_main_window_focusable(&app_clone);
                }
                return;
            }
        });
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (app, delay_ms);
    }
}

/// Immediately restore `main` focusability when the user switches back to the Space containing `main`.
pub fn maybe_restore_main_focus_on_space_change(app: &AppHandle) {
    #[cfg(target_os = "macos")]
    {
        if !POPUP_SUPPRESSED_MAIN.load(Ordering::SeqCst) {
            return;
        }
        let should_restore = match app.get_webview_window("main") {
            Some(main) => {
                !main.is_visible().unwrap_or(false)
                    || crate::window_reveal::is_window_on_active_space(&main)
                    || (!has_any_active_popup_state()
                        && !crate::window_reveal::has_any_active_transient_popup(app))
            }
            None => true,
        };
        if should_restore && POPUP_SUPPRESSED_MAIN.swap(false, Ordering::SeqCst) {
            sync_main_window_focusable(app);
        }
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = app;
    }
}

#[cfg(any(target_os = "macos", test))]
#[allow(clippy::too_many_arguments)]
fn resolve_capture_target_pid(
    capture_was_visible: bool,
    palette_was_visible: bool,
    menubar_was_visible: bool,
    clipboard_visible: bool,
    main_was_focused: bool,
    now_ms: i64,
    self_pid: i32,
    front_pid: i32,
    prev_capture_pid: i32,
    menubar_pid: i32,
    last_menubar_hide_ms: i64,
    palette_pid: i32,
    last_palette_hide_ms: i64,
    clipboard_pid: i32,
) -> i32 {
    let valid = |pid: i32| pid > 0 && pid != self_pid;
    if valid(front_pid) {
        return front_pid;
    }
    if capture_was_visible && valid(prev_capture_pid) {
        return prev_capture_pid;
    }
    let recent_menubar = menubar_was_visible
        || (!main_was_focused
            && last_menubar_hide_ms > 0
            && now_ms.saturating_sub(last_menubar_hide_ms) <= CAPTURE_LAUNCHER_HIDE_WINDOW_MS);
    if recent_menubar && valid(menubar_pid) {
        return menubar_pid;
    }
    let recent_palette = palette_was_visible
        || (!main_was_focused
            && last_palette_hide_ms > 0
            && now_ms.saturating_sub(last_palette_hide_ms) <= CAPTURE_LAUNCHER_HIDE_WINDOW_MS);
    if recent_palette && valid(palette_pid) {
        return palette_pid;
    }
    if clipboard_visible && !main_was_focused && valid(clipboard_pid) {
        return clipboard_pid;
    }
    0
}

pub(crate) fn is_capture_label(label: &str) -> bool {
    label == "capture" || label.starts_with("capture-")
}

fn format_url_origin(url: &tauri::Url) -> Option<String> {
    let scheme = url.scheme().to_ascii_lowercase();
    let host = url.host_str()?.to_ascii_lowercase();
    let default_port = matches!(
        (scheme.as_str(), url.port()),
        ("http", Some(80)) | ("https", Some(443)) | (_, None)
    );
    if default_port {
        Some(format!("{scheme}://{host}"))
    } else {
        Some(format!("{scheme}://{host}:{}", url.port()?))
    }
}

pub(crate) fn allowed_capture_origins(app: &AppHandle) -> Vec<String> {
    let mut origins = vec![
        "tauri://localhost".to_string(),
        "https://tauri.localhost".to_string(),
        "http://tauri.localhost".to_string(),
    ];
    if tauri::is_dev() {
        if let Some(dev_origin) = app
            .config()
            .build
            .dev_url
            .as_ref()
            .and_then(format_url_origin)
        {
            if !origins.contains(&dev_origin) {
                origins.push(dev_origin);
            }
        }
    }
    origins
}

pub(crate) fn is_allowed_capture_origin(app: &AppHandle, raw_origin: &str) -> bool {
    let normalized = raw_origin.trim().trim_end_matches('/').to_ascii_lowercase();
    if normalized.is_empty() {
        return false;
    }
    allowed_capture_origins(app)
        .iter()
        .any(|allowed| allowed == &normalized)
}

pub(crate) fn is_allowed_capture_navigation_url(app: &AppHandle, url: &tauri::Url) -> bool {
    let Some(origin) = format_url_origin(url) else {
        return false;
    };
    allowed_capture_origins(app)
        .iter()
        .any(|allowed| allowed == &origin)
}

/// Atomically allocates a new capture session generation in `Opening` phase under `capture_session` lock.
fn begin_capture_session_open(state: &AppState) -> u64 {
    let mut session = state
        .capture_session
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    session.gen = session.gen.saturating_add(1).max(1);
    let gen = session.gen;
    session.phase = CaptureSessionPhase::Opening;
    session.active = false;
    session.snapshots.clear();
    session.frames.clear();
    CAPTURE_ACTIVE.store(false, Ordering::SeqCst);
    CAPTURE_GEN.store(gen, Ordering::SeqCst);
    gen
}

/// Atomically commits snapshots + in-memory frame buffers only if `session.gen == expected_gen`
/// and the session is still in `Opening` phase.
fn commit_capture_session_open(
    state: &AppState,
    expected_gen: u64,
    snapshots: &[CaptureSnapshot],
    raw_frames: &HashMap<String, std::sync::Arc<Vec<u8>>>,
) -> bool {
    let mut session = state
        .capture_session
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    if session.gen != expected_gen || session.phase != CaptureSessionPhase::Opening {
        return false;
    }
    session.snapshots.clear();
    session.frames.clear();
    for (idx, snap) in snapshots.iter().enumerate() {
        let label = snap
            .display_label
            .clone()
            .unwrap_or_else(|| format!("capture-{idx}"));
        if let Some(key) = snap.frame_key.as_ref() {
            if let Some(bytes) = raw_frames.get(key) {
                session.frames.insert(
                    key.clone(),
                    CaptureFrameEntry {
                        owner_label: label.clone(),
                        gen: expected_gen,
                        bytes: std::sync::Arc::clone(bytes),
                    },
                );
            }
        }
        session.snapshots.insert(label, snap.clone());
    }
    session.last_capture = snapshots.first().cloned();
    session.phase = CaptureSessionPhase::Ready;
    session.active = true;
    CAPTURE_ACTIVE.store(true, Ordering::SeqCst);
    true
}

/// Atomically invalidates the active capture session, marks `Closed`, advances `gen`, and frees frame buffers.
fn close_capture_session_locked(state: &AppState) -> u64 {
    let mut session = state
        .capture_session
        .lock()
        .unwrap_or_else(|e| e.into_inner());
    session.gen = session.gen.saturating_add(1).max(1);
    let closed_gen = session.gen;
    session.phase = CaptureSessionPhase::Closed;
    session.active = false;
    session.snapshots.clear();
    session.frames.clear();
    session.last_capture = None;
    CAPTURE_ACTIVE.store(false, Ordering::SeqCst);
    CAPTURE_GEN.store(closed_gen, Ordering::SeqCst);
    closed_gen
}

/// Called from `AppState::shutdown()` to invalidate any in-flight capture and free frame RAM.
pub fn invalidate_capture_session_on_shutdown(state: &AppState) {
    CAPTURE_SUSPENDED.store(false, Ordering::SeqCst);
    let _ = close_capture_session_locked(state);
}

/// Returns true while the overlay pool is intentionally destroying stale/idle `capture-*` windows.
pub fn is_destroying_capture_pool() -> bool {
    CAPTURE_DESTROYING.load(Ordering::SeqCst)
        || AUX_DESTROYING
            .get()
            .and_then(|m| m.lock().ok())
            .is_some_and(|set| set.iter().any(|l| is_capture_label(l)))
}

/// Returns true while a given window label is being intentionally destroyed by the idle reclaimer.
pub fn is_destroying_window(label: &str) -> bool {
    AUX_DESTROYING
        .get()
        .and_then(|m| m.lock().ok())
        .is_some_and(|set| set.contains(label))
}

/// Clears the destroying marker once `WindowEvent::Destroyed` has been delivered.
pub fn mark_window_destroyed(label: &str) {
    if let Some(m) = AUX_DESTROYING.get() {
        if let Ok(mut set) = m.lock() {
            set.remove(label);
        }
    }
}

pub fn cancel_auxiliary_window_idle_destroy(label: &str) {
    let map = AUX_IDLE_GEN.get_or_init(|| Mutex::new(HashMap::new()));
    if let Ok(mut g) = map.lock() {
        let entry = g.entry(label.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1);
    }
    mark_window_destroyed(label);
}

pub fn destroy_auxiliary_window_now(app: &AppHandle, label: &str) {
    crate::window_reveal::cancel_reveal(label);
    let Some(win) = app.get_webview_window(label) else {
        return;
    };
    let set = AUX_DESTROYING.get_or_init(|| Mutex::new(HashSet::new()));
    if let Ok(mut g) = set.lock() {
        g.insert(label.to_string());
    }
    let label_owned = label.to_string();
    let app_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(w) = app_main.get_webview_window(&label_owned) {
            if w.destroy().is_err() {
                let _ = w.close();
            }
        } else {
            mark_window_destroyed(&label_owned);
        }
    });
    let _ = win;
}

pub fn schedule_auxiliary_window_idle_destroy(app: &AppHandle, label: &str, timeout_secs: u64) {
    if timeout_secs == 0 {
        return;
    }
    let gen = {
        let map = AUX_IDLE_GEN.get_or_init(|| Mutex::new(HashMap::new()));
        let Ok(mut g) = map.lock() else {
            return;
        };
        let entry = g.entry(label.to_string()).or_insert(0);
        *entry = entry.wrapping_add(1);
        *entry
    };
    let app_clone = app.clone();
    let label_owned = label.to_string();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(timeout_secs)).await;
        let still_current = AUX_IDLE_GEN
            .get()
            .and_then(|m| m.lock().ok())
            .and_then(|g| g.get(&label_owned).copied())
            == Some(gen);
        if !still_current {
            return;
        }
        let app_main = app_clone.clone();
        let label_main = label_owned.clone();
        let _ = app_clone.run_on_main_thread(move || {
            let still_current_main = AUX_IDLE_GEN
                .get()
                .and_then(|m| m.lock().ok())
                .and_then(|g| g.get(&label_main).copied())
                == Some(gen);
            if !still_current_main {
                return;
            }
            let Some(win) = app_main.get_webview_window(&label_main) else {
                return;
            };
            if win.is_visible().unwrap_or(false) {
                return;
            }
            if let Ok(mut g) = AUX_DESTROYING.get_or_init(|| Mutex::new(HashSet::new())).lock() {
                g.insert(label_main.clone());
            }
            if win.destroy().is_err() {
                let _ = win.close();
            }
        });
    });
}

fn destroy_capture_windows(
    app: &AppHandle,
    labels: &[String],
    expected_pool_gen: Option<u64>,
) {
    if labels.is_empty() {
        return;
    }
    let labels_owned: Vec<String> = labels.to_vec();
    let app_main = app.clone();
    let _ = app.run_on_main_thread(move || {
        if let Some(pool_gen) = expected_pool_gen {
            if CAPTURE_POOL_GEN.load(Ordering::SeqCst) != pool_gen
                || CAPTURE_ACTIVE.load(Ordering::SeqCst)
            {
                return;
            }
        }

        let active_snapshot_labels: HashSet<String> = if expected_pool_gen.is_none() {
            app_main
                .state::<AppState>()
                .capture_session
                .lock()
                .map(|s| s.snapshots.keys().cloned().collect())
                .unwrap_or_default()
        } else {
            HashSet::new()
        };

        let mut verified: Vec<(String, WebviewWindow)> = Vec::new();
        for label in &labels_owned {
            if expected_pool_gen.is_none() && active_snapshot_labels.contains(label) {
                continue;
            }
            let Some(win) = app_main.get_webview_window(label) else {
                mark_window_destroyed(label);
                continue;
            };
            if expected_pool_gen.is_some() && win.is_visible().unwrap_or(false) {
                continue;
            }
            verified.push((label.clone(), win));
        }
        if verified.is_empty() {
            return;
        }

        if let Some(pool_gen) = expected_pool_gen {
            if CAPTURE_POOL_GEN.load(Ordering::SeqCst) != pool_gen
                || CAPTURE_ACTIVE.load(Ordering::SeqCst)
            {
                return;
            }
        }

        if let Ok(mut g) = AUX_DESTROYING.get_or_init(|| Mutex::new(HashSet::new())).lock() {
            for (label, _) in &verified {
                g.insert(label.clone());
            }
        }
        CAPTURE_DESTROYING.store(true, Ordering::SeqCst);
        for (label, win) in verified {
            crate::window_reveal::cancel_reveal(&label);
            if win.destroy().is_err() && win.close().is_err() {
                mark_window_destroyed(&label);
            }
        }
        CAPTURE_DESTROYING.store(false, Ordering::SeqCst);
    });
}

#[cfg(target_os = "macos")]
extern "C" {
    fn doraemon_capture_configure_window(
        ns_win_ptr: *mut std::ffi::c_void,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
    );
    fn doraemon_capture_show_window(
        ns_win_ptr: *mut std::ffi::c_void,
        x: f64,
        y: f64,
        w: f64,
        h: f64,
        make_key: bool,
    );
    fn doraemon_capture_hide_window(ns_win_ptr: *mut std::ffi::c_void);
    fn doraemon_capture_start_cursor_monitor(cb: extern "C" fn(f64, f64));
    fn doraemon_capture_stop_cursor_monitor();
    fn doraemon_capture_begin_activity() -> *mut std::ffi::c_void;
    fn doraemon_capture_end_activity(token: *mut std::ffi::c_void);
}

#[cfg(target_os = "macos")]
struct CaptureActivityGuard(*mut std::ffi::c_void);
#[cfg(target_os = "macos")]
unsafe impl Send for CaptureActivityGuard {}
#[cfg(target_os = "macos")]
unsafe impl Sync for CaptureActivityGuard {}
#[cfg(target_os = "macos")]
impl CaptureActivityGuard {
    fn begin() -> Self {
        Self(unsafe { doraemon_capture_begin_activity() })
    }
}
#[cfg(target_os = "macos")]
impl Drop for CaptureActivityGuard {
    fn drop(&mut self) {
        if !self.0.is_null() {
            unsafe { doraemon_capture_end_activity(self.0) };
            self.0 = std::ptr::null_mut();
        }
    }
}

#[cfg(target_os = "macos")]
static CAPTURE_MONITOR_APP: OnceLock<Mutex<Option<AppHandle>>> = OnceLock::new();
#[cfg(target_os = "macos")]
static CAPTURE_LAST_CURSOR_LABEL: OnceLock<Mutex<String>> = OnceLock::new();

#[cfg(target_os = "macos")]
#[derive(Clone, Serialize)]
struct CaptureCursorMovePayload {
    x: f64,
    y: f64,
}

#[cfg(target_os = "macos")]
extern "C" fn on_mac_capture_global_cursor(global_x: f64, global_y: f64) {
    if !CAPTURE_ACTIVE.load(Ordering::SeqCst) || CAPTURE_SUSPENDED.load(Ordering::SeqCst) {
        return;
    }
    let Some(app) = CAPTURE_MONITOR_APP
        .get()
        .and_then(|m| m.try_lock().ok())
        .and_then(|g| g.clone())
    else {
        return;
    };
    let state = app.state::<AppState>();
    let target = state
        .capture_session
        .try_lock()
        .ok()
        .and_then(|session| {
            if !session.active {
                return None;
            }
            session.snapshots.iter().find_map(|(label, snap)| {
                let inside = snap.display_width > 0.0
                    && snap.display_height > 0.0
                    && global_x >= snap.display_x
                    && global_x < snap.display_x + snap.display_width
                    && global_y >= snap.display_y
                    && global_y < snap.display_y + snap.display_height;
                inside.then(|| {
                    (
                        label.clone(),
                        (global_x - snap.display_x).clamp(0.0, snap.display_width),
                        (global_y - snap.display_y).clamp(0.0, snap.display_height),
                    )
                })
            })
        });
    let Some((label, local_x, local_y)) = target else {
        return;
    };
    let prev_label = CAPTURE_LAST_CURSOR_LABEL
        .get_or_init(|| Mutex::new(String::new()))
        .try_lock()
        .ok()
        .and_then(|mut guard| {
            if *guard != label {
                let prev = std::mem::replace(&mut *guard, label.clone());
                (!prev.is_empty()).then_some(prev)
            } else {
                None
            }
        });
    if let Some(prev) = prev_label {
        let _ = app.emit_to(&prev, "doraemon://capture-cursor-leave", ());
    }
    let _ = app.emit_to(
        &label,
        "doraemon://capture-cursor-move",
        CaptureCursorMovePayload {
            x: local_x,
            y: local_y,
        },
    );
}

#[cfg(target_os = "macos")]
type DisplayBounds = (f64, f64, f64, f64);

#[cfg(target_os = "macos")]
fn capture_snapshot_bounds(app: &AppHandle, label: &str) -> Option<DisplayBounds> {
    let state = app.state::<AppState>();
    let session = state.capture_session.lock().ok()?;
    let snap = session.snapshots.get(label)?;
    (snap.display_width > 0.0 && snap.display_height > 0.0).then_some((
        snap.display_x,
        snap.display_y,
        snap.display_width,
        snap.display_height,
    ))
}

/// Configure a macOS capture overlay `NSWindow` with `NSWindowAnimationBehaviorNone`,
/// `NSScreenSaverWindowLevel` (1000), full-space collection behavior, and exact display bounds.
/// Must be called on the macOS main thread.
#[cfg(target_os = "macos")]
fn configure_mac_capture_window_on_main(
    win: &tauri::WebviewWindow,
    bounds: Option<DisplayBounds>,
) {
    let Ok(ns_win) = win.ns_window() else {
        return;
    };
    if ns_win.is_null() {
        return;
    }
    let (x, y, w, h) = bounds.unwrap_or((0.0, 0.0, 0.0, 0.0));
    unsafe {
        doraemon_capture_configure_window(ns_win, x, y, w, h);
    }
}

/// Reveal a macOS capture overlay `NSWindow` with zero animation. Only the display under the
/// cursor requests app activation, key-window status, and `WKWebView` firstResponder.
/// Must be called on the macOS main thread.
#[cfg(target_os = "macos")]
fn show_mac_capture_window_on_main(
    win: &tauri::WebviewWindow,
    bounds: Option<DisplayBounds>,
    make_key: bool,
) {
    let Ok(ns_win) = win.ns_window() else {
        return;
    };
    if ns_win.is_null() {
        return;
    }
    let (x, y, w, h) = bounds.unwrap_or((0.0, 0.0, 0.0, 0.0));
    unsafe {
        doraemon_capture_show_window(ns_win, x, y, w, h, make_key);
    }
}

/// Hide a macOS capture overlay `NSWindow` immediately without AppKit orderOut animation.
/// Must be called on the macOS main thread.
#[cfg(target_os = "macos")]
fn hide_mac_capture_window_on_main(win: &tauri::WebviewWindow) {
    let Ok(ns_win) = win.ns_window() else {
        return;
    };
    if ns_win.is_null() {
        return;
    }
    unsafe {
        doraemon_capture_hide_window(ns_win);
    }
}

#[cfg(target_os = "macos")]
fn start_mac_capture_cursor_monitor_on_main(app: &AppHandle) {
    if let Ok(mut guard) = CAPTURE_MONITOR_APP
        .get_or_init(|| Mutex::new(None))
        .lock()
    {
        *guard = Some(app.clone());
    }
    unsafe {
        doraemon_capture_start_cursor_monitor(on_mac_capture_global_cursor);
    }
}

#[cfg(target_os = "macos")]
fn stop_mac_capture_cursor_monitor_on_main() {
    unsafe {
        doraemon_capture_stop_cursor_monitor();
    }
    if let Some(m) = CAPTURE_LAST_CURSOR_LABEL.get() {
        if let Ok(mut guard) = m.lock() {
            guard.clear();
        }
    }
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct CaptureClearedPayload {
    capture_gen: u64,
}

/// Hide all pooled capture overlays, optionally return activation to the app focused prior to
/// capture (without promoting `main` on macOS), drop cached snapshots & in-memory frames, and
/// schedule automatic pool destruction after 5 minutes of inactivity.
pub fn hide_all_capture_windows_internal(app: &AppHandle, restore_focus: bool) {
    let state = app.state::<AppState>();
    CAPTURE_SUSPENDED.store(false, Ordering::SeqCst);
    INSPECT_GEN.fetch_add(1, Ordering::SeqCst);
    let closed_gen = close_capture_session_locked(&state);
    let pool_gen = CAPTURE_POOL_GEN.fetch_add(1, Ordering::SeqCst) + 1;

    #[cfg(target_os = "macos")]
    {
        let app_main = app.clone();
        let _ = app.run_on_main_thread(move || {
            if CAPTURE_GEN.load(Ordering::SeqCst) != closed_gen
                || CAPTURE_POOL_GEN.load(Ordering::SeqCst) != pool_gen
            {
                return;
            }
            stop_mac_capture_cursor_monitor_on_main();
            let target_pid = CAPTURE_TARGET_PID.swap(0, Ordering::SeqCst);
            for (label, win) in app_main.webview_windows() {
                if is_capture_label(&label) {
                    crate::window_reveal::cancel_reveal(&label);
                    hide_mac_capture_window_on_main(&win);
                }
            }
            if restore_focus {
                if target_pid > 0 && target_pid as u32 != std::process::id() {
                    let _ = crate::commands::clipboard::macos_activate_pid(target_pid);
                }
            } else {
                set_main_capture_focus_suppressed(&app_main, false);
            }
        });
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = restore_focus;
        for (label, win) in app.webview_windows() {
            if is_capture_label(&label) && CAPTURE_GEN.load(Ordering::SeqCst) == closed_gen {
                crate::window_reveal::cancel_reveal(&label);
                let _ = win.hide();
            }
        }
    }

    let _ = app.emit(
        "doraemon://capture-cleared",
        CaptureClearedPayload {
            capture_gen: closed_gen,
        },
    );
    schedule_restore_main_focus_if_idle(app, 160);
    crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);

    let app_for_timer = app.clone();
    tauri::async_runtime::spawn(async move {
        #[cfg(target_os = "macos")]
        if restore_focus && CAPTURE_SUPPRESSED_MAIN.load(Ordering::SeqCst) {
            tokio::time::sleep(Duration::from_millis(CAPTURE_MAIN_REFOCUS_GUARD_MS)).await;
            if CAPTURE_POOL_GEN.load(Ordering::SeqCst) == pool_gen {
                set_main_capture_focus_suppressed(&app_for_timer, false);
            }
        }
        tokio::time::sleep(Duration::from_secs(OVERLAY_IDLE_TIMEOUT_SECS)).await;
        if CAPTURE_POOL_GEN.load(Ordering::SeqCst) != pool_gen
            || CAPTURE_ACTIVE.load(Ordering::SeqCst)
        {
            return;
        }
        let candidate_labels: Vec<String> = app_for_timer
            .webview_windows()
            .into_keys()
            .filter(|label| is_capture_label(label))
            .collect();
        destroy_capture_windows(&app_for_timer, &candidate_labels, Some(pool_gen));
    });
}

#[cfg(target_os = "macos")]
#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXIsProcessTrusted() -> u8;
}

#[cfg(target_os = "macos")]
#[link(name = "CoreGraphics", kind = "framework")]
extern "C" {
    fn CGPreflightScreenCaptureAccess() -> bool;
    fn CGPreflightListenEventAccess() -> bool;
}

#[cfg(target_os = "macos")]
fn probe_macos_accessibility() -> bool {
    unsafe { AXIsProcessTrusted() != 0 }
}

#[cfg(target_os = "macos")]
fn probe_macos_screen_recording() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
}

#[cfg(target_os = "macos")]
fn probe_macos_input_monitoring() -> bool {
    unsafe { CGPreflightListenEventAccess() }
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
struct AppDataBackup {
    #[serde(default)]
    version: Option<u32>,
    #[serde(default)]
    exported_at: Option<i64>,
    #[serde(default)]
    settings: Option<AppSettings>,
    #[serde(default)]
    snippets: Option<Vec<SnippetItem>>,
    #[serde(default)]
    sticky_notes: Option<Vec<StickyNote>>,
    #[serde(default)]
    color_history: Option<Vec<ColorHistoryItem>>,
    #[serde(default)]
    hosts_profiles: Option<Vec<HostsProfile>>,
}

fn sanitize_settings(mut settings: AppSettings) -> AppSettings {
    if !matches!(settings.theme.as_str(), "system" | "light" | "dark") {
        settings.theme = "system".to_string();
    }
    settings.clipboard_max_items = settings.clipboard_max_items.clamp(20, 5000);
    settings.clipboard_poll_ms = settings.clipboard_poll_ms.clamp(250, 10_000);
    settings.clipboard_ignored_apps = settings
        .clipboard_ignored_apps
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    if !matches!(settings.menubar.icon_style.as_str(), "template" | "color") {
        settings.menubar.icon_style = "template".to_string();
    }
    if !matches!(
        settings.menubar.left_click_action.as_str(),
        "popover" | "menu" | "main"
    ) {
        settings.menubar.left_click_action = "popover".to_string();
    }
    if !matches!(settings.menubar.title_mode.as_str(), "compact" | "icon_only") {
        settings.menubar.title_mode = "compact".to_string();
    }
    if !settings.menubar.enabled {
        // Guard against hiding both menu bar icon and Dock icon simultaneously.
        settings.menubar.hide_dock_icon = false;
    }
    if !settings.menubar.hidden_bar_enabled {
        settings.menubar.hidden_bar_collapsed = false;
    }
    if !matches!(settings.menubar.hidden_bar_mode.as_str(), "subbar" | "inline") {
        settings.menubar.hidden_bar_mode = "subbar".to_string();
    }
    if !matches!(settings.menubar.hidden_bar_subbar_shape.as_str(), "pill" | "card") {
        settings.menubar.hidden_bar_subbar_shape = "pill".to_string();
    }
    if !matches!(
        settings.menubar.hidden_bar_trigger_style.as_str(),
        "chevron" | "dots" | "slash" | "caret"
    ) {
        settings.menubar.hidden_bar_trigger_style = "chevron".to_string();
    }
    settings.menubar.hidden_bar_auto_collapse_secs =
        settings.menubar.hidden_bar_auto_collapse_secs.min(120);
    if settings.sync.listen_port < 1024 {
        settings.sync.listen_port = 39421;
    }
    settings.sync.device_name = settings.sync.device_name.trim().to_string();
    settings.sync.trash_retention_days = settings.sync.trash_retention_days.clamp(1, 365);
    settings.sync.trash_max_mb = settings.sync.trash_max_mb.clamp(64, 51_200);
    settings.sync.mass_delete_guard_count = settings.sync.mass_delete_guard_count.clamp(1, 100_000);
    if !settings.sync.mass_delete_guard_ratio.is_finite() {
        settings.sync.mass_delete_guard_ratio = 0.5;
    }
    settings.sync.mass_delete_guard_ratio = settings.sync.mass_delete_guard_ratio.clamp(0.05, 1.0);
    settings.ai.base_url = settings.ai.base_url.trim().to_string();
    if settings.ai.base_url.is_empty() {
        settings.ai.base_url = "https://api.openai.com/v1".to_string();
    }
    settings.ai.model = settings.ai.model.trim().to_string();
    settings.ai.selection_min_chars = settings.ai.selection_min_chars.clamp(1, 50);
    if !matches!(settings.ai.selection_app_mode.as_str(), "blacklist" | "whitelist") {
        settings.ai.selection_app_mode = "blacklist".to_string();
    }
    settings.ai.selection_ignored_apps = settings
        .ai
        .selection_ignored_apps
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    settings.ai.selection_allowed_apps = settings
        .ai
        .selection_allowed_apps
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    // Translator API keys live in per-provider secure storage (`translator_api_key_<provider>`),
    // never inside `app_settings` JSON, events, or backups.
    settings.translator.api_key.clear();
    settings
}

pub fn get_or_create_main_window(app: &AppHandle, visible: bool) -> Result<WebviewWindow, String> {
    if let Some(win) = app.get_webview_window("main") {
        return Ok(win);
    }
    let theme = app.state::<AppState>().db.load_settings().theme;
    let mut builder = WebviewWindowBuilder::new(app, "main", WebviewUrl::App("index.html".into()))
        .title("Doraemon")
        .inner_size(1220.0, 780.0)
        .min_inner_size(900.0, 600.0)
        .center()
        .visible(visible)
        .resizable(true)
        .disable_drag_drop_handler();
    #[cfg(target_os = "macos")]
    {
        builder = builder
            .title_bar_style(tauri::TitleBarStyle::Overlay)
            .hidden_title(true);
    }
    let win = builder
        .build()
        .map_err(|e| format!("创建主窗口失败: {e}"))?;
    crate::apply_main_window_theme(&win, &theme);
    Ok(win)
}

pub fn show_main_window_internal(app: &AppHandle, tool_id: Option<String>) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        CAPTURE_TARGET_PID.store(0, Ordering::SeqCst);
        MENUBAR_TARGET_PID.store(0, Ordering::SeqCst);
        PALETTE_TARGET_PID.store(0, Ordering::SeqCst);
        POPUP_MAIN_RESTORE_GEN.fetch_add(1, Ordering::SeqCst);
        CAPTURE_SUPPRESSED_MAIN.store(false, Ordering::SeqCst);
        POPUP_SUPPRESSED_MAIN.store(false, Ordering::SeqCst);
        sync_main_window_focusable(app);
        crate::tray::clear_macos_fullscreen_overlay_now(app);
    }
    let win = get_or_create_main_window(app, true)?;
    let _ = win.unminimize();
    win.show().map_err(|e| format!("显示主窗口失败: {e}"))?;
    app.state::<AppState>()
        .main_window_visible
        .store(true, Ordering::Relaxed);
    let cfg = app.state::<AppState>().db.load_settings().menubar;
    crate::tray::sync_macos_activation_policy(app, &cfg);
    win.set_focus()
        .map_err(|e| format!("聚焦主窗口失败: {e}"))?;

    if let Some(tid) = tool_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let _ = app.emit("doraemon://navigate", tid.to_string());
    }
    Ok(())
}

pub fn compute_palette_panel_bounds(
    wx: f64,
    wy: f64,
    ww: f64,
    wh: f64,
) -> (f64, f64, f64, f64) {
    let width = PALETTE_WIDTH.min((ww - PALETTE_EDGE_MARGIN * 2.0).max(1.0));
    let height = PALETTE_HEIGHT.min((wh - PALETTE_EDGE_MARGIN * 2.0).max(1.0));
    let x = (wx + (ww - width) / 2.0).round();
    let y = (wy + (wh - height) / 2.0).round();
    (x, y, width, height)
}

fn resolve_palette_window_bounds(app: &AppHandle) -> Option<crate::window_reveal::WindowBounds> {
    resolve_clipboard_work_area(app, None)
        .map(|(wx, wy, ww, wh)| compute_palette_panel_bounds(wx, wy, ww, wh))
}

pub fn hide_palette_window_with_focus(app: &AppHandle, restore_focus: bool) {
    let had_pending = crate::window_reveal::cancel_reveal("palette");
    let was_visible = PALETTE_VISIBLE.swap(false, Ordering::SeqCst);
    let mut window_was_visible = false;
    if let Some(win) = app.get_webview_window("palette") {
        if win.is_visible().unwrap_or(false) {
            window_was_visible = true;
            #[cfg(target_os = "macos")]
            LAST_PALETTE_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
            crate::window_reveal::hide_transparent_window(&win);
        } else if was_visible && !had_pending {
            #[cfg(target_os = "macos")]
            LAST_PALETTE_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
        }
    }
    schedule_auxiliary_window_idle_destroy(app, "palette", PALETTE_IDLE_TIMEOUT_SECS);
    #[cfg(target_os = "macos")]
    if restore_focus && (was_visible || window_was_visible) && !had_pending {
        let pid = PALETTE_TARGET_PID.load(Ordering::SeqCst);
        if pid > 0 && pid as u32 != std::process::id() {
            let _ = crate::commands::clipboard::macos_activate_pid(pid);
        }
    }
    #[cfg(not(target_os = "macos"))]
    let _ = (restore_focus, window_was_visible);
    schedule_restore_main_focus_if_idle(app, 160);
    crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);
}

pub fn hide_palette_window_internal(app: &AppHandle) {
    hide_palette_window_with_focus(app, false);
}

fn arm_palette_window_reveal(app: &AppHandle, bounds: Option<crate::window_reveal::WindowBounds>) {
    crate::window_reveal::arm_reveal(
        app,
        "palette",
        None,
        crate::window_reveal::DEFAULT_REVEAL_FALLBACK_MS,
        Box::new(move |_app_main, win, _from_fallback| {
            let now_ms = chrono::Utc::now().timestamp_millis();
            LAST_PALETTE_SHOW_MS.store(now_ms, Ordering::SeqCst);
            if bounds.is_none() {
                let _ = win.center();
            }
            crate::window_reveal::show_transparent_window_on_main(
                win,
                crate::window_reveal::TransparentWindowStyle::POPUP_ACTIVE,
                bounds,
            );
            PALETTE_VISIBLE.store(true, Ordering::SeqCst);
        }),
    );
}

pub fn toggle_palette_window_internal(app: &AppHandle) -> Result<(), String> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let has_pending = crate::window_reveal::has_pending_reveal("palette");

    if let Some(win) = app.get_webview_window("palette") {
        if has_pending
            || PALETTE_VISIBLE.load(Ordering::SeqCst)
            || win.is_visible().unwrap_or(false)
        {
            hide_palette_window_with_focus(app, !has_pending);
            return Ok(());
        }
        cancel_auxiliary_window_idle_destroy("palette");
        #[cfg(target_os = "macos")]
        record_external_frontmost_pid(&PALETTE_TARGET_PID);
        LAST_PALETTE_SHOW_MS.store(now_ms, Ordering::SeqCst);
        let bounds = resolve_palette_window_bounds(app);
        let anchor = bounds.map(|(x, y, w, h)| (x + w * 0.5, y + h * 0.5));
        let _ = crate::tray::prepare_macos_fullscreen_overlay(app, anchor, false);
        suppress_main_focus_if_off_space(app);
        if crate::window_reveal::is_webview_ready("palette") {
            crate::window_reveal::cancel_reveal("palette");
            PALETTE_VISIBLE.store(true, Ordering::SeqCst);
            let win_main = win.clone();
            let _ = app.run_on_main_thread(move || {
                if !PALETTE_VISIBLE.load(Ordering::SeqCst) {
                    return;
                }
                LAST_PALETTE_SHOW_MS
                    .store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
                if bounds.is_none() {
                    let _ = win_main.center();
                }
                crate::window_reveal::show_transparent_window_on_main(
                    &win_main,
                    crate::window_reveal::TransparentWindowStyle::POPUP_ACTIVE,
                    bounds,
                );
            });
        } else {
            arm_palette_window_reveal(app, bounds);
        }
        return Ok(());
    }

    cancel_auxiliary_window_idle_destroy("palette");
    #[cfg(target_os = "macos")]
    record_external_frontmost_pid(&PALETTE_TARGET_PID);
    LAST_PALETTE_SHOW_MS.store(now_ms, Ordering::SeqCst);
    PALETTE_VISIBLE.store(false, Ordering::SeqCst);

    let bounds = resolve_palette_window_bounds(app);
    let anchor = bounds.map(|(x, y, w, h)| (x + w * 0.5, y + h * 0.5));
    let _ = crate::tray::prepare_macos_fullscreen_overlay(app, anchor, false);
    suppress_main_focus_if_off_space(app);

    // Defer reveal until PaletteWindow commits its first transparent frame to avoid a cold-start black box flash.
    arm_palette_window_reveal(app, bounds);

    let (init_x, init_y, init_w, init_h) = bounds.unwrap_or((0.0, 0.0, PALETTE_WIDTH, PALETTE_HEIGHT));
    let mut builder = WebviewWindowBuilder::new(
        app,
        "palette",
        WebviewUrl::App("index.html?window=palette".into()),
    )
    .title("Doraemon 命令面板")
    .inner_size(init_w, init_h)
    .decorations(false)
    .transparent(true)
    .initialization_script(crate::window_reveal::TRANSPARENT_INIT_SCRIPT)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .accept_first_mouse(true)
    .visible(false)
    .focused(false);

    if bounds.is_some() {
        builder = builder.position(init_x, init_y);
    } else {
        builder = builder.center();
    }

    let win = builder.build().map_err(|e| {
        crate::window_reveal::cancel_reveal("palette");
        schedule_restore_main_focus_if_idle(app, 160);
        crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);
        format!("创建命令面板窗口失败: {e}")
    })?;

    crate::window_reveal::configure_transparent_window(
        &win,
        crate::window_reveal::TransparentWindowStyle::POPUP_ACTIVE,
        bounds,
    );

    let app_for_events = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            PALETTE_VISIBLE.store(false, Ordering::SeqCst);
            schedule_restore_main_focus_if_idle(&app_for_events, 160);
            crate::tray::schedule_macos_fullscreen_overlay_release_check(&app_for_events, 450);
        }
        WindowEvent::Focused(false) => {
            if !PALETTE_VISIBLE.load(Ordering::SeqCst) {
                return;
            }
            // Debounce transient macOS blur events fired immediately after creating/showing a frameless window.
            let now = chrono::Utc::now().timestamp_millis();
            if now - LAST_PALETTE_SHOW_MS.load(Ordering::SeqCst) > PALETTE_BLUR_DEBOUNCE_MS {
                hide_palette_window_internal(&app_for_events);
            }
        }
        _ => {}
    });

    Ok(())
}

/// Reveal and activate the clipboard window on the main thread with transparent attributes applied atomically.
fn show_clipboard_window_now(
    win: &tauri::WebviewWindow,
    bounds: Option<crate::window_reveal::WindowBounds>,
) {
    if bounds.is_none() {
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
            CLIPBOARD_COMPACT_WIDTH,
            CLIPBOARD_COMPACT_HEIGHT,
        )));
        let _ = win.center();
    }
    crate::window_reveal::show_transparent_window_on_main(
        win,
        crate::window_reveal::TransparentWindowStyle::POPUP_ACTIVE,
        bounds,
    );
}

pub fn compute_clipboard_panel_bounds(
    wx: f64,
    wy: f64,
    ww: f64,
    wh: f64,
    expanded: bool,
) -> (f64, f64, f64, f64) {
    let target_w = if expanded {
        CLIPBOARD_EXPANDED_WIDTH
    } else {
        CLIPBOARD_COMPACT_WIDTH
    };
    let target_h = if expanded {
        CLIPBOARD_EXPANDED_HEIGHT
    } else {
        CLIPBOARD_COMPACT_HEIGHT
    };
    let width = target_w.min((ww - CLIPBOARD_EDGE_MARGIN * 2.0).max(1.0));
    let height = target_h.min((wh - CLIPBOARD_EDGE_MARGIN * 2.0).max(1.0));
    let x = (wx + (ww - width) / 2.0).round();
    let y = (wy + (wh - height) / 2.0).round();
    (x, y, width, height)
}

fn resolve_clipboard_work_area(app: &AppHandle, anchor: Option<(f64, f64)>) -> Option<(f64, f64, f64, f64)> {
    let pt = anchor.or_else(current_cursor_global_dip).unwrap_or((0.0, 0.0));
    if let Some(area) = crate::commands::clipboard::macos_display_work_area(pt.0, pt.1) {
        return Some(area);
    }
    let monitors = app.available_monitors().unwrap_or_default();
    let picked = monitors
        .into_iter()
        .find(|m| {
            let sf = m.scale_factor();
            let mp = m.position().to_logical::<f64>(sf);
            let ms = m.size().to_logical::<f64>(sf);
            pt.0 >= mp.x && pt.0 < mp.x + ms.width && pt.1 >= mp.y && pt.1 < mp.y + ms.height
        })
        .or_else(|| app.primary_monitor().ok().flatten())?;
    let sf = picked.scale_factor();
    let mp = picked.position().to_logical::<f64>(sf);
    let ms = picked.size().to_logical::<f64>(sf);
    Some((mp.x, mp.y, ms.width, ms.height))
}

fn apply_clipboard_panel_bounds(
    app: &AppHandle,
    win: &tauri::WebviewWindow,
    anchor: Option<(f64, f64)>,
    expanded: bool,
) {
    if let Some((wx, wy, ww, wh)) = resolve_clipboard_work_area(app, anchor) {
        let (x, y, w, h) = compute_clipboard_panel_bounds(wx, wy, ww, wh, expanded);
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
        let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
    } else {
        let w = if expanded {
            CLIPBOARD_EXPANDED_WIDTH
        } else {
            CLIPBOARD_COMPACT_WIDTH
        };
        let h = if expanded {
            CLIPBOARD_EXPANDED_HEIGHT
        } else {
            CLIPBOARD_COMPACT_HEIGHT
        };
        let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(w, h)));
        let _ = win.center();
    }
}

pub fn get_clipboard_target_pid() -> i32 {
    CLIPBOARD_TARGET_PID.load(Ordering::SeqCst)
}

pub fn suppress_clipboard_blur(duration_ms: i64) {
    let until = chrono::Utc::now().timestamp_millis() + duration_ms.max(0);
    CLIPBOARD_SUPPRESS_BLUR_UNTIL_MS.store(until, Ordering::SeqCst);
}

pub fn hide_clipboard_window_internal(app: &AppHandle, restore_focus: bool) {
    let had_pending = crate::window_reveal::cancel_reveal("clipboard");
    let was_visible_flag = CLIPBOARD_VISIBLE.swap(false, Ordering::SeqCst);
    CLIPBOARD_OPEN_SEQ.fetch_add(1, Ordering::SeqCst);
    CLIPBOARD_EXPANDED.store(false, Ordering::SeqCst);
    CLIPBOARD_PASTE_STACK_ACTIVE.store(false, Ordering::SeqCst);
    let mut window_was_visible = false;
    let mut hide_completed = true;
    if let Some(win) = app.get_webview_window("clipboard") {
        if win.is_visible().unwrap_or(false) {
            window_was_visible = true;
            hide_completed = crate::window_reveal::hide_transparent_window(&win);
        }
    }
    let _ = app.emit_to("clipboard", "doraemon://clipboard-window-hidden", ());
    schedule_auxiliary_window_idle_destroy(app, "clipboard", CLIPBOARD_IDLE_TIMEOUT_SECS);
    if hide_completed && restore_focus && (was_visible_flag || window_was_visible) && !had_pending {
        let pid = CLIPBOARD_TARGET_PID.load(Ordering::SeqCst);
        if pid > 0 && pid as u32 != std::process::id() {
            let _ = crate::commands::clipboard::macos_activate_pid(pid);
        }
    }
    schedule_restore_main_focus_if_idle(app, 160);
    crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);
}

#[cfg(target_os = "macos")]
pub fn show_clipboard_window_preserve_target(app: &AppHandle) {
    let _ = show_clipboard_window_with_options(app, true);
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ClipboardWindowOpenedPayload {
    seq: u64,
    opened_at: i64,
    accessibility_trusted: bool,
    pinned: bool,
    has_target_app: bool,
}

fn save_last_clipboard_payload(payload: ClipboardWindowOpenedPayload) {
    let slot = LAST_CLIPBOARD_PAYLOAD.get_or_init(|| Mutex::new(None));
    if let Ok(mut guard) = slot.lock() {
        *guard = Some(payload);
    }
}

fn arm_clipboard_window_reveal(
    app: &AppHandle,
    seq: u64,
    bounds: Option<crate::window_reveal::WindowBounds>,
) {
    crate::window_reveal::arm_reveal(
        app,
        "clipboard",
        Some(seq),
        crate::window_reveal::DEFAULT_REVEAL_FALLBACK_MS,
        Box::new(move |_app_main, win, _from_fallback| {
            if CLIPBOARD_OPEN_SEQ.load(Ordering::SeqCst) != seq {
                return;
            }
            let now_ms = chrono::Utc::now().timestamp_millis();
            LAST_CLIPBOARD_SHOW_MS.store(now_ms, Ordering::SeqCst);
            suppress_clipboard_blur(360);
            show_clipboard_window_now(win, bounds);
            CLIPBOARD_VISIBLE.store(true, Ordering::SeqCst);
        }),
    );
}

fn show_clipboard_window_with_options(app: &AppHandle, preserve_target: bool) -> Result<(), String> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let self_pid = std::process::id() as i32;

    if !preserve_target {
        let already_focused = app
            .get_webview_window("clipboard")
            .and_then(|w| w.is_focused().ok())
            .unwrap_or(false);
        if !already_focused {
            let front = crate::commands::clipboard::macos_frontmost_pid();
            let valid = if front > 0 && front != self_pid { front } else { 0 };
            CLIPBOARD_TARGET_PID.store(valid, Ordering::SeqCst);
        }
    }

    let seq = CLIPBOARD_OPEN_SEQ.fetch_add(1, Ordering::SeqCst) + 1;
    let payload = ClipboardWindowOpenedPayload {
        seq,
        opened_at: now_ms,
        accessibility_trusted: crate::commands::clipboard::macos_can_post_events(false),
        pinned: CLIPBOARD_PINNED.load(Ordering::SeqCst),
        has_target_app: CLIPBOARD_TARGET_PID.load(Ordering::SeqCst) > 0,
    };
    save_last_clipboard_payload(payload.clone());

    cancel_auxiliary_window_idle_destroy("clipboard");
    CLIPBOARD_EXPANDED.store(false, Ordering::SeqCst);
    LAST_CLIPBOARD_SHOW_MS.store(now_ms, Ordering::SeqCst);
    suppress_clipboard_blur(360);

    let work_area = resolve_clipboard_work_area(app, None);
    let pending_bounds =
        work_area.map(|(wx, wy, ww, wh)| compute_clipboard_panel_bounds(wx, wy, ww, wh, false));
    let overlay_anchor = pending_bounds.map(|(x, y, w, h)| (x + w * 0.5, y + h * 0.5));
    let _ = crate::tray::prepare_macos_fullscreen_overlay(app, overlay_anchor, false);
    suppress_main_focus_if_off_space(app);

    if let Some(win) = app.get_webview_window("clipboard") {
        if crate::window_reveal::is_webview_ready("clipboard") {
            crate::window_reveal::cancel_reveal("clipboard");
            CLIPBOARD_VISIBLE.store(true, Ordering::SeqCst);
            let _ = app.emit_to("clipboard", "doraemon://clipboard-window-opened", payload);
            let win_main = win.clone();
            let _ = app.run_on_main_thread(move || {
                if CLIPBOARD_OPEN_SEQ.load(Ordering::SeqCst) != seq {
                    return;
                }
                let reveal_now = chrono::Utc::now().timestamp_millis();
                LAST_CLIPBOARD_SHOW_MS.store(reveal_now, Ordering::SeqCst);
                suppress_clipboard_blur(360);
                show_clipboard_window_now(&win_main, pending_bounds);
            });
        } else {
            arm_clipboard_window_reveal(app, seq, pending_bounds);
            let _ = app.emit_to("clipboard", "doraemon://clipboard-window-opened", payload);
        }
        return Ok(());
    }

    CLIPBOARD_VISIBLE.store(false, Ordering::SeqCst);
    // Defer ordering front until ClipboardWindow commits its first transparent frame.
    arm_clipboard_window_reveal(app, seq, pending_bounds);

    let (init_x, init_y, init_w, init_h) =
        pending_bounds.unwrap_or((0.0, 0.0, CLIPBOARD_COMPACT_WIDTH, CLIPBOARD_COMPACT_HEIGHT));

    let mut builder = WebviewWindowBuilder::new(
        app,
        "clipboard",
        WebviewUrl::App("index.html?window=clipboard".into()),
    )
    .title("Doraemon 剪贴板")
    .inner_size(init_w, init_h)
    .decorations(false)
    .transparent(true)
    .initialization_script(crate::window_reveal::TRANSPARENT_INIT_SCRIPT)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .accept_first_mouse(true)
    .visible(false)
    .focused(false);

    if pending_bounds.is_some() {
        builder = builder.position(init_x, init_y);
    } else {
        builder = builder.center();
    }

    let win = builder.build().map_err(|e| {
        crate::window_reveal::cancel_reveal("clipboard");
        schedule_restore_main_focus_if_idle(app, 160);
        crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);
        format!("创建剪贴板浮窗失败: {e}")
    })?;

    crate::window_reveal::configure_transparent_window(
        &win,
        crate::window_reveal::TransparentWindowStyle::POPUP_ACTIVE,
        pending_bounds,
    );

    let app_for_events = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            CLIPBOARD_VISIBLE.store(false, Ordering::SeqCst);
            CLIPBOARD_EXPANDED.store(false, Ordering::SeqCst);
            CLIPBOARD_PASTE_STACK_ACTIVE.store(false, Ordering::SeqCst);
            schedule_restore_main_focus_if_idle(&app_for_events, 160);
            crate::tray::schedule_macos_fullscreen_overlay_release_check(&app_for_events, 450);
        }
        WindowEvent::Focused(false) => {
            if !CLIPBOARD_VISIBLE.load(Ordering::SeqCst) {
                return;
            }
            let now = chrono::Utc::now().timestamp_millis();
            let elapsed = now - LAST_CLIPBOARD_SHOW_MS.load(Ordering::SeqCst);
            if elapsed <= PALETTE_BLUR_DEBOUNCE_MS
                || now < CLIPBOARD_SUPPRESS_BLUR_UNTIL_MS.load(Ordering::SeqCst)
                || CLIPBOARD_PINNED.load(Ordering::SeqCst)
                || CLIPBOARD_PASTE_STACK_ACTIVE.load(Ordering::SeqCst)
            {
                return;
            }
            hide_clipboard_window_internal(&app_for_events, false);
        }
        _ => {}
    });

    Ok(())
}

pub fn toggle_clipboard_window_internal(app: &AppHandle) -> Result<(), String> {
    let has_pending = crate::window_reveal::has_pending_reveal("clipboard");
    if let Some(win) = app.get_webview_window("clipboard") {
        if has_pending
            || CLIPBOARD_VISIBLE.load(Ordering::SeqCst)
            || win.is_visible().unwrap_or(false)
        {
            hide_clipboard_window_internal(app, !has_pending);
            return Ok(());
        }
    }
    show_clipboard_window_with_options(app, false)
}

fn resolve_menubar_window_bounds(
    app: &AppHandle,
    anchor: Option<tauri::Rect>,
) -> Option<crate::window_reveal::WindowBounds> {
    let rect = anchor.or_else(|| {
        app.tray_by_id(crate::tray::TRAY_ID)
            .and_then(|t| t.rect().ok().flatten())
    });

    let monitors = app.available_monitors().unwrap_or_default();
    let primary = app.primary_monitor().ok().flatten();

    if let Some(r) = rect {
        // Match monitor containing the tray icon rect; fall back to primary monitor.
        let picked = monitors
            .iter()
            .find(|m| {
                let sf = m.scale_factor();
                let pos = r.position.to_logical::<f64>(sf);
                let mp = m.position().to_logical::<f64>(sf);
                let ms = m.size().to_logical::<f64>(sf);
                pos.x >= mp.x - 4.0
                    && pos.x <= mp.x + ms.width + 4.0
                    && pos.y >= mp.y - 4.0
                    && pos.y <= mp.y + ms.height + 4.0
            })
            .cloned()
            .or_else(|| primary.clone());

        if let Some(m) = picked {
            let sf = m.scale_factor();
            let mp = m.position().to_logical::<f64>(sf);
            let ms = m.size().to_logical::<f64>(sf);
            let icon_pos = r.position.to_logical::<f64>(sf);
            let icon_size = r.size.to_logical::<f64>(sf);
            let (x, y) = crate::tray::compute_menubar_popover_position(
                icon_pos.x,
                icon_pos.y,
                icon_size.width,
                icon_size.height,
                MENUBAR_WIDTH,
                MENUBAR_HEIGHT,
                mp.x,
                mp.y,
                ms.width,
                ms.height,
            );
            return Some((x, y, MENUBAR_WIDTH, MENUBAR_HEIGHT));
        }
    }

    if let Some(m) = primary {
        let sf = m.scale_factor();
        let mp = m.position().to_logical::<f64>(sf);
        let ms = m.size().to_logical::<f64>(sf);
        let x = (mp.x + ms.width - MENUBAR_WIDTH - 12.0).max(mp.x + 8.0);
        // On Windows, fallback near the bottom-right system tray above the taskbar.
        let y = if cfg!(target_os = "windows") {
            (mp.y + ms.height - MENUBAR_HEIGHT - 52.0).max(mp.y + 8.0)
        } else {
            mp.y + 32.0
        };
        return Some((x, y, MENUBAR_WIDTH, MENUBAR_HEIGHT));
    }

    None
}

pub fn hide_menubar_window_internal(app: &AppHandle) {
    let had_pending = crate::window_reveal::cancel_reveal("menubar");
    let was_visible = MENUBAR_VISIBLE.swap(false, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window("menubar") {
        if win.is_visible().unwrap_or(false) {
            LAST_MENUBAR_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
            crate::window_reveal::hide_transparent_window(&win);
        } else if was_visible && !had_pending {
            LAST_MENUBAR_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
        }
    }
    let _ = app.emit_to("menubar", "doraemon://menubar-closed", ());
    schedule_auxiliary_window_idle_destroy(app, "menubar", MENUBAR_IDLE_TIMEOUT_SECS);
    schedule_restore_main_focus_if_idle(app, 160);
    crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);
}

fn arm_menubar_window_reveal(app: &AppHandle, bounds: Option<crate::window_reveal::WindowBounds>) {
    crate::window_reveal::arm_reveal(
        app,
        "menubar",
        None,
        crate::window_reveal::DEFAULT_REVEAL_FALLBACK_MS,
        Box::new(move |app_main, win, _from_fallback| {
            let now_ms = chrono::Utc::now().timestamp_millis();
            LAST_MENUBAR_SHOW_MS.store(now_ms, Ordering::SeqCst);
            crate::window_reveal::show_transparent_window_on_main(
                win,
                crate::window_reveal::TransparentWindowStyle::MENUBAR_POPOVER,
                bounds,
            );
            MENUBAR_VISIBLE.store(true, Ordering::SeqCst);
            let _ = app_main.emit("doraemon://menubar-opened", now_ms);
        }),
    );
}

pub fn toggle_menubar_window_internal(
    app: &AppHandle,
    anchor: Option<tauri::Rect>,
) -> Result<(), String> {
    let now_ms = chrono::Utc::now().timestamp_millis();
    let has_pending = crate::window_reveal::has_pending_reveal("menubar");

    if let Some(win) = app.get_webview_window("menubar") {
        if has_pending
            || MENUBAR_VISIBLE.load(Ordering::SeqCst)
            || win.is_visible().unwrap_or(false)
        {
            hide_menubar_window_internal(app);
            return Ok(());
        }
        // Prevent reopen flicker when macOS blurs & hides the popover right before delivering the tray click.
        if now_ms - LAST_MENUBAR_HIDE_MS.load(Ordering::SeqCst) < MENUBAR_REOPEN_GUARD_MS {
            return Ok(());
        }
        cancel_auxiliary_window_idle_destroy("menubar");
        #[cfg(target_os = "macos")]
        record_external_frontmost_pid(&MENUBAR_TARGET_PID);
        LAST_MENUBAR_SHOW_MS.store(now_ms, Ordering::SeqCst);
        let bounds = resolve_menubar_window_bounds(app, anchor);
        let overlay_anchor = bounds.map(|(x, y, w, h)| (x + w * 0.5, y + h * 0.5));
        let _ = crate::tray::prepare_macos_fullscreen_overlay(app, overlay_anchor, false);
        suppress_main_focus_if_off_space(app);
        if crate::window_reveal::is_webview_ready("menubar") {
            crate::window_reveal::cancel_reveal("menubar");
            MENUBAR_VISIBLE.store(true, Ordering::SeqCst);
            let app_main = app.clone();
            let win_main = win.clone();
            let _ = app.run_on_main_thread(move || {
                if !MENUBAR_VISIBLE.load(Ordering::SeqCst) {
                    return;
                }
                let reveal_now = chrono::Utc::now().timestamp_millis();
                LAST_MENUBAR_SHOW_MS.store(reveal_now, Ordering::SeqCst);
                crate::window_reveal::show_transparent_window_on_main(
                    &win_main,
                    crate::window_reveal::TransparentWindowStyle::MENUBAR_POPOVER,
                    bounds,
                );
                let _ = app_main.emit("doraemon://menubar-opened", reveal_now);
            });
        } else {
            arm_menubar_window_reveal(app, bounds);
        }
        return Ok(());
    }

    cancel_auxiliary_window_idle_destroy("menubar");
    #[cfg(target_os = "macos")]
    record_external_frontmost_pid(&MENUBAR_TARGET_PID);
    LAST_MENUBAR_SHOW_MS.store(now_ms, Ordering::SeqCst);
    MENUBAR_VISIBLE.store(false, Ordering::SeqCst);
    let bounds = resolve_menubar_window_bounds(app, anchor);
    let overlay_anchor = bounds.map(|(x, y, w, h)| (x + w * 0.5, y + h * 0.5));
    let _ = crate::tray::prepare_macos_fullscreen_overlay(app, overlay_anchor, false);
    suppress_main_focus_if_off_space(app);

    // Defer reveal until MenubarWindow commits its first transparent frame.
    arm_menubar_window_reveal(app, bounds);

    let mut builder = WebviewWindowBuilder::new(
        app,
        "menubar",
        WebviewUrl::App("index.html?window=menubar".into()),
    )
    .title("Doraemon 菜单栏")
    .inner_size(MENUBAR_WIDTH, MENUBAR_HEIGHT)
    .decorations(false)
    .transparent(true)
    .initialization_script(crate::window_reveal::TRANSPARENT_INIT_SCRIPT)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .accept_first_mouse(true)
    .visible(false)
    .focused(false);

    if let Some((x, y, _, _)) = bounds {
        builder = builder.position(x, y);
    }

    let win = builder.build().map_err(|e| {
        crate::window_reveal::cancel_reveal("menubar");
        schedule_restore_main_focus_if_idle(app, 160);
        crate::tray::schedule_macos_fullscreen_overlay_release_check(app, 450);
        format!("创建菜单栏面板失败: {e}")
    })?;

    crate::window_reveal::configure_transparent_window(
        &win,
        crate::window_reveal::TransparentWindowStyle::MENUBAR_POPOVER,
        bounds,
    );

    let app_for_events = app.clone();
    win.on_window_event(move |event| match event {
        WindowEvent::Destroyed => {
            MENUBAR_VISIBLE.store(false, Ordering::SeqCst);
            schedule_restore_main_focus_if_idle(&app_for_events, 160);
            crate::tray::schedule_macos_fullscreen_overlay_release_check(&app_for_events, 450);
        }
        WindowEvent::Focused(false) => {
            if !MENUBAR_VISIBLE.load(Ordering::SeqCst) {
                return;
            }
            let now = chrono::Utc::now().timestamp_millis();
            if now - LAST_MENUBAR_SHOW_MS.load(Ordering::SeqCst) > MENUBAR_BLUR_DEBOUNCE_MS {
                hide_menubar_window_internal(&app_for_events);
            }
        }
        _ => {}
    });

    Ok(())
}

/// Compute target window frame `(x, y, width, height)` inside the visible display rect `(vx, vy, vw, vh)`.
pub fn compute_preset_frame(
    preset: &str,
    vx: i32,
    vy: i32,
    vw: u32,
    vh: u32,
) -> Result<(i32, i32, u32, u32), String> {
    if vw == 0 || vh == 0 {
        return Err("显示器可见区域尺寸无效".to_string());
    }
    let half_w = vw / 2;
    let right_w = vw - half_w;
    let half_h = vh / 2;
    let bottom_h = vh - half_h;
    let third_1 = vw / 3;
    let third_2 = (vw * 2) / 3;

    let frame = match preset {
        "left_half" => (vx, vy, half_w.max(1), vh),
        "right_half" => (vx + half_w as i32, vy, right_w.max(1), vh),
        "top_half" => (vx, vy, vw, half_h.max(1)),
        "bottom_half" => (vx, vy + half_h as i32, vw, bottom_h.max(1)),
        "maximize" => (vx, vy, vw, vh),
        "almost_maximize" => {
            let w = ((vw as u64 * 9) / 10).max(1) as u32;
            let h = ((vh as u64 * 9) / 10).max(1) as u32;
            let x = vx + ((vw - w) / 2) as i32;
            let y = vy + ((vh - h) / 2) as i32;
            (x, y, w, h)
        }
        "center" => {
            let w = ((vw as u64 * 70) / 100).max(1) as u32;
            let h = ((vh as u64 * 75) / 100).max(1) as u32;
            let x = vx + ((vw - w) / 2) as i32;
            let y = vy + ((vh - h) / 2) as i32;
            (x, y, w, h)
        }
        "top_left" => (vx, vy, half_w.max(1), half_h.max(1)),
        "top_right" => (vx + half_w as i32, vy, right_w.max(1), half_h.max(1)),
        "bottom_left" => (vx, vy + half_h as i32, half_w.max(1), bottom_h.max(1)),
        "bottom_right" => (
            vx + half_w as i32,
            vy + half_h as i32,
            right_w.max(1),
            bottom_h.max(1),
        ),
        "left_third" => (vx, vy, third_1.max(1), vh),
        "center_third" => (vx + third_1 as i32, vy, (third_2 - third_1).max(1), vh),
        "right_third" => (vx + third_2 as i32, vy, (vw - third_2).max(1), vh),
        "left_two_thirds" => (vx, vy, third_2.max(1), vh),
        "right_two_thirds" => (vx + third_1 as i32, vy, (vw - third_1).max(1), vh),
        other => return Err(format!("不支持的窗口预设: {other}")),
    };
    Ok(frame)
}

#[cfg(target_os = "macos")]
extern "C" {
    fn doraemon_sel_apply_window_preset(preset: *const std::ffi::c_char) -> bool;
}

#[cfg(target_os = "macos")]
pub fn apply_window_preset_internal(preset: &str) -> Result<String, String> {
    // Validate preset immediately before touching Accessibility / osascript.
    let _ = compute_preset_frame(preset, 0, 0, 1920, 1080)?;

    if !probe_macos_accessibility() {
        return Err(
            "需要 macOS「辅助功能」权限才能移动和调整窗口，请在「系统设置 → 隐私与安全性 → 辅助功能」中授权 Doraemon"
                .to_string(),
        );
    }

    // Fast path (<10ms): native AXUIElement + NSScreen FFI avoids spawning two JXA osascript processes.
    if let Ok(c_preset) = std::ffi::CString::new(preset) {
        if unsafe { doraemon_sel_apply_window_preset(c_preset.as_ptr()) } {
            return Ok(format!("已将前台窗口调整为 {preset}"));
        }
    }

    let query_script = r#"
ObjC.import('AppKit');
var se = Application('System Events');
var front = se.applicationProcesses.whose({ frontmost: true })[0];
if (!front) { throw new Error('NO_FRONT_APP'); }
var appName = front.name();
var wins = front.windows();
if (!wins || wins.length === 0) { throw new Error('NO_FRONT_WINDOW'); }
var win = wins[0];
var pos = win.position();
var sz = win.size();
var cx = pos[0] + sz[0] / 2.0;
var cy = pos[1] + sz[1] / 2.0;

var screens = $.NSScreen.screens;
if (!screens || screens.count === 0) { throw new Error('NO_SCREEN'); }
var primaryH = screens.objectAtIndex(0).frame.size.height;
var picked = screens.objectAtIndex(0);
for (var i = 0; i < screens.count; i++) {
  var sc = screens.objectAtIndex(i);
  var f = sc.frame;
  var topY = primaryH - (f.origin.y + f.size.height);
  if (cx >= f.origin.x && cx <= f.origin.x + f.size.width && cy >= topY && cy <= topY + f.size.height) {
    picked = sc;
    break;
  }
}
var vf = picked.visibleFrame;
var vx = Math.round(vf.origin.x);
var vy = Math.round(primaryH - (vf.origin.y + vf.size.height));
var vw = Math.round(vf.size.width);
var vh = Math.round(vf.size.height);
JSON.stringify({ appName: appName, vx: vx, vy: vy, vw: vw, vh: vh });
"#;

    let query_out = Command::new("/usr/bin/osascript")
        .args(["-l", "JavaScript", "-e", query_script])
        .output()
        .map_err(|e| format!("查询前台窗口失败: {e}"))?;

    if !query_out.status.success() {
        let stderr = String::from_utf8_lossy(&query_out.stderr).trim().to_string();
        return Err(map_macos_ax_error(&stderr));
    }

    let info: serde_json::Value =
        serde_json::from_str(String::from_utf8_lossy(&query_out.stdout).trim())
            .map_err(|e| format!("解析屏幕可见区域失败: {e}"))?;

    let app_name = info["appName"].as_str().unwrap_or("当前应用");
    let vx = info["vx"].as_i64().unwrap_or(0) as i32;
    let vy = info["vy"].as_i64().unwrap_or(0) as i32;
    let vw = info["vw"].as_i64().unwrap_or(0).max(0) as u32;
    let vh = info["vh"].as_i64().unwrap_or(0).max(0) as u32;

    let (x, y, w, h) = compute_preset_frame(preset, vx, vy, vw, vh)?;

    let apply_script = r#"
function run(argv) {
  var x = parseInt(argv[0], 10);
  var y = parseInt(argv[1], 10);
  var w = parseInt(argv[2], 10);
  var h = parseInt(argv[3], 10);
  var se = Application('System Events');
  var front = se.applicationProcesses.whose({ frontmost: true })[0];
  var win = front.windows[0];
  win.position = [x, y];
  win.size = [w, h];
  win.position = [x, y];
}
"#;

    let apply_out = Command::new("/usr/bin/osascript")
        .args([
            "-l",
            "JavaScript",
            "-e",
            apply_script,
            &x.to_string(),
            &y.to_string(),
            &w.to_string(),
            &h.to_string(),
        ])
        .output()
        .map_err(|e| format!("调整窗口位置失败: {e}"))?;

    if !apply_out.status.success() {
        let stderr = String::from_utf8_lossy(&apply_out.stderr).trim().to_string();
        return Err(map_macos_ax_error(&stderr));
    }

    Ok(format!("已将 {app_name} 调整为 {preset} ({x}, {y}, {w}×{h})"))
}

#[cfg(target_os = "macos")]
fn map_macos_ax_error(stderr: &str) -> String {
    let lower = stderr.to_ascii_lowercase();
    if lower.contains("-1719")
        || lower.contains("-25211")
        || lower.contains("not allowed assistive access")
        || lower.contains("assistive")
    {
        "需要 macOS「辅助功能」权限才能调整窗口，请在「系统设置 → 隐私与安全性 → 辅助功能」中授权 Doraemon"
            .to_string()
    } else if stderr.contains("NO_FRONT_WINDOW") {
        "前台应用没有可调整的标准窗口".to_string()
    } else if stderr.contains("NO_FRONT_APP") {
        "未检测到前台活动应用".to_string()
    } else if stderr.is_empty() {
        "调整前台窗口失败（该窗口可能不支持修改尺寸或处于全屏模式）".to_string()
    } else {
        format!("调整前台窗口失败: {stderr}")
    }
}

#[cfg(target_os = "windows")]
pub fn apply_window_preset_internal(preset: &str) -> Result<String, String> {
    let _ = compute_preset_frame(preset, 0, 0, 1920, 1080)?;
    // shortcut: Windows Win32 MoveWindow P/Invoke script deferred; use Win+Arrow Snap Assist or add Win32 helper later
    Err("Windows 端暂未内置跨进程 MoveWindow 控制，建议使用系统 Win + 方向键贴靠窗口（后续可通过 PowerShell User32 P/Invoke 扩展）".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
pub fn apply_window_preset_internal(preset: &str) -> Result<String, String> {
    let (vx, vy, vw, vh) = query_linux_workarea().unwrap_or((0, 0, 1920, 1080));
    let (x, y, w, h) = compute_preset_frame(preset, vx, vy, vw, vh)?;

    if command_exists("wmctrl") {
        let _ = Command::new("wmctrl")
            .args(["-r", ":ACTIVE:", "-b", "remove,maximized_vert,maximized_horz"])
            .output();
        let out = Command::new("wmctrl")
            .args(["-r", ":ACTIVE:", "-e", &format!("0,{x},{y},{w},{h}")])
            .output()
            .map_err(|e| format!("调用 wmctrl 失败: {e}"))?;
        if out.status.success() {
            return Ok(format!("已调整当前窗口为 {preset} ({x}, {y}, {w}×{h})"));
        }
        return Err(format!(
            "wmctrl 调整窗口失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    if command_exists("xdotool") {
        let out = Command::new("xdotool")
            .args([
                "getactivewindow",
                "windowmove",
                "--",
                &x.to_string(),
                &y.to_string(),
                "windowsize",
                &w.to_string(),
                &h.to_string(),
            ])
            .output()
            .map_err(|e| format!("调用 xdotool 失败: {e}"))?;
        if out.status.success() {
            return Ok(format!("已调整当前窗口为 {preset} ({x}, {y}, {w}×{h})"));
        }
        return Err(format!(
            "xdotool 调整窗口失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    Err("未找到 wmctrl 或 xdotool，请安装后在 X11 会话中使用窗口管理预设".to_string())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn query_linux_workarea() -> Option<(i32, i32, u32, u32)> {
    let out = Command::new("wmctrl").arg("-d").output().ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let active = stdout.lines().find(|l| l.contains('*'))?;
    let wa_pos = active.find("WA:")?;
    let mut parts = active[wa_pos + 3..].split_whitespace();
    let origin = parts.next()?;
    let size = parts.next()?;
    let (ox, oy) = origin.split_once(',')?;
    let (sw, sh) = size.split_once('x')?;
    Some((ox.parse().ok()?, oy.parse().ok()?, sw.parse().ok()?, sh.parse().ok()?))
}

#[tauri::command]
pub async fn get_settings(app: AppHandle) -> Result<AppSettings, String> {
    tokio::task::spawn_blocking(move || {
        let _guard = crate::autostart::lock_settings_sync();
        let state = app.state::<AppState>();
        let synced_autostart = crate::autostart::is_enabled(&app, &state.db);
        if let Some(actual) = synced_autostart {
            if state.db.load_settings().launch_at_login != actual {
                let _ = state.db.update_settings(|s| {
                    s.launch_at_login = actual;
                });
            }
        }
        let mut settings = state.db.load_settings();
        if let Some(actual) = synced_autostart {
            settings.launch_at_login = actual;
        }
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
        settings
    })
    .await
    .map_err(|e| format!("读取设置任务异常: {e}"))
}

fn apply_post_settings_save(app: &AppHandle, prev: &AppSettings, next: &AppSettings) {
    if prev.clipboard_poll_ms != next.clipboard_poll_ms {
        crate::commands::clipboard::update_cached_poll_ms(next.clipboard_poll_ms);
    }
    if prev.shortcuts != next.shortcuts {
        let warnings = crate::shortcuts::apply_shortcuts(app, &next.shortcuts);
        let _ = app.emit("doraemon://shortcut-warnings", &warnings);
    }
    if serde_json::to_string(&prev.menubar).ok() != serde_json::to_string(&next.menubar).ok() {
        crate::tray::apply_menubar_config(app, &next.menubar);
    }
    if prev.theme != next.theme {
        if let Some(win) = app.get_webview_window("main") {
            crate::apply_main_window_theme(&win, &next.theme);
        }
    }
    if prev.sync.enabled != next.sync.enabled || prev.sync.listen_port != next.sync.listen_port {
        crate::commands::sync::reconfigure_sync_service_background(app.clone());
    }
    if prev.ai.selection_enabled != next.ai.selection_enabled {
        crate::commands::ai::sync_selection_monitor(app, next.ai.selection_enabled);
        if !next.ai.selection_enabled {
            destroy_auxiliary_window_now(app, "ai-popup");
        }
    }
    let _ = app.emit("doraemon://settings-changed", next);
}

#[tauri::command]
pub async fn save_settings(
    window: WebviewWindow,
    app: AppHandle,
    settings: AppSettings,
    apply_autostart: Option<bool>,
) -> Result<AppSettings, String> {
    let label = window.label().to_string();
    tokio::task::spawn_blocking(move || {
        let _guard = crate::autostart::lock_settings_sync();
        let state = app.state::<AppState>();
        let mut prev = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut prev);

        // Restrict auxiliary windows to only the single toggle they own, preventing both
        // stale cross-window settings clobbering (e.g. losing translator/AI config) and origin bypass.
        let effective_input = match label.as_str() {
            "main" => settings,
            "palette" => {
                let mut merged = prev.clone();
                merged.theme = settings.theme;
                merged
            }
            "menubar" => {
                let mut merged = prev.clone();
                merged.ai.selection_enabled = settings.ai.selection_enabled;
                merged
            }
            _ => return Err("仅允许在主窗口中修改应用配置".to_string()),
        };

        let mut cleaned = sanitize_settings(effective_input);
        // Only mutate macOS/OS login items when the caller explicitly changed launchAtLogin;
        // unrelated saves (e.g. theme/shortcuts) preserve the latest lock-protected value so
        // a stale UI snapshot cannot undo a change just made in System Settings.
        let wants_autostart_change = label == "main" && apply_autostart.unwrap_or(false);
        if !wants_autostart_change {
            cleaned.launch_at_login = prev.launch_at_login;
        }
        // Keep immutable/auto-generated device identity if omitted by frontend.
        if cleaned.sync.device_id.trim().is_empty() {
            cleaned.sync.device_id = if prev.sync.device_id.trim().is_empty() {
                uuid::Uuid::new_v4().to_string()
            } else {
                prev.sync.device_id.clone()
            };
        }
        if cleaned.sync.device_name.trim().is_empty() {
            cleaned.sync.device_name = crate::db::default_device_name();
        }
        let autostart_changed = wants_autostart_change && prev.launch_at_login != cleaned.launch_at_login;
        let prev_os_autostart = if autostart_changed {
            crate::autostart::is_enabled(&app, &state.db).unwrap_or(prev.launch_at_login)
        } else {
            prev.launch_at_login
        };
        if autostart_changed {
            crate::autostart::set_enabled(&app, &state.db, cleaned.launch_at_login)?;
        }
        if let Err(err) = state.db.save_settings(&cleaned) {
            if autostart_changed {
                if let Err(rb_err) =
                    crate::autostart::set_enabled(&app, &state.db, prev_os_autostart)
                {
                    eprintln!(
                        "[doraemon] autostart rollback warning after DB error: {rb_err}"
                    );
                }
            }
            return Err(err);
        }
        // Hold SETTINGS_SYNC_LOCK across side-effect application and event emission so
        // `doraemon://settings-changed` events always reach the frontend in commit order.
        apply_post_settings_save(&app, &prev, &cleaned);
        Ok(cleaned)
    })
    .await
    .map_err(|e| format!("保存设置任务异常: {e}"))?
}

#[tauri::command]
pub async fn get_platform_info(state: State<'_, AppState>) -> Result<PlatformInfo, String> {
    let data_dir = state.db.data_dir.to_string_lossy().to_string();
    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let permissions = PermissionStatus {
            screen_recording: if probe_macos_screen_recording() {
                "granted".to_string()
            } else {
                "denied".to_string()
            },
            accessibility: if probe_macos_accessibility() {
                "granted".to_string()
            } else {
                "denied".to_string()
            },
            input_monitoring: if probe_macos_input_monitoring() {
                "granted".to_string()
            } else {
                "denied".to_string()
            },
        };

        #[cfg(not(target_os = "macos"))]
        let permissions = PermissionStatus {
            screen_recording: "not_required".to_string(),
            accessibility: "not_required".to_string(),
            input_monitoring: "not_required".to_string(),
        };

        let has_swift = crate::commands::ocr::has_real_swift_toolchain();

        PlatformInfo {
            os: std::env::consts::OS.to_string(),
            arch: std::env::consts::ARCH.to_string(),
            permissions,
            has_ffmpeg: command_exists("ffmpeg"),
            has_tesseract: command_exists("tesseract"),
            has_swift,
            data_dir,
        }
    })
    .await
    .map_err(|e| format!("读取平台信息失败: {e}"))
}

#[tauri::command]
pub fn open_permission_settings(kind: String) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        // Exact System Settings URLs borrowed from devoo/public/services/system-permissions.js.
        let url = match kind.trim() {
            "screen_recording" | "screen-recording" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ScreenCapture"
            }
            "accessibility" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_Accessibility"
            }
            "input_monitoring" | "input-monitoring" => {
                "x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent"
            }
            "notifications" => "x-apple.systempreferences:com.apple.preference.notifications",
            other => return Err(format!("不支持的权限设置类型: {other}")),
        };
        Command::new("/usr/bin/open")
            .arg(url)
            .spawn()
            .map_err(|e| format!("打开系统设置失败: {e}"))?;
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Err("仅 macOS 支持跳转到系统隐私权限设置".to_string())
    }
}

fn write_signing_cert_atomic(target: &std::path::Path) -> Result<String, String> {
    if let Ok(meta) = std::fs::symlink_metadata(target) {
        if meta.file_type().is_symlink() {
            return Err("拒绝覆盖符号链接目标文件".to_string());
        }
        if meta.is_dir() {
            return Err("保存路径不能是目录".to_string());
        }
    }

    if target
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .is_none()
    {
        return Err("保存路径缺少有效文件名".to_string());
    }
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;

    let tmp_path = parent.join(format!(".doraemon.cert.tmp.{}", uuid::Uuid::new_v4()));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o644);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|e| format!("创建临时证书文件失败: {e}"))?;
        if let Err(e) = file
            .write_all(SIGNING_CERT_BYTES)
            .and_then(|_| file.sync_all())
        {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("写入公钥证书失败: {e}"));
        }
    }

    if let Err(e) = std::fs::rename(&tmp_path, target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("保存公钥证书失败: {e}"));
    }

    Ok(target.to_string_lossy().to_string())
}

fn export_signing_cert_sync(path: &str) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    if trimmed.contains('\0') {
        return Err("保存路径包含非法 NUL 字节".to_string());
    }

    let target = std::path::PathBuf::from(trimmed);
    if target
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("保存路径不允许包含 `..` 上级目录跳转".to_string());
    }

    let ext = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or_else(|| "保存路径缺少允许的证书扩展名".to_string())?;
    if !ALLOWED_CERT_EXPORT_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
            "不支持的证书文件扩展名 `.{ext}`（仅允许: {}）",
            ALLOWED_CERT_EXPORT_EXTENSIONS.join(", ")
        ));
    }

    write_signing_cert_atomic(&target)
}

#[cfg(target_os = "macos")]
fn probe_macos_signing_cert_status() -> String {
    let tmp_path = std::env::temp_dir().join(format!(
        "doraemon-cert-probe-{}.cer",
        uuid::Uuid::new_v4()
    ));
    let trusted = if write_signing_cert_atomic(&tmp_path).is_ok() {
        let ok = Command::new("/usr/bin/security")
            .args(["verify-cert", "-c"])
            .arg(&tmp_path)
            .args(["-p", "codeSign", "-L", "-l"])
            .output()
            .map(|out| out.status.success())
            .unwrap_or(false);
        let _ = std::fs::remove_file(&tmp_path);
        ok
    } else {
        false
    };

    if trusted {
        return "trusted".to_string();
    }

    let installed = Command::new("/usr/bin/security")
        .args(["find-certificate", "-a", "-Z", "-c", SIGNING_CERT_NAME])
        .output()
        .map(|out| {
            out.status.success()
                && String::from_utf8_lossy(&out.stdout)
                    .to_ascii_uppercase()
                    .contains(SIGNING_CERT_SHA1)
        })
        .unwrap_or(false);

    if installed {
        "installed_untrusted".to_string()
    } else {
        "not_installed".to_string()
    }
}

#[tauri::command]
pub async fn get_signing_cert_status() -> Result<SigningCertStatus, String> {
    tokio::task::spawn_blocking(move || {
        #[cfg(target_os = "macos")]
        let status = probe_macos_signing_cert_status();

        #[cfg(not(target_os = "macos"))]
        let status = "not_required".to_string();

        SigningCertStatus {
            name: SIGNING_CERT_NAME.to_string(),
            sha1: SIGNING_CERT_SHA1.to_string(),
            valid_from: SIGNING_CERT_VALID_FROM.to_string(),
            valid_until: SIGNING_CERT_VALID_UNTIL.to_string(),
            status,
        }
    })
    .await
    .map_err(|e| format!("检测签名证书状态失败: {e}"))
}

#[tauri::command]
pub async fn export_signing_cert(window: WebviewWindow, path: String) -> Result<String, String> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || export_signing_cert_sync(&path))
        .await
        .map_err(|e| format!("导出公钥证书任务异常中断: {e}"))?
}

#[tauri::command]
pub async fn open_signing_cert_in_keychain(
    window: WebviewWindow,
    state: State<'_, AppState>,
    open_cert: Option<bool>,
) -> Result<String, String> {
    ensure_main_window(&window)?;
    #[cfg(target_os = "macos")]
    {
        let data_dir = state.db.data_dir.clone();
        let should_open_cert = open_cert.unwrap_or(true);
        tokio::task::spawn_blocking(move || {
            if !should_open_cert {
                Command::new("/usr/bin/open")
                    .args(["-b", "com.apple.keychainaccess"])
                    .spawn()
                    .map_err(|e| format!("打开钥匙串访问失败: {e}"))?;
                return Ok(String::new());
            }

            let cert_path = data_dir.join(SIGNING_CERT_FILENAME);
            let saved = write_signing_cert_atomic(&cert_path)?;
            let launched = Command::new("/usr/bin/open")
                .args(["-b", "com.apple.keychainaccess"])
                .arg(&cert_path)
                .spawn();
            if launched.is_err() {
                Command::new("/usr/bin/open")
                    .arg(&cert_path)
                    .spawn()
                    .map_err(|e| format!("打开公钥证书失败: {e}"))?;
            }
            Ok(saved)
        })
        .await
        .map_err(|e| format!("打开钥匙串任务异常中断: {e}"))?
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = (state, open_cert);
        Err("仅 macOS 支持通过钥匙串访问导入证书".to_string())
    }
}

#[tauri::command]
pub async fn apply_window_preset(preset: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || apply_window_preset_internal(&preset))
        .await
        .map_err(|e| format!("窗口调整任务异常中断: {e}"))?
}

#[tauri::command]
pub fn show_main_window(app: AppHandle, tool_id: Option<String>) -> Result<(), String> {
    show_main_window_internal(&app, tool_id)
}

#[tauri::command]
pub async fn toggle_palette_window(app: AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || toggle_palette_window_internal(&app))
        .await
        .map_err(|e| format!("切换命令面板任务失败: {e}"))?
}

#[tauri::command]
pub async fn toggle_clipboard_window(app: AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || toggle_clipboard_window_internal(&app))
        .await
        .map_err(|e| format!("切换剪贴板浮窗任务失败: {e}"))?
}

#[tauri::command]
pub fn get_clipboard_window_state() -> Option<ClipboardWindowOpenedPayload> {
    LAST_CLIPBOARD_PAYLOAD
        .get()
        .and_then(|m| m.lock().ok().and_then(|g| g.clone()))
}

#[tauri::command]
pub fn hide_clipboard_window(app: AppHandle, restore_focus: Option<bool>) -> Result<(), String> {
    hide_clipboard_window_internal(&app, restore_focus.unwrap_or(true));
    Ok(())
}

#[tauri::command]
pub fn set_clipboard_window_expanded(app: AppHandle, expanded: bool) -> Result<bool, String> {
    let prev = CLIPBOARD_EXPANDED.swap(expanded, Ordering::SeqCst);
    if prev == expanded {
        return Ok(expanded);
    }
    if let Some(win) = app.get_webview_window("clipboard") {
        let anchor = (|| {
            let sf = win.scale_factor().ok().unwrap_or(1.0).max(1.0);
            let pos = win.outer_position().ok()?.to_logical::<f64>(sf);
            let size = win.outer_size().ok()?.to_logical::<f64>(sf);
            Some((pos.x + size.width / 2.0, pos.y + size.height / 2.0))
        })();
        suppress_clipboard_blur(260);
        apply_clipboard_panel_bounds(&app, &win, anchor, expanded);
    }
    Ok(expanded)
}

#[tauri::command]
pub fn set_clipboard_window_pinned(pinned: bool) -> bool {
    CLIPBOARD_PINNED.store(pinned, Ordering::SeqCst);
    pinned
}

#[tauri::command]
pub fn set_clipboard_paste_stack_active(active: bool) -> bool {
    CLIPBOARD_PASTE_STACK_ACTIVE.store(active, Ordering::SeqCst);
    active
}

#[tauri::command]
pub async fn toggle_menubar_window(app: AppHandle) -> Result<(), String> {
    tokio::task::spawn_blocking(move || toggle_menubar_window_internal(&app, None))
        .await
        .map_err(|e| format!("切换菜单栏面板任务失败: {e}"))?
}

#[tauri::command]
pub async fn toggle_menubar_hidden_icons(app: AppHandle) -> Result<bool, String> {
    tauri::async_runtime::spawn_blocking(move || crate::tray::toggle_hidden_bar(&app))
        .await
        .map_err(|e| format!("切换菜单栏图标收纳失败: {e}"))?
}

#[tauri::command]
pub async fn scan_ibar_items(
    capture_images: Option<bool>,
    temporary_expand: Option<bool>,
) -> Result<crate::models::IBarScanSnapshot, String> {
    let cap = capture_images.unwrap_or(true);
    let temp = temporary_expand.unwrap_or(true);
    tauri::async_runtime::spawn_blocking(move || crate::tray::scan_ibar_items_internal(cap, temp))
        .await
        .map_err(|e| format!("扫描菜单栏图标失败: {e}"))
}

#[tauri::command]
pub fn get_ibar_state() -> Option<crate::models::IBarWindowPayload> {
    crate::tray::get_ibar_state_internal()
}

#[tauri::command]
pub fn hide_ibar_window(app: AppHandle) {
    crate::tray::hide_ibar_window_internal(&app);
}

#[tauri::command]
pub fn set_ibar_pinned(pinned: bool) -> bool {
    crate::tray::set_ibar_pinned_internal(pinned)
}

#[tauri::command]
pub async fn click_ibar_item(
    app: AppHandle,
    window_id: u32,
    right_click: Option<bool>,
) -> Result<bool, String> {
    let right = right_click.unwrap_or(false);
    tauri::async_runtime::spawn_blocking(move || {
        crate::tray::click_ibar_item_internal(&app, window_id, right)
    })
    .await
    .map_err(|e| format!("触发状态栏图标失败: {e}"))?
}

#[tauri::command]
pub async fn set_ibar_item_visible(
    app: AppHandle,
    window_id: u32,
    visible: bool,
    pid: Option<i32>,
) -> Result<crate::models::IBarScanSnapshot, String> {
    let expected_pid = pid.unwrap_or(0);
    tauri::async_runtime::spawn_blocking(move || {
        crate::tray::set_ibar_item_visible_internal(&app, window_id, expected_pid, visible)
    })
    .await
    .map_err(|e| format!("切换菜单栏图标显示状态失败: {e}"))?
}

#[tauri::command]
pub fn expand_ibar_for_reorder(app: AppHandle, seconds: Option<u32>) -> Result<(), String> {
    crate::tray::expand_ibar_for_reorder_internal(&app, seconds.unwrap_or(20))
}

#[tauri::command]
pub fn open_menubar_settings(app: AppHandle) -> Result<(), String> {
    crate::tray::hide_ibar_window_internal(&app);
    show_main_window_internal(&app, Some("menubar".to_string()))?;
    Ok(())
}

#[tauri::command]
pub fn open_permissions_page(app: AppHandle, kind: Option<String>) -> Result<(), String> {
    crate::tray::hide_ibar_window_internal(&app);
    show_main_window_internal(&app, Some("settings".to_string()))?;
    let payload = match kind.as_deref().map(str::trim).filter(|s| !s.is_empty()) {
        Some(k) => format!("permissions:{k}"),
        None => "permissions".to_string(),
    };
    let _ = app.emit("doraemon://open-settings-tab", payload);
    Ok(())
}

#[tauri::command]
pub async fn get_menubar_status(app: AppHandle) -> Result<MenubarStatusSnapshot, String> {
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let keep_awake = crate::commands::daily::get_keep_awake_status_sync(&state);
        let recorder = crate::commands::media::get_recorder_status_sync(&app, &state);
        let pomodoro_title = state
            .tray_status
            .lock()
            .ok()
            .and_then(|s| s.pomodoro.clone());
        let sync = crate::sync::build_overview_status(&state);
        MenubarStatusSnapshot {
            keep_awake,
            recorder,
            pomodoro_title,
            sync,
        }
    })
    .await
    .map_err(|e| format!("读取菜单栏状态失败: {e}"))
}

pub async fn open_capture_window_internal(
    app: &AppHandle,
    mode: &str,
) -> Result<CaptureSnapshot, String> {
    let valid_mode = match mode.trim() {
        "screenshot" => "screenshot",
        "color" => "color",
        "ocr" => "ocr",
        "qr" => "qr",
        other => return Err(format!("不支持的遮罩采集模式: {other}")),
    };

    if CAPTURE_IN_FLIGHT
        .compare_exchange(false, true, Ordering::SeqCst, Ordering::SeqCst)
        .is_err()
    {
        return Err("正在截图中，请稍候".to_string());
    }
    struct InFlightGuard;
    impl Drop for InFlightGuard {
        fn drop(&mut self) {
            CAPTURE_IN_FLIGHT.store(false, Ordering::SeqCst);
        }
    }
    let _in_flight = InFlightGuard;
    #[cfg(target_os = "macos")]
    let activity_guard = std::sync::Arc::new(CaptureActivityGuard::begin());

    let state = app.state::<AppState>();
    let gen = begin_capture_session_open(&state);
    CAPTURE_SUSPENDED.store(false, Ordering::SeqCst);
    INSPECT_GEN.fetch_add(1, Ordering::SeqCst);
    // Cancel any pending 5-minute idle pool destruction.
    CAPTURE_POOL_GEN.fetch_add(1, Ordering::SeqCst);

    let palette_had_pending = crate::window_reveal::has_pending_reveal("palette");
    let menubar_had_pending = crate::window_reveal::has_pending_reveal("menubar");
    let ai_popup_had_pending = crate::window_reveal::has_pending_reveal("ai-popup");

    #[cfg(target_os = "macos")]
    let (capture_was_visible, palette_was_visible, menubar_was_visible, ai_popup_was_visible) = {
        let now_ms = chrono::Utc::now().timestamp_millis();
        let app_main = app.clone();
        let (tx, rx) = tokio::sync::oneshot::channel::<(bool, bool, bool, bool)>();
        let dispatched = app.run_on_main_thread(move || {
            let mut cap_vis = false;
            let mut has_cap = false;
            for (label, win) in app_main.webview_windows() {
                if is_capture_label(&label) {
                    has_cap = true;
                    crate::window_reveal::cancel_reveal(&label);
                    if win.is_visible().unwrap_or(false) {
                        cap_vis = true;
                    }
                }
            }
            let pal_vis = PALETTE_VISIBLE.load(Ordering::SeqCst)
                || app_main
                    .get_webview_window("palette")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false);
            let menu_vis = MENUBAR_VISIBLE.load(Ordering::SeqCst)
                || app_main
                    .get_webview_window("menubar")
                    .and_then(|w| w.is_visible().ok())
                    .unwrap_or(false);
            let ai_vis = app_main
                .get_webview_window("ai-popup")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            let clip_vis = app_main
                .get_webview_window("clipboard")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
            let main_focused = app_main
                .get_webview_window("main")
                .and_then(|w| w.is_focused().ok())
                .unwrap_or(false);

            let target_pid = resolve_capture_target_pid(
                cap_vis,
                pal_vis,
                menu_vis,
                clip_vis,
                main_focused,
                now_ms,
                std::process::id() as i32,
                crate::commands::clipboard::macos_frontmost_pid(),
                CAPTURE_TARGET_PID.load(Ordering::SeqCst),
                MENUBAR_TARGET_PID.load(Ordering::SeqCst),
                LAST_MENUBAR_HIDE_MS.load(Ordering::SeqCst),
                PALETTE_TARGET_PID.load(Ordering::SeqCst),
                LAST_PALETTE_HIDE_MS.load(Ordering::SeqCst),
                CLIPBOARD_TARGET_PID.load(Ordering::SeqCst),
            );
            CAPTURE_TARGET_PID.store(target_pid, Ordering::SeqCst);
            // Prevent AppKit from auto-promoting `main` when transient popovers or capture overlays hide.
            set_main_capture_focus_suppressed(&app_main, target_pid > 0 || !main_focused);

            if has_cap {
                stop_mac_capture_cursor_monitor_on_main();
                for (label, win) in app_main.webview_windows() {
                    if is_capture_label(&label) {
                        hide_mac_capture_window_on_main(&win);
                    }
                }
            }
            let _ = tx.send((cap_vis, pal_vis, menu_vis, ai_vis));
        });
        if dispatched.is_ok() {
            rx.await.unwrap_or((false, false, false, false))
        } else {
            (false, false, false, false)
        }
    };

    #[cfg(not(target_os = "macos"))]
    let (capture_was_visible, palette_was_visible, menubar_was_visible, ai_popup_was_visible) = {
        let capture_windows: Vec<_> = app
            .webview_windows()
            .into_iter()
            .filter(|(label, _)| is_capture_label(label))
            .collect();
        for (label, _) in &capture_windows {
            crate::window_reveal::cancel_reveal(label);
        }
        let cap_vis = capture_windows
            .iter()
            .any(|(_, win)| win.is_visible().unwrap_or(false));
        let pal_vis = PALETTE_VISIBLE.load(Ordering::SeqCst)
            || app
                .get_webview_window("palette")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
        let menu_vis = MENUBAR_VISIBLE.load(Ordering::SeqCst)
            || app
                .get_webview_window("menubar")
                .and_then(|w| w.is_visible().ok())
                .unwrap_or(false);
        let ai_vis = app
            .get_webview_window("ai-popup")
            .and_then(|w| w.is_visible().ok())
            .unwrap_or(false);
        for (_, win) in capture_windows {
            let _ = win.hide();
        }
        (cap_vis, pal_vis, menu_vis, ai_vis)
    };

    // Keep `main` and `clipboard` visible so Doraemon itself can be captured (matching devoo);
    // only dismiss transient launcher popovers (`palette` / `menubar`) before snapshotting.
    if palette_was_visible || palette_had_pending {
        hide_palette_window_internal(app);
    }

    if menubar_was_visible || menubar_had_pending {
        hide_menubar_window_internal(app);
    }

    if ai_popup_was_visible || ai_popup_had_pending {
        crate::commands::ai::hide_ai_popup_internal(app, false);
    }
    crate::commands::ai::cancel_pending_mouse_selection();

    // Wait briefly only when dismissing stale overlays/popovers so macOS compositor settles.
    if capture_was_visible || palette_was_visible || menubar_was_visible || ai_popup_was_visible {
        tokio::time::sleep(Duration::from_millis(120)).await;
    }

    if CAPTURE_GEN.load(Ordering::SeqCst) != gen {
        return Err("截图已取消".to_string());
    }

    let data_dir = state.db.data_dir.clone();
    let mode_owned = valid_mode.to_string();

    // Run screen capture and read-only fullscreen Space probe in parallel; never mutate
    // NSApp activation policy until capture completes and `gen` is verified.
    let capture_task =
        tokio::task::spawn_blocking(move || capture_all_displays_with_frames(&data_dir, &mode_owned));
    #[cfg(target_os = "macos")]
    let (batch_res, is_fullscreen) = {
        let fs_task = tokio::task::spawn_blocking(|| {
            crate::tray::detect_macos_fullscreen_overlay(None, true)
        });
        let (cap_join, fs_join) = tokio::join!(capture_task, fs_task);
        let cap_res = cap_join
            .map_err(|e| format!("全屏采样任务异常: {e}"))
            .and_then(|r| r);
        (cap_res, fs_join.unwrap_or(false))
    };
    #[cfg(not(target_os = "macos"))]
    let (batch_res, is_fullscreen) = {
        let cap_res = capture_task
            .await
            .map_err(|e| format!("全屏采样任务异常: {e}"))
            .and_then(|r| r);
        (cap_res, false)
    };

    let (mut snapshots, raw_frames) = match batch_res {
        Ok(batch) if !batch.snapshots.is_empty() => (batch.snapshots, batch.frames),
        Ok(_) => {
            if CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                hide_all_capture_windows_internal(app, true);
            }
            return Err("未采集到有效的显示器截图".to_string());
        }
        Err(e) => {
            if CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                hide_all_capture_windows_internal(app, true);
            }
            return Err(e);
        }
    };

    if CAPTURE_GEN.load(Ordering::SeqCst) != gen {
        return Ok(snapshots[0].clone());
    }

    // On non-macOS single-display fallback, normalize logical display rect & scale from primary monitor.
    #[cfg(not(target_os = "macos"))]
    if let (Some(snap), Ok(Some(monitor))) = (snapshots.first_mut(), app.primary_monitor()) {
        let scale = monitor.scale_factor().max(1.0);
        let pos = monitor.position();
        let size = monitor.size();
        snap.display_x = pos.x as f64 / scale;
        snap.display_y = pos.y as f64 / scale;
        snap.display_width = size.width as f64 / scale;
        snap.display_height = size.height as f64 / scale;
        snap.scale_factor = scale;
    }

    let cursor_dip = current_cursor_global_dip();
    let mut focus_label: Option<String> = None;
    for (idx, snap) in snapshots.iter_mut().enumerate() {
        snap.capture_gen = gen;
        let label = snap
            .display_label
            .clone()
            .unwrap_or_else(|| format!("capture-{idx}"));
        if let Some((cx, cy)) = cursor_dip {
            let inside = snap.display_width > 0.0
                && snap.display_height > 0.0
                && cx >= snap.display_x
                && cx < snap.display_x + snap.display_width
                && cy >= snap.display_y
                && cy < snap.display_y + snap.display_height;
            if inside {
                snap.initial_cursor_x = Some((cx - snap.display_x).clamp(0.0, snap.display_width));
                snap.initial_cursor_y = Some((cy - snap.display_y).clamp(0.0, snap.display_height));
                if focus_label.is_none() {
                    focus_label = Some(label);
                }
            } else {
                snap.initial_cursor_x = None;
                snap.initial_cursor_y = None;
            }
        }
    }
    let focus_label = focus_label.unwrap_or_else(|| {
        snapshots[0]
            .display_label
            .clone()
            .unwrap_or_else(|| "capture-0".to_string())
    });

    let active_labels: HashSet<String> = snapshots
        .iter()
        .enumerate()
        .map(|(idx, snap)| {
            snap.display_label
                .clone()
                .unwrap_or_else(|| format!("capture-{idx}"))
        })
        .collect();

    let arm_capture_reveal = |label: &str, bounds: Option<crate::window_reveal::WindowBounds>| {
        let should_focus = label == focus_label;
        let label_for_cb = label.to_string();
        #[cfg(target_os = "macos")]
        let activity_hold = should_focus.then(|| std::sync::Arc::clone(&activity_guard));
        // Safety fallback (1.2s): ensure capture overlay is never stuck hidden if WebKit delays rAF/timers.
        crate::window_reveal::arm_reveal(
            app,
            label,
            Some(gen),
            1200,
            Box::new(move |app_main, win, from_fallback| {
                #[cfg(target_os = "macos")]
                let _hold = activity_hold;
                if !CAPTURE_ACTIVE.load(Ordering::SeqCst)
                    || CAPTURE_SUSPENDED.load(Ordering::SeqCst)
                    || CAPTURE_GEN.load(Ordering::SeqCst) != gen
                {
                    return;
                }
                #[cfg(target_os = "macos")]
                {
                    show_mac_capture_window_on_main(win, bounds, should_focus);
                    start_mac_capture_cursor_monitor_on_main(app_main);
                }
                #[cfg(not(target_os = "macos"))]
                {
                    let _ = bounds;
                    let _ = win.set_visible_on_all_workspaces(true);
                    let _ = win.show();
                    if should_focus {
                        let _ = win.set_focus();
                    }
                }
                if from_fallback {
                    let _ = app_main.emit_to(&label_for_cb, "doraemon://capture-force-reveal", ());
                }
            }),
        );
    };

    // Arm reveal for every active display BEFORE publishing snapshots to `capture_session` so a
    // mounting/reused webview can never fetch the new snapshot and send reveal IPC prematurely.
    for (idx, snap) in snapshots.iter().enumerate() {
        let label = snap
            .display_label
            .clone()
            .unwrap_or_else(|| format!("capture-{idx}"));
        let bounds = (snap.display_width > 0.0 && snap.display_height > 0.0).then_some((
            snap.display_x,
            snap.display_y,
            snap.display_width,
            snap.display_height,
        ));
        arm_capture_reveal(&label, bounds);
    }

    if !commit_capture_session_open(&state, gen, &snapshots, &raw_frames) {
        for label in &active_labels {
            crate::window_reveal::cancel_reveal(label);
        }
        return Ok(snapshots[0].clone());
    }

    if let Ok(mut guard) = CAPTURE_FOCUS_LABEL
        .get_or_init(|| std::sync::Mutex::new(String::new()))
        .lock()
    {
        *guard = focus_label.clone();
    }
    #[cfg(target_os = "macos")]
    if let Ok(mut guard) = CAPTURE_LAST_CURSOR_LABEL
        .get_or_init(|| Mutex::new(String::new()))
        .lock()
    {
        *guard = focus_label.clone();
    }

    // Apply macOS fullscreen overlay Accessory policy only AFTER capture finished & `gen` committed.
    if CAPTURE_GEN.load(Ordering::SeqCst) != gen {
        return Ok(snapshots[0].clone());
    }
    crate::tray::apply_macos_fullscreen_overlay_result(app, is_fullscreen);

    let stale_labels: Vec<String> = app
        .webview_windows()
        .into_keys()
        .filter(|label| is_capture_label(label) && !active_labels.contains(label))
        .collect();
    destroy_capture_windows(app, &stale_labels, None);

    // Prioritize the cursor's display (`focus_label`) first without changing `capture-0` / return semantics.
    let mut ordered_indices: Vec<usize> = (0..snapshots.len()).collect();
    ordered_indices.sort_by_key(|&idx| {
        let lbl = snapshots[idx]
            .display_label
            .as_deref()
            .unwrap_or("");
        usize::from(lbl != focus_label)
    });

    // Separate reusable pooled windows from cold windows; wait briefly if a label is mid-destroy.
    let mut reusable: Vec<(usize, String, Option<crate::window_reveal::WindowBounds>, WebviewWindow)> =
        Vec::new();
    let mut to_create: Vec<(usize, Option<crate::window_reveal::WindowBounds>)> = Vec::new();

    for idx in ordered_indices {
        if CAPTURE_GEN.load(Ordering::SeqCst) != gen {
            return Ok(snapshots[0].clone());
        }
        let snap = &snapshots[idx];
        let label = snap
            .display_label
            .clone()
            .unwrap_or_else(|| format!("capture-{idx}"));
        let bounds = (snap.display_width > 0.0 && snap.display_height > 0.0).then_some((
            snap.display_x,
            snap.display_y,
            snap.display_width,
            snap.display_height,
        ));

        if is_destroying_window(&label) {
            let deadline = std::time::Instant::now() + Duration::from_millis(200);
            while (is_destroying_window(&label) || app.get_webview_window(&label).is_some())
                && std::time::Instant::now() < deadline
            {
                if CAPTURE_GEN.load(Ordering::SeqCst) != gen {
                    return Ok(snapshots[0].clone());
                }
                tokio::time::sleep(Duration::from_millis(10)).await;
            }
        }

        if !is_destroying_window(&label) {
            if let Some(win) = app.get_webview_window(&label) {
                reusable.push((idx, label, bounds, win));
                continue;
            }
        }
        to_create.push((idx, bounds));
    }

    // Batch-configure all reusable capture windows in a single main-thread hop, then dispatch ready.
    if !reusable.is_empty() && CAPTURE_GEN.load(Ordering::SeqCst) == gen {
        #[cfg(target_os = "macos")]
        {
            let batch_cfg: Vec<(WebviewWindow, Option<DisplayBounds>)> = reusable
                .iter()
                .map(|(_, _, b, w)| (w.clone(), *b))
                .collect();
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            if app
                .run_on_main_thread(move || {
                    if CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                        for (w, b) in batch_cfg {
                            configure_mac_capture_window_on_main(&w, b);
                        }
                    }
                    let _ = tx.send(());
                })
                .is_ok()
            {
                let _ = rx.await;
            }
        }
        #[cfg(not(target_os = "macos"))]
        for (_, _, bounds, win) in &reusable {
            if let Some((x, y, w, h)) = bounds {
                let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(*x, *y)));
                let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(*w, *h)));
            }
        }

        if CAPTURE_GEN.load(Ordering::SeqCst) == gen {
            for (idx, label, _, _) in &reusable {
                let _ = app.emit_to(label, "doraemon://capture-ready", &snapshots[*idx]);
            }
        }
    }

    // Build any cold capture windows (cursor display first).
    for (idx, bounds) in to_create {
        if CAPTURE_GEN.load(Ordering::SeqCst) != gen {
            return Ok(snapshots[0].clone());
        }
        let label = snapshots[idx]
            .display_label
            .clone()
            .unwrap_or_else(|| format!("capture-{idx}"));

        let url = WebviewUrl::App(
            format!("index.html?window=capture&mode={valid_mode}&label={label}").into(),
        );
        let nav_app = app.clone();
        let mut builder = WebviewWindowBuilder::new(app, &label, url)
            .title("Doraemon Capture")
            .decorations(false)
            .transparent(true)
            .initialization_script(crate::window_reveal::TRANSPARENT_INIT_SCRIPT)
            .on_navigation(move |nav_url| is_allowed_capture_navigation_url(&nav_app, nav_url))
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .minimizable(false)
            .maximizable(false)
            .closable(false)
            .shadow(false)
            .accept_first_mouse(true)
            .visible(false)
            .focused(false);

        if let Some((x, y, w, h)) = bounds {
            builder = builder.position(x, y).inner_size(w, h);
        } else {
            builder = builder.fullscreen(true);
        }

        let win = match builder.build() {
            Ok(w) => w,
            Err(e) => {
                crate::window_reveal::cancel_reveal(&label);
                if CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                    hide_all_capture_windows_internal(app, true);
                }
                return Err(format!("创建全屏选区窗口 ({label}) 失败: {e}"));
            }
        };

        #[cfg(target_os = "macos")]
        {
            let win_main = win.clone();
            let (tx, rx) = tokio::sync::oneshot::channel::<()>();
            if app
                .run_on_main_thread(move || {
                    if CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                        configure_mac_capture_window_on_main(&win_main, bounds);
                    }
                    let _ = tx.send(());
                })
                .is_ok()
            {
                let _ = rx.await;
            }
        }
        #[cfg(not(target_os = "macos"))]
        {
            let _ = win.set_visible_on_all_workspaces(true);
        }
        // Freshly built webviews fetch `{ captureGen, snapshot }` via `get_capture_overlay_state`
        // on mount and re-check after binding `capture-ready`/`capture-cleared`.
    }

    Ok(snapshots[0].clone())
}

#[tauri::command]
pub async fn open_capture_window(
    app: AppHandle,
    mode: String,
) -> Result<CaptureSnapshot, String> {
    open_capture_window_internal(&app, &mode).await
}

/// Temporarily hide or restore active capture overlays (e.g. while a native Save dialog is open)
/// without clearing snapshots, annotations, or external app target PID.
#[tauri::command]
pub async fn set_capture_windows_suspended(app: AppHandle, suspended: bool) -> Result<(), String> {
    if !CAPTURE_ACTIVE.load(Ordering::SeqCst) {
        CAPTURE_SUSPENDED.store(false, Ordering::SeqCst);
        return Ok(());
    }
    CAPTURE_SUSPENDED.store(suspended, Ordering::SeqCst);
    #[cfg(target_os = "macos")]
    if !suspended && CAPTURE_ACTIVE.load(Ordering::SeqCst) {
        let app_prep = app.clone();
        let _ = tokio::task::spawn_blocking(move || {
            let _ = crate::tray::prepare_macos_fullscreen_overlay(&app_prep, None, true);
        })
        .await;
    }
    let focus_label = CAPTURE_FOCUS_LABEL
        .get()
        .and_then(|m| m.lock().ok().map(|g| g.clone()))
        .unwrap_or_default();
    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    let app_main = app.clone();
    app.run_on_main_thread(move || {
        if suspended {
            #[cfg(target_os = "macos")]
            stop_mac_capture_cursor_monitor_on_main();
            for (label, win) in app_main.webview_windows() {
                if is_capture_label(&label) {
                    #[cfg(target_os = "macos")]
                    hide_mac_capture_window_on_main(&win);
                    #[cfg(not(target_os = "macos"))]
                    let _ = win.hide();
                }
            }
        } else if CAPTURE_ACTIVE.load(Ordering::SeqCst) && !CAPTURE_SUSPENDED.load(Ordering::SeqCst)
        {
            #[cfg(target_os = "macos")]
            {
                let mut focused_win: Option<(WebviewWindow, Option<DisplayBounds>)> = None;
                for (label, win) in app_main.webview_windows() {
                    if !is_capture_label(&label) {
                        continue;
                    }
                    let bounds = capture_snapshot_bounds(&app_main, &label);
                    if label == focus_label {
                        focused_win = Some((win, bounds));
                    } else {
                        show_mac_capture_window_on_main(&win, bounds, false);
                    }
                }
                if let Some((win, bounds)) = focused_win {
                    show_mac_capture_window_on_main(&win, bounds, true);
                }
                start_mac_capture_cursor_monitor_on_main(&app_main);
            }
            #[cfg(not(target_os = "macos"))]
            {
                for (label, win) in app_main.webview_windows() {
                    if is_capture_label(&label) {
                        let _ = win.set_visible_on_all_workspaces(true);
                        let _ = win.show();
                    }
                }
                if !focus_label.is_empty() {
                    if let Some(win) = app_main.get_webview_window(&focus_label) {
                        let _ = win.set_focus();
                    }
                }
            }
        }
        let _ = tx.send(());
    })
    .map_err(|e| format!("切换截图遮罩状态失败: {e}"))?;
    let _ = rx.await;
    Ok(())
}

#[tauri::command]
pub async fn get_last_capture(state: State<'_, AppState>) -> Result<Option<CaptureSnapshot>, String> {
    Ok(state
        .capture_session
        .lock()
        .ok()
        .and_then(|s| s.last_capture.clone()))
}

#[tauri::command]
pub async fn get_capture_snapshot(
    state: State<'_, AppState>,
    label: Option<String>,
) -> Result<Option<CaptureSnapshot>, String> {
    let Ok(session) = state.capture_session.lock() else {
        return Ok(None);
    };
    if let Some(key) = label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return Ok(session.snapshots.get(key).cloned());
    }
    Ok(session
        .snapshots
        .get("capture-0")
        .cloned()
        .or_else(|| session.last_capture.clone()))
}

#[tauri::command]
pub async fn get_capture_overlay_state(
    state: State<'_, AppState>,
    label: Option<String>,
) -> Result<CaptureOverlayState, String> {
    let session = state
        .capture_session
        .lock()
        .map_err(|_| "采集会话状态锁异常".to_string())?;
    let key = label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("capture-0");
    let snapshot = if session.phase == CaptureSessionPhase::Ready && session.active {
        session.snapshots.get(key).cloned()
    } else {
        None
    };
    Ok(CaptureOverlayState {
        capture_gen: session.gen,
        phase: session.phase.as_str().to_string(),
        snapshot,
    })
}

#[tauri::command]
pub async fn close_all_capture_windows(
    app: AppHandle,
    restore_main: Option<bool>,
) -> Result<(), String> {
    hide_all_capture_windows_internal(&app, restore_main.unwrap_or(true));
    Ok(())
}

#[tauri::command]
pub async fn inspect_capture_element(
    pid: u32,
    global_x: f64,
    global_y: f64,
    display_x: f64,
    display_y: f64,
    display_width: f64,
    display_height: f64,
) -> Vec<CaptureRect> {
    let my_gen = INSPECT_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let sem = INSPECT_SEM.get_or_init(|| tokio::sync::Semaphore::new(1));
    let Ok(_permit) = sem.acquire().await else {
        return Vec::new();
    };
    if INSPECT_GEN.load(Ordering::Acquire) != my_gen {
        return Vec::new();
    }
    tokio::task::spawn_blocking(move || {
        inspect_ui_element_chain_cancellable(
            pid,
            global_x,
            global_y,
            display_x,
            display_y,
            display_width,
            display_height,
            &INSPECT_GEN,
            my_gen,
        )
    })
    .await
    .unwrap_or_default()
}

#[tauri::command]
pub fn close_window_by_label(app: AppHandle, label: String) -> Result<(), String> {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return Err("窗口标识不能为空".to_string());
    }
    if is_capture_label(trimmed) {
        hide_all_capture_windows_internal(&app, true);
        return Ok(());
    }
    if let Some(pin_id) = trimmed.strip_prefix("pin-") {
        if let Ok(mut pins) = app.state::<AppState>().pins.lock() {
            pins.remove(pin_id);
        }
    }
    if trimmed == "clipboard" {
        hide_clipboard_window_internal(&app, false);
        return Ok(());
    }
    if trimmed == "palette" {
        hide_palette_window_internal(&app);
        return Ok(());
    }
    if trimmed == "menubar" {
        hide_menubar_window_internal(&app);
        return Ok(());
    }
    if trimmed == "ibar" {
        crate::tray::hide_ibar_window_internal(&app);
        return Ok(());
    }
    if trimmed == "ai-popup" {
        crate::commands::ai::hide_ai_popup_internal(&app, false);
        return Ok(());
    }
    let Some(win) = app.get_webview_window(trimmed) else {
        return Ok(());
    };
    win.close().map_err(|e| format!("关闭窗口失败: {e}"))
}

fn save_text_file_sync_with_limit(
    path: &str,
    content: &str,
    max_bytes: usize,
) -> Result<String, String> {
    let trimmed = path.trim();
    if trimmed.is_empty() {
        return Err("保存路径不能为空".to_string());
    }
    if trimmed.contains('\0') {
        return Err("保存路径包含非法 NUL 字节".to_string());
    }
    if content.len() > max_bytes {
        return Err(format!(
            "导出文件内容过大（上限 {} MB）",
            max_bytes / (1024 * 1024)
        ));
    }

    let target = std::path::PathBuf::from(trimmed);
    if target
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("保存路径不允许包含 `..` 上级目录跳转".to_string());
    }

    let ext = target
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .ok_or_else(|| "保存路径缺少允许的文件扩展名".to_string())?;
    if !ALLOWED_TEXT_EXPORT_EXTENSIONS.contains(&ext.as_str()) {
        return Err(format!(
            "不支持导出的文件扩展名 `.{ext}`（仅允许: {}）",
            ALLOWED_TEXT_EXPORT_EXTENSIONS.join(", ")
        ));
    }

    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err("拒绝覆盖符号链接目标文件".to_string());
        }
        if meta.is_dir() {
            return Err("保存路径不能是目录".to_string());
        }
    }

    if target
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty())
        .is_none()
    {
        return Err("保存路径缺少有效文件名".to_string());
    }
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;

    let tmp_path = parent.join(format!(".doraemon.tmp.{}", uuid::Uuid::new_v4()));
    {
        use std::io::Write;
        let mut opts = std::fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            opts.mode(0o600);
        }
        let mut file = opts
            .open(&tmp_path)
            .map_err(|e| format!("创建临时导出文件失败: {e}"))?;
        if let Err(e) = file
            .write_all(content.as_bytes())
            .and_then(|_| file.sync_all())
        {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("写入导出文件失败: {e}"));
        }
    }

    if let Err(e) = std::fs::rename(&tmp_path, &target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("保存导出文件失败: {e}"));
    }

    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn save_text_file(path: String, content: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || {
        save_text_file_sync_with_limit(&path, &content, MAX_SAVE_TEXT_FILE_BYTES)
    })
    .await
    .map_err(|e| format!("保存文件任务异常中断: {e}"))?
}

#[tauri::command]
pub async fn export_app_data(window: WebviewWindow, app: AppHandle) -> Result<String, String> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let state = app.state::<AppState>();
        let mut settings = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut settings);
        let conn = state.db.read_conn()?;

        let snippets = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, title, keyword, category, content, use_count, created_at, updated_at
                     FROM snippets ORDER BY updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let items = stmt
                .query_map([], |r| {
                    let use_count: i64 = r.get(5)?;
                    Ok(SnippetItem {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        keyword: r.get(2)?,
                        category: r.get(3)?,
                        content: r.get(4)?,
                        use_count: use_count.max(0) as u64,
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                    })
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            items
        };

        let sticky_notes = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, title, content, color, pinned, opacity, created_at, updated_at
                     FROM sticky_notes ORDER BY updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let items = stmt
                .query_map([], |r| {
                    let pinned: i64 = r.get(4)?;
                    let opacity: f64 = r.get(5)?;
                    Ok(StickyNote {
                        id: r.get(0)?,
                        title: r.get(1)?,
                        content: r.get(2)?,
                        color: r.get(3)?,
                        pinned: pinned != 0,
                        opacity: opacity as f32,
                        created_at: r.get(6)?,
                        updated_at: r.get(7)?,
                    })
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            items
        };

        let color_history = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, hex, label, created_at FROM color_history ORDER BY created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let items = stmt
                .query_map([], |r| {
                    Ok(ColorHistoryItem {
                        id: r.get(0)?,
                        hex: r.get(1)?,
                        label: r.get(2)?,
                        created_at: r.get(3)?,
                    })
                })
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            items
        };

        let hosts_profiles = {
            let mut stmt = conn
                .prepare(
                    "SELECT id, name, content, enabled, updated_at
                     FROM hosts_profiles ORDER BY updated_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let items = stmt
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
                .map_err(|e| e.to_string())?
                .collect::<Result<Vec<_>, _>>()
                .map_err(|e| e.to_string())?;
            items
        };

        let backup = AppDataBackup {
            version: Some(1),
            exported_at: Some(chrono::Utc::now().timestamp_millis()),
            settings: Some(settings),
            snippets: Some(snippets),
            sticky_notes: Some(sticky_notes),
            color_history: Some(color_history),
            hosts_profiles: Some(hosts_profiles),
        };

        serde_json::to_string_pretty(&backup).map_err(|e| format!("序列化导出数据失败: {e}"))
    })
    .await
    .map_err(|e| format!("导出数据任务异常: {e}"))?
}

fn parse_and_validate_backup(json: &str) -> Result<AppDataBackup, String> {
    if json.len() > MAX_IMPORT_JSON_BYTES {
        return Err("导入文件过大（上限 10 MB）".to_string());
    }
    let mut backup: AppDataBackup =
        serde_json::from_str(json).map_err(|e| format!("备份 JSON 格式无效或包含未知字段: {e}"))?;

    if let Some(v) = backup.version {
        if v == 0 || v > 1 {
            return Err(format!("不支持的备份版本号: {v}"));
        }
    }

    if backup.settings.is_none()
        && backup.snippets.is_none()
        && backup.sticky_notes.is_none()
        && backup.color_history.is_none()
        && backup.hosts_profiles.is_none()
    {
        return Err("备份 JSON 中未包含任何可导入的数据字段".to_string());
    }

    if let Some(settings) = backup.settings.take() {
        let raw_ai_url = settings.ai.base_url.trim();
        if !raw_ai_url.is_empty() {
            crate::commands::ai::normalize_openai_base_url(raw_ai_url)
                .map_err(|e| format!("导入的 ai.baseUrl 无效: {e}"))?;
        }
        let raw_translator_url = settings.translator.api_url.trim();
        if !raw_translator_url.is_empty() {
            crate::commands::daily::parse_http_url(raw_translator_url)
                .map_err(|e| format!("导入的 translator.apiUrl 无效: {e}"))?;
        }
        backup.settings = Some(sanitize_settings(settings));
    }

    if let Some(snippets) = &backup.snippets {
        for s in snippets {
            if s.id.trim().is_empty() || s.title.trim().is_empty() {
                return Err("导入的 snippets 中存在空的 id 或 title".to_string());
            }
        }
    }

    if let Some(notes) = &mut backup.sticky_notes {
        for n in notes {
            if n.id.trim().is_empty() {
                return Err("导入的 stickyNotes 中存在空的 id".to_string());
            }
            if !n.opacity.is_finite() {
                n.opacity = 1.0;
            }
            n.opacity = n.opacity.clamp(0.2, 1.0);
        }
    }

    if let Some(colors) = &mut backup.color_history {
        for c in colors {
            if c.id.trim().is_empty() {
                return Err("导入的 colorHistory 中存在空的 id".to_string());
            }
            c.hex = normalize_hex_color(&c.hex)?;
        }
    }

    if let Some(profiles) = &backup.hosts_profiles {
        for p in profiles {
            if p.id.trim().is_empty() || p.name.trim().is_empty() {
                return Err("导入的 hostsProfiles 中存在空的 id 或 name".to_string());
            }
            if p.content.contains('\0') {
                return Err("导入的 hostsProfiles 内容包含非法 NUL 字节".to_string());
            }
        }
    }

    Ok(backup)
}

fn normalize_ai_url_for_compare(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return "https://api.openai.com/v1".to_string();
    }
    crate::commands::ai::normalize_openai_base_url(trimmed)
        .unwrap_or_else(|_| trimmed.trim_end_matches('/').to_string())
}

fn check_ai_base_url_change(
    current_raw: &str,
    incoming_raw: &str,
    allow_change: bool,
) -> Result<(), String> {
    let current = normalize_ai_url_for_compare(current_raw);
    let incoming = normalize_ai_url_for_compare(incoming_raw);
    if current != incoming && !allow_change {
        return Err(format!(
            "AI_BASE_URL_CHANGED: 备份将修改 AI 接口地址（当前: {current} → 备份: {incoming}）。继续导入后，已保存的 AI API Key 将发送至新地址。"
        ));
    }
    Ok(())
}

fn normalize_translator_url_for_compare(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return String::new();
    }
    crate::commands::daily::parse_http_url(trimmed)
        .map(|u| u.as_str().trim_end_matches('/').to_string())
        .unwrap_or_else(|_| trimmed.trim_end_matches('/').to_string())
}

fn check_translator_api_url_change(
    current_raw: &str,
    incoming_raw: &str,
    has_configured_key: bool,
    allow_change: bool,
) -> Result<(), String> {
    if !has_configured_key || allow_change {
        return Ok(());
    }
    let current = normalize_translator_url_for_compare(current_raw);
    let incoming = normalize_translator_url_for_compare(incoming_raw);
    if current != incoming {
        let cur_label = if current.is_empty() { "默认地址" } else { &current };
        let inc_label = if incoming.is_empty() { "默认地址" } else { &incoming };
        return Err(format!(
            "AI_BASE_URL_CHANGED: 备份将修改翻译接口地址（当前: {cur_label} → 备份: {inc_label}）。继续导入后，已保存的翻译 API Key 可能发送至新地址。"
        ));
    }
    Ok(())
}

#[tauri::command]
pub async fn import_app_data(
    window: WebviewWindow,
    app: AppHandle,
    json: String,
    allow_ai_base_url_change: Option<bool>,
) -> Result<(), String> {
    ensure_main_window(&window)?;
    tokio::task::spawn_blocking(move || {
        let mut backup = parse_and_validate_backup(&json)?;
        let _guard = crate::autostart::lock_settings_sync();
        let state = app.state::<AppState>();
        let mut prev = state.db.load_settings();
        crate::db::migrate_legacy_translator_api_key(&state.db, &mut prev);

        if let Some(ref mut incoming) = backup.settings {
            let allow_change = allow_ai_base_url_change.unwrap_or(false);
            let has_translator_key =
                !crate::commands::daily::list_configured_translator_providers(&state).is_empty();
            let mut url_warnings: Vec<String> = Vec::new();
            if let Err(e) =
                check_ai_base_url_change(&prev.ai.base_url, &incoming.ai.base_url, allow_change)
            {
                url_warnings.push(
                    e.strip_prefix("AI_BASE_URL_CHANGED: ")
                        .unwrap_or(&e)
                        .to_string(),
                );
            }
            if let Err(e) = check_translator_api_url_change(
                &prev.translator.api_url,
                &incoming.translator.api_url,
                has_translator_key,
                allow_change,
            ) {
                url_warnings.push(
                    e.strip_prefix("AI_BASE_URL_CHANGED: ")
                        .unwrap_or(&e)
                        .to_string(),
                );
            }
            if !url_warnings.is_empty() {
                return Err(format!("AI_BASE_URL_CHANGED: {}", url_warnings.join("\n")));
            }
            if !prev.sync.device_id.trim().is_empty() {
                incoming.sync.device_id = prev.sync.device_id.clone();
            } else if incoming.sync.device_id.trim().is_empty() {
                incoming.sync.device_id = uuid::Uuid::new_v4().to_string();
            }
            if incoming.sync.device_name.trim().is_empty()
                && !prev.sync.device_name.trim().is_empty()
            {
                incoming.sync.device_name = prev.sync.device_name.clone();
            }
        }

        {
            let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
            let tx = conn
                .unchecked_transaction()
                .map_err(|e| format!("开启导入事务失败: {e}"))?;

            if let Some(ref settings) = backup.settings {
                let serialized = serde_json::to_string(settings).map_err(|e| e.to_string())?;
                tx.execute(
                    "INSERT INTO settings (key, value) VALUES ('app_settings', ?1)
                     ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                    params![serialized],
                )
                .map_err(|e| format!("导入 settings 失败: {e}"))?;
            }

            if let Some(ref snippets) = backup.snippets {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO snippets (id, title, keyword, category, content, use_count, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                         ON CONFLICT(id) DO UPDATE SET
                            title = excluded.title,
                            keyword = excluded.keyword,
                            category = excluded.category,
                            content = excluded.content,
                            use_count = excluded.use_count,
                            updated_at = excluded.updated_at",
                    )
                    .map_err(|e| format!("准备导入 snippets 失败: {e}"))?;
                for s in snippets {
                    stmt.execute(params![
                        s.id.trim(),
                        s.title.trim(),
                        s.keyword.trim(),
                        if s.category.trim().is_empty() { "通用" } else { s.category.trim() },
                        s.content,
                        s.use_count as i64,
                        s.created_at,
                        s.updated_at
                    ])
                    .map_err(|e| format!("导入 snippets 失败: {e}"))?;
                }
            }

            if let Some(ref notes) = backup.sticky_notes {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO sticky_notes (id, title, content, color, pinned, opacity, created_at, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                         ON CONFLICT(id) DO UPDATE SET
                            title = excluded.title,
                            content = excluded.content,
                            color = excluded.color,
                            pinned = excluded.pinned,
                            opacity = excluded.opacity,
                            updated_at = excluded.updated_at",
                    )
                    .map_err(|e| format!("准备导入 stickyNotes 失败: {e}"))?;
                for n in notes {
                    stmt.execute(params![
                        n.id.trim(),
                        n.title,
                        n.content,
                        if n.color.trim().is_empty() { "yellow" } else { n.color.trim() },
                        if n.pinned { 1i64 } else { 0i64 },
                        n.opacity as f64,
                        n.created_at,
                        n.updated_at
                    ])
                    .map_err(|e| format!("导入 stickyNotes 失败: {e}"))?;
                }
            }

            if let Some(ref colors) = backup.color_history {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO color_history (id, hex, label, created_at)
                         VALUES (?1, ?2, ?3, ?4)
                         ON CONFLICT(id) DO UPDATE SET
                            hex = excluded.hex,
                            label = excluded.label,
                            created_at = excluded.created_at",
                    )
                    .map_err(|e| format!("准备导入 colorHistory 失败: {e}"))?;
                for c in colors {
                    stmt.execute(params![c.id.trim(), c.hex, c.label, c.created_at])
                        .map_err(|e| format!("导入 colorHistory 失败: {e}"))?;
                }
            }

            if let Some(ref profiles) = backup.hosts_profiles {
                let mut stmt = tx
                    .prepare_cached(
                        "INSERT INTO hosts_profiles (id, name, content, enabled, updated_at)
                         VALUES (?1, ?2, ?3, ?4, ?5)
                         ON CONFLICT(id) DO UPDATE SET
                            name = excluded.name,
                            content = excluded.content,
                            enabled = excluded.enabled,
                            updated_at = excluded.updated_at",
                    )
                    .map_err(|e| format!("准备导入 hostsProfiles 失败: {e}"))?;
                for p in profiles {
                    stmt.execute(params![
                        p.id.trim(),
                        p.name.trim(),
                        p.content,
                        if p.enabled { 1i64 } else { 0i64 },
                        p.updated_at
                    ])
                    .map_err(|e| format!("导入 hostsProfiles 失败: {e}"))?;
                }
            }

            tx.commit().map_err(|e| format!("提交导入事务失败: {e}"))?;
            if backup.settings.is_some() {
                state.db.invalidate_settings_cache();
            }
        }

        if let Some(mut settings) = backup.settings {
            let current_os = crate::autostart::is_enabled(&app, &state.db);
            let needs_sync = prev.launch_at_login != settings.launch_at_login
                || current_os.is_some_and(|os| os != settings.launch_at_login);
            let mut import_warning: Option<String> = None;
            if needs_sync {
                if let Err(e) =
                    crate::autostart::set_enabled(&app, &state.db, settings.launch_at_login)
                {
                    eprintln!("[doraemon] import autostart sync warning: {e}");
                    let actual = crate::autostart::is_enabled(&app, &state.db)
                        .unwrap_or(prev.launch_at_login);
                    if settings.launch_at_login != actual {
                        match state.db.update_settings(|s| {
                            s.launch_at_login = actual;
                        }) {
                            Ok(persisted) => {
                                settings = persisted;
                            }
                            Err(db_err) => {
                                settings = state.db.load_settings();
                                import_warning = Some(format!(
                                    "配置已导入，但开机自启动同步失败且未能回正本地记录（{e}；{db_err}）"
                                ));
                            }
                        }
                    }
                }
            }
            apply_post_settings_save(&app, &prev, &settings);
            if let Some(warn) = import_warning {
                return Err(warn);
            }
        }

        Ok(())
    })
    .await
    .map_err(|e| format!("导入数据任务异常: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn compute_preset_frame_covers_all_16_presets() {
        let (vx, vy, vw, vh) = (10, 25, 1920, 1000);
        assert_eq!(compute_preset_frame("left_half", vx, vy, vw, vh).unwrap(), (10, 25, 960, 1000));
        assert_eq!(compute_preset_frame("right_half", vx, vy, vw, vh).unwrap(), (970, 25, 960, 1000));
        assert_eq!(compute_preset_frame("top_half", vx, vy, vw, vh).unwrap(), (10, 25, 1920, 500));
        assert_eq!(compute_preset_frame("bottom_half", vx, vy, vw, vh).unwrap(), (10, 525, 1920, 500));
        assert_eq!(compute_preset_frame("maximize", vx, vy, vw, vh).unwrap(), (10, 25, 1920, 1000));
        assert_eq!(compute_preset_frame("almost_maximize", vx, vy, vw, vh).unwrap(), (106, 75, 1728, 900));
        assert_eq!(compute_preset_frame("center", vx, vy, vw, vh).unwrap(), (298, 150, 1344, 750));
        assert_eq!(compute_preset_frame("top_left", vx, vy, vw, vh).unwrap(), (10, 25, 960, 500));
        assert_eq!(compute_preset_frame("top_right", vx, vy, vw, vh).unwrap(), (970, 25, 960, 500));
        assert_eq!(compute_preset_frame("bottom_left", vx, vy, vw, vh).unwrap(), (10, 525, 960, 500));
        assert_eq!(compute_preset_frame("bottom_right", vx, vy, vw, vh).unwrap(), (970, 525, 960, 500));
        assert_eq!(compute_preset_frame("left_third", vx, vy, vw, vh).unwrap(), (10, 25, 640, 1000));
        assert_eq!(compute_preset_frame("center_third", vx, vy, vw, vh).unwrap(), (650, 25, 640, 1000));
        assert_eq!(compute_preset_frame("right_third", vx, vy, vw, vh).unwrap(), (1290, 25, 640, 1000));
        assert_eq!(compute_preset_frame("left_two_thirds", vx, vy, vw, vh).unwrap(), (10, 25, 1280, 1000));
        assert_eq!(compute_preset_frame("right_two_thirds", vx, vy, vw, vh).unwrap(), (650, 25, 1280, 1000));

        assert!(compute_preset_frame("unknown", vx, vy, vw, vh).is_err());
        assert!(compute_preset_frame("maximize", 0, 0, 0, 100).is_err());
    }

    #[test]
    fn thirds_tile_without_gaps_on_non_divisible_width() {
        let (x1, _, w1, _) = compute_preset_frame("left_third", 0, 0, 1441, 900).unwrap();
        let (x2, _, w2, _) = compute_preset_frame("center_third", 0, 0, 1441, 900).unwrap();
        let (x3, _, w3, _) = compute_preset_frame("right_third", 0, 0, 1441, 900).unwrap();
        assert_eq!(x1, 0);
        assert_eq!(x2, w1 as i32);
        assert_eq!(x3, (w1 + w2) as i32);
        assert_eq!(w1 + w2 + w3, 1441);
    }

    #[test]
    fn backup_validation_rejects_unknown_fields_and_invalid_hex() {
        assert!(parse_and_validate_backup("{}").is_err());
        assert!(parse_and_validate_backup(r#"{"unknownKey":1}"#).is_err());
        assert!(parse_and_validate_backup(
            r#"{"colorHistory":[{"id":"1","hex":"not-a-color","label":null,"createdAt":1}]}"#
        )
        .is_err());

        let parsed = parse_and_validate_backup(
            r##"{"version":1,"colorHistory":[{"id":"1","hex":"#abc","label":"Sky","createdAt":10}]}"##,
        )
        .unwrap();
        assert_eq!(parsed.color_history.unwrap()[0].hex, "#AABBCC");
    }

    #[test]
    fn clipboard_panel_bounds_match_devoo_compact_expanded_and_clamp() {
        assert_eq!(
            compute_clipboard_panel_bounds(0.0, 25.0, 1440.0, 875.0, false),
            (490.0, 63.0, 460.0, 800.0)
        );
        assert_eq!(
            compute_clipboard_panel_bounds(0.0, 25.0, 1440.0, 875.0, true),
            (380.0, 63.0, 680.0, 800.0)
        );
        // Small display clamps cleanly with 12px margin on each side.
        assert_eq!(
            compute_clipboard_panel_bounds(100.0, 0.0, 600.0, 700.0, true),
            (112.0, 12.0, 576.0, 676.0)
        );
    }

    #[test]
    fn resolve_capture_target_pid_covers_external_and_launcher_sources() {
        let self_pid = 100;
        let now = 10_000;

        // Direct external frontmost app (shortcut / tray menu) wins immediately.
        assert_eq!(
            resolve_capture_target_pid(false, false, false, false, false, now, self_pid, 200, 300, 400, now, 500, now, 600),
            200
        );
        // Re-triggering capture while overlay is active preserves the original external app.
        assert_eq!(
            resolve_capture_target_pid(true, false, false, false, false, now, self_pid, self_pid, 300, 0, 0, 0, 0, 0),
            300
        );
        // Launched from menubar or palette popover recovers its recorded external app.
        assert_eq!(
            resolve_capture_target_pid(false, false, true, false, false, now, self_pid, self_pid, 0, 400, 0, 0, 0, 0),
            400
        );
        assert_eq!(
            resolve_capture_target_pid(false, false, false, false, false, now, self_pid, self_pid, 0, 400, now - 500, 0, 0, 0),
            400
        );
        assert_eq!(
            resolve_capture_target_pid(false, true, false, false, false, now, self_pid, self_pid, 0, 0, 0, 500, 0, 0),
            500
        );
        // Launched while floating clipboard popup is open recovers clipboard's target app.
        assert_eq!(
            resolve_capture_target_pid(false, false, false, true, false, now, self_pid, self_pid, 0, 0, 0, 0, 0, 600),
            600
        );
        // Expired launcher hide timestamp or explicit focus in `main` returns 0 (stay in Doraemon).
        assert_eq!(
            resolve_capture_target_pid(false, false, false, false, false, now, self_pid, self_pid, 0, 400, now - CAPTURE_LAUNCHER_HIDE_WINDOW_MS - 1, 0, 0, 0),
            0
        );
        assert_eq!(
            resolve_capture_target_pid(false, false, false, false, true, now, self_pid, self_pid, 0, 400, now - 200, 500, now - 200, 600),
            0
        );
    }

    #[test]
    fn save_text_file_validates_extension_traversal_limit_and_writes_atomically() {
        let base_dir = std::env::temp_dir().join(format!("doraemon-save-test-{}", uuid::Uuid::new_v4()));
        std::fs::create_dir_all(&base_dir).unwrap();

        let ok_path = base_dir.join("backup.json");
        let saved = save_text_file_sync_with_limit(
            ok_path.to_str().unwrap(),
            r#"{"ok":true}"#,
            1024,
        )
        .unwrap();
        assert_eq!(saved, ok_path.to_string_lossy());
        assert_eq!(std::fs::read_to_string(&ok_path).unwrap(), r#"{"ok":true}"#);

        // Overwrite atomically and confirm no temporary files linger.
        save_text_file_sync_with_limit(ok_path.to_str().unwrap(), r#"{"ok":2}"#, 1024).unwrap();
        assert_eq!(std::fs::read_to_string(&ok_path).unwrap(), r#"{"ok":2}"#);
        let leftovers: Vec<_> = std::fs::read_dir(&base_dir)
            .unwrap()
            .filter_map(Result::ok)
            .map(|e| e.file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".doraemon.tmp."))
            .collect();
        assert!(leftovers.is_empty(), "temp files leaked: {leftovers:?}");

        // Reject disallowed extensions, missing extension, parent traversal, NUL, and oversize content.
        assert!(save_text_file_sync_with_limit(base_dir.join("run.sh").to_str().unwrap(), "x", 1024).is_err());
        assert!(save_text_file_sync_with_limit(base_dir.join("noext").to_str().unwrap(), "x", 1024).is_err());
        assert!(save_text_file_sync_with_limit(
            &format!("{}/../escape.json", base_dir.display()),
            "{}",
            1024
        )
        .is_err());
        assert!(save_text_file_sync_with_limit("bad\0path.json", "{}", 1024).is_err());
        assert!(save_text_file_sync_with_limit("", "{}", 1024).is_err());
        assert!(save_text_file_sync_with_limit(ok_path.to_str().unwrap(), "12345", 4).is_err());

        let _ = std::fs::remove_dir_all(&base_dir);
    }

    #[test]
    fn backup_validation_guards_ai_base_url_and_strips_translator_api_key() {
        // Reject non-http(s) ai.baseUrl schemes.
        assert!(parse_and_validate_backup(
            r#"{"version":1,"settings":{"ai":{"baseUrl":"file:///etc/passwd"}}}"#
        )
        .is_err());
        assert!(parse_and_validate_backup(
            r#"{"version":1,"settings":{"ai":{"baseUrl":"javascript:alert(1)"}}}"#
        )
        .is_err());

        // Legacy translator.apiKey in backup JSON is always stripped.
        let parsed = parse_and_validate_backup(
            r#"{"version":1,"settings":{"translator":{"provider":"openai","apiKey":"sk-secret"},"ai":{"baseUrl":"https://api.openai.com/v1"}}}"#,
        )
        .unwrap();
        let settings = parsed.settings.unwrap();
        assert_eq!(settings.translator.api_key, "");
        assert_eq!(settings.ai.base_url, "https://api.openai.com/v1");

        // Equivalent normalized URLs do not prompt.
        assert!(check_ai_base_url_change(
            "https://api.openai.com/v1",
            "https://api.openai.com/v1/chat/completions/",
            false
        )
        .is_ok());

        // Changed URL requires explicit opt-in and includes prefix + old/new URLs.
        let err = check_ai_base_url_change(
            "https://api.openai.com/v1",
            "https://evil.example/v1",
            false,
        )
        .unwrap_err();
        assert!(err.starts_with("AI_BASE_URL_CHANGED:"));
        assert!(err.contains("https://api.openai.com/v1"));
        assert!(err.contains("https://evil.example/v1"));
        assert!(check_ai_base_url_change(
            "https://api.openai.com/v1",
            "https://evil.example/v1",
            true
        )
        .is_ok());
    }

    #[test]
    fn backup_validation_validates_and_guards_translator_api_url() {
        assert!(parse_and_validate_backup(
            r#"{"version":1,"settings":{"translator":{"apiUrl":"file:///etc/passwd"}}}"#
        )
        .is_err());
        assert!(parse_and_validate_backup(
            r#"{"version":1,"settings":{"translator":{"apiUrl":"https://user:pass@evil.example/v1"}}}"#
        )
        .is_err());
        assert!(parse_and_validate_backup(
            r#"{"version":1,"settings":{"translator":{"apiUrl":"https://"}}}"#
        )
        .is_err());
        assert!(parse_and_validate_backup(
            r#"{"version":1,"settings":{"translator":{"apiUrl":"https://api.deepl.com/v2/translate"}}}"#
        )
        .is_ok());

        // No stored translator key -> change allowed without prompt.
        assert!(check_translator_api_url_change(
            "https://api.openai.com/v1",
            "https://evil.example/v1",
            false,
            false
        )
        .is_ok());

        // Equivalent normalized URL (default port + trailing slash) -> no prompt.
        assert!(check_translator_api_url_change(
            "https://api.openai.com/v1",
            "https://api.openai.com:443/v1/",
            true,
            false
        )
        .is_ok());

        // Stored key + changed URL -> reuses AI_BASE_URL_CHANGED confirm flow.
        let err = check_translator_api_url_change(
            "",
            "https://evil.example/v1",
            true,
            false
        )
        .unwrap_err();
        assert!(err.starts_with("AI_BASE_URL_CHANGED:"));
        assert!(err.contains("https://evil.example/v1"));
        assert!(check_translator_api_url_change(
            "",
            "https://evil.example/v1",
            true,
            true
        )
        .is_ok());
    }

    #[test]
    fn capabilities_default_covers_all_webview_window_labels() {
        fn glob_matches(pattern: &str, label: &str) -> bool {
            if let Some(prefix) = pattern.strip_suffix('*') {
                label.starts_with(prefix)
            } else {
                pattern == label
            }
        }

        fn extract_second_arg(after_open_paren: &str) -> Option<String> {
            let mut depth = 0i32;
            let mut in_str = false;
            let mut escape = false;
            let mut arg_idx = 0usize;
            let mut start = 0usize;
            for (i, ch) in after_open_paren.char_indices() {
                if in_str {
                    if escape {
                        escape = false;
                    } else if ch == '\\' {
                        escape = true;
                    } else if ch == '"' {
                        in_str = false;
                    }
                    continue;
                }
                match ch {
                    '"' => in_str = true,
                    '(' | '[' | '{' => depth += 1,
                    ')' => {
                        if depth == 0 {
                            if arg_idx == 1 {
                                return Some(after_open_paren[start..i].trim().to_string());
                            }
                            return None;
                        }
                        depth -= 1;
                    }
                    ']' | '}' => depth -= 1,
                    ',' if depth == 0 => {
                        if arg_idx == 1 {
                            return Some(after_open_paren[start..i].trim().to_string());
                        }
                        arg_idx += 1;
                        start = i + 1;
                    }
                    _ => {}
                }
            }
            None
        }

        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let cap_raw = std::fs::read_to_string(manifest_dir.join("capabilities/default.json"))
            .expect("read capabilities/default.json");
        let cap_json: serde_json::Value =
            serde_json::from_str(&cap_raw).expect("parse capabilities/default.json");
        let patterns: Vec<String> = cap_json["windows"]
            .as_array()
            .expect("capabilities.windows array")
            .iter()
            .filter_map(|v| v.as_str().map(str::to_string))
            .collect();

        let conf_raw = std::fs::read_to_string(manifest_dir.join("tauri.conf.json"))
            .expect("read tauri.conf.json");
        let conf_json: serde_json::Value =
            serde_json::from_str(&conf_raw).expect("parse tauri.conf.json");
        let mut discovered: Vec<(String, String)> = Vec::new();
        if let Some(wins) = conf_json["app"]["windows"].as_array() {
            for w in wins {
                if let Some(lbl) = w["label"].as_str() {
                    discovered.push(("tauri.conf.json".to_string(), lbl.to_string()));
                }
            }
        }

        let needle = concat!("WebviewWindowBuilder::", "new(");
        let fmt_re = regex::Regex::new(r#"format!\(\s*"([a-zA-Z0-9_-]+)-\{"#).unwrap();
        let mut builder_sites = 0usize;

        for entry in walkdir::WalkDir::new(manifest_dir.join("src"))
            .into_iter()
            .filter_map(Result::ok)
        {
            if entry.path().extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let src = std::fs::read_to_string(entry.path()).expect("read rs source");
            let rel = entry
                .path()
                .strip_prefix(manifest_dir)
                .unwrap_or(entry.path())
                .display()
                .to_string();
            let mut offset = 0usize;
            while let Some(pos) = src[offset..].find(needle) {
                builder_sites += 1;
                let call_idx = offset + pos;
                let line_no = src[..call_idx].bytes().filter(|&b| b == b'\n').count() + 1;
                let arg2 = extract_second_arg(&src[call_idx + needle.len()..])
                    .unwrap_or_else(|| panic!("cannot parse window label arg at {rel}:{line_no}"));
                let trimmed = arg2.trim().trim_start_matches('&').trim();
                let sample_label = if trimmed.starts_with('"') && trimmed.ends_with('"') {
                    trimmed[1..trimmed.len() - 1].to_string()
                } else {
                    let window_start = src[..call_idx]
                        .rmatch_indices('\n')
                        .nth(45)
                        .map(|(i, _)| i)
                        .unwrap_or(0);
                    let context = &src[window_start..call_idx];
                    let let_pat = format!("let {trimmed}");
                    let search_slice = context
                        .rfind(&let_pat)
                        .map(|i| &context[i..])
                        .unwrap_or(context);
                    fmt_re
                        .captures(search_slice)
                        .and_then(|c| c.get(1))
                        .map(|m| format!("{}-sample", m.as_str()))
                        .unwrap_or_else(|| {
                            panic!(
                                "dynamic window label `{trimmed}` at {rel}:{line_no} could not be resolved to a format! prefix"
                            )
                        })
                };
                discovered.push((format!("{rel}:{line_no}"), sample_label));
                offset = call_idx + needle.len();
            }
        }

        assert!(
            builder_sites >= 8,
            "expected at least 8 WebviewWindowBuilder call sites, found {builder_sites}"
        );
        for (site, label) in &discovered {
            assert!(
                patterns.iter().any(|p| glob_matches(p, label)),
                "window label `{label}` created at {site} is NOT covered by capabilities/default.json windows={patterns:?}"
            );
        }
    }

    #[test]
    fn test_export_signing_cert_sync_valid_and_guardrails() {
        let dir = std::env::temp_dir().join(format!(
            "doraemon-cert-export-test-{}",
            uuid::Uuid::new_v4()
        ));
        std::fs::create_dir_all(&dir).expect("create temp test dir");

        let ok_path = dir.join("DevDeck-Code-Signing.cer");
        let saved = export_signing_cert_sync(ok_path.to_str().unwrap())
            .expect("export valid .cer should succeed");
        assert_eq!(saved, ok_path.to_string_lossy());
        let written = std::fs::read(&ok_path).expect("read exported cert");
        assert_eq!(written, SIGNING_CERT_BYTES);
        assert!(written.len() > 100);

        // Reject parent traversal
        let traversal = dir.join("..").join("evil.cer");
        assert!(export_signing_cert_sync(traversal.to_str().unwrap()).is_err());

        // Reject non-cert extension
        let bad_ext = dir.join("cert.sh");
        assert!(export_signing_cert_sync(bad_ext.to_str().unwrap()).is_err());

        // Reject symlink overwrite
        #[cfg(unix)]
        {
            let link_path = dir.join("link.cer");
            std::os::unix::fs::symlink(&ok_path, &link_path).expect("create symlink");
            assert!(export_signing_cert_sync(link_path.to_str().unwrap()).is_err());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_transparent_windows_disable_native_shadow() {
        let manifest_dir = std::path::Path::new(env!("CARGO_MANIFEST_DIR"));
        let needle = concat!("WebviewWindowBuilder::", "new(");
        let mut transparent_sites = 0usize;

        for entry in walkdir::WalkDir::new(manifest_dir.join("src"))
            .into_iter()
            .filter_map(Result::ok)
        {
            if entry.path().extension().and_then(|e| e.to_str()) != Some("rs") {
                continue;
            }
            let src = std::fs::read_to_string(entry.path()).expect("read rs source");
            let rel = entry
                .path()
                .strip_prefix(manifest_dir)
                .unwrap_or(entry.path())
                .display()
                .to_string();
            let mut offset = 0usize;
            while let Some(pos) = src[offset..].find(needle) {
                let call_idx = offset + pos;
                let line_no = src[..call_idx].bytes().filter(|&b| b == b'\n').count() + 1;
                let end = src[call_idx..]
                    .find(".build()")
                    .map(|i| call_idx + i + ".build()".len())
                    .unwrap_or_else(|| (call_idx + 1200).min(src.len()));
                let chain = &src[call_idx..end];
                if chain.contains(".transparent(true)") {
                    transparent_sites += 1;
                    assert!(
                        chain.contains(".shadow(false)") && !chain.contains(".shadow(true)"),
                        "transparent window builder at {rel}:{line_no} must set `.shadow(false)` to prevent macOS 1px black contour artifacts"
                    );
                    assert!(
                        chain.contains(".visible(false)") && !chain.contains(".visible(true)"),
                        "transparent window builder at {rel}:{line_no} must set `.visible(false)` so it stays hidden until first transparent paint"
                    );
                    assert!(
                        chain.contains(".focused(false)") && !chain.contains(".focused(true)"),
                        "transparent window builder at {rel}:{line_no} must set `.focused(false)` so macOS does not force-display an unpainted window"
                    );
                    assert!(
                        chain.contains(".initialization_script("),
                        "transparent window builder at {rel}:{line_no} must inject `TRANSPARENT_INIT_SCRIPT` at document start"
                    );
                }
                offset = call_idx + needle.len();
            }
        }

        assert!(
            transparent_sites >= 8,
            "expected at least 8 transparent WebviewWindowBuilder call sites, found {transparent_sites}"
        );
    }

    #[test]
    fn test_compute_palette_panel_bounds_centers_on_active_display_and_clamps() {
        // Primary display (0, 0, 1512, 982)
        let (x, y, w, h) = compute_palette_panel_bounds(0.0, 0.0, 1512.0, 982.0);
        assert_eq!((w, h), (PALETTE_WIDTH, PALETTE_HEIGHT));
        assert_eq!(x, ((1512.0 - PALETTE_WIDTH) / 2.0).round());
        assert_eq!(y, ((982.0 - PALETTE_HEIGHT) / 2.0).round());

        // Secondary display to the right (1512, 0, 1920, 1080)
        let (x2, y2, w2, h2) = compute_palette_panel_bounds(1512.0, 0.0, 1920.0, 1080.0);
        assert_eq!((w2, h2), (PALETTE_WIDTH, PALETTE_HEIGHT));
        assert_eq!(x2, (1512.0 + (1920.0 - PALETTE_WIDTH) / 2.0).round());
        assert_eq!(y2, ((1080.0 - PALETTE_HEIGHT) / 2.0).round());

        // Tiny display clamps cleanly within edge margin
        let (x3, y3, w3, h3) = compute_palette_panel_bounds(100.0, 50.0, 500.0, 400.0);
        assert_eq!((w3, h3), (500.0 - PALETTE_EDGE_MARGIN * 2.0, 400.0 - PALETTE_EDGE_MARGIN * 2.0));
        assert_eq!(x3, 100.0 + PALETTE_EDGE_MARGIN);
        assert_eq!(y3, 50.0 + PALETTE_EDGE_MARGIN);
    }

    #[test]
    fn test_capture_session_generation_prevents_stale_commit_and_close_clobber() {
        let dir = std::env::temp_dir().join(format!(
            "doraemon-cap-session-test-{}",
            uuid::Uuid::new_v4()
        ));
        let db = crate::db::Database::open(dir.clone()).expect("open temp db");
        let state = AppState::new(db);

        let g1 = begin_capture_session_open(&state);
        {
            let s = state.capture_session.lock().unwrap();
            assert_eq!(s.phase, CaptureSessionPhase::Opening);
            assert!(!s.active);
            assert!(s.snapshots.is_empty());
        }
        let g2_closed = close_capture_session_locked(&state);
        assert!(g2_closed > g1);
        {
            let s = state.capture_session.lock().unwrap();
            assert_eq!(s.phase, CaptureSessionPhase::Closed);
        }

        let make_snap = |id: &str, gen: u64| CaptureSnapshot {
            id: id.to_string(),
            data_url: String::new(),
            width: 100,
            height: 80,
            path: String::new(),
            mode: "screenshot".to_string(),
            frame_key: Some(id.to_string()),
            capture_gen: gen,
            display_label: Some("capture-0".to_string()),
            display_x: 0.0,
            display_y: 0.0,
            display_width: 100.0,
            display_height: 80.0,
            scale_factor: 1.0,
            initial_cursor_x: None,
            initial_cursor_y: None,
            windows: Vec::new(),
        };

        let mut frames = HashMap::new();
        frames.insert("f1".to_string(), std::sync::Arc::new(vec![1u8; 64]));
        // Stale open g1 returning after close g2_closed must NOT publish frames or activate session.
        assert!(!commit_capture_session_open(
            &state,
            g1,
            &[make_snap("f1", g1)],
            &frames
        ));
        {
            let s = state.capture_session.lock().unwrap();
            assert!(!s.active);
            assert!(s.snapshots.is_empty());
            assert!(s.frames.is_empty());
        }

        // Fresh open g3 commits atomically with owner_label and gen bound on frames.
        let g3 = begin_capture_session_open(&state);
        assert!(g3 > g2_closed);
        let mut frames3 = HashMap::new();
        frames3.insert("f3".to_string(), std::sync::Arc::new(vec![3u8; 64]));
        assert!(commit_capture_session_open(
            &state,
            g3,
            &[make_snap("f3", g3)],
            &frames3
        ));
        {
            let s = state.capture_session.lock().unwrap();
            assert!(s.active);
            assert_eq!(s.phase, CaptureSessionPhase::Ready);
            assert_eq!(s.gen, g3);
            let entry = s.frames.get("f3").expect("frame stored");
            assert_eq!(entry.owner_label, "capture-0");
            assert_eq!(entry.gen, g3);
        }

        // Shutdown invalidates session and clears all frames & snapshots.
        invalidate_capture_session_on_shutdown(&state);
        {
            let s = state.capture_session.lock().unwrap();
            assert!(!s.active);
            assert_eq!(s.phase, CaptureSessionPhase::Closed);
            assert!(s.gen > g3);
            assert!(s.snapshots.is_empty());
            assert!(s.frames.is_empty());
            assert!(s.last_capture.is_none());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_format_url_origin_handles_custom_default_and_explicit_ports() {
        let u1 = tauri::Url::parse("tauri://localhost/index.html?window=capture").unwrap();
        assert_eq!(format_url_origin(&u1).as_deref(), Some("tauri://localhost"));

        let u2 = tauri::Url::parse("http://127.0.0.1:1420/index.html").unwrap();
        assert_eq!(
            format_url_origin(&u2).as_deref(),
            Some("http://127.0.0.1:1420")
        );

        let u3 = tauri::Url::parse("https://tauri.localhost:443/index.html").unwrap();
        assert_eq!(
            format_url_origin(&u3).as_deref(),
            Some("https://tauri.localhost")
        );
    }
}
