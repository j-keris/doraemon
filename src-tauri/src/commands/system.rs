use crate::commands::capture::{
    capture_all_displays_sync, current_cursor_global_dip, inspect_ui_element_chain,
    normalize_hex_color,
};
use crate::db::{command_exists, AppState};
use crate::models::{
    AppSettings, CaptureRect, CaptureSnapshot, ColorHistoryItem, HostsProfile,
    MenubarStatusSnapshot, PermissionStatus, PlatformInfo, SnippetItem, StickyNote,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::collections::HashSet;
#[cfg(not(target_os = "windows"))]
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI32, AtomicI64, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

static LAST_PALETTE_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static LAST_CLIPBOARD_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static CLIPBOARD_SUPPRESS_BLUR_UNTIL_MS: AtomicI64 = AtomicI64::new(0);
static CLIPBOARD_TARGET_PID: AtomicI32 = AtomicI32::new(0);
static CLIPBOARD_PINNED: AtomicBool = AtomicBool::new(false);
static CLIPBOARD_EXPANDED: AtomicBool = AtomicBool::new(false);
static CLIPBOARD_PASTE_STACK_ACTIVE: AtomicBool = AtomicBool::new(false);
const CLIPBOARD_COMPACT_WIDTH: f64 = 460.0;
const CLIPBOARD_COMPACT_HEIGHT: f64 = 800.0;
const CLIPBOARD_EXPANDED_WIDTH: f64 = 680.0;
const CLIPBOARD_EXPANDED_HEIGHT: f64 = 800.0;
const CLIPBOARD_EDGE_MARGIN: f64 = 12.0;
static LAST_MENUBAR_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static LAST_MENUBAR_HIDE_MS: AtomicI64 = AtomicI64::new(0);
const MENUBAR_WIDTH: f64 = 340.0;
const MENUBAR_HEIGHT: f64 = 368.0;
const MENUBAR_BLUR_DEBOUNCE_MS: i64 = 240;
const MENUBAR_REOPEN_GUARD_MS: i64 = 180;
static CAPTURE_HID_MAIN: AtomicBool = AtomicBool::new(false);
static CAPTURE_GEN: AtomicU64 = AtomicU64::new(0);
static CAPTURE_DESTROYING: AtomicBool = AtomicBool::new(false);
static CAPTURE_POOL_GEN: AtomicU64 = AtomicU64::new(0);
const PALETTE_BLUR_DEBOUNCE_MS: i64 = 300;
const OVERLAY_IDLE_TIMEOUT_SECS: u64 = 300;
const MAX_IMPORT_JSON_BYTES: usize = 10 * 1024 * 1024;

fn is_capture_label(label: &str) -> bool {
    label == "capture" || label.starts_with("capture-")
}

/// Returns true while the overlay pool is intentionally destroying stale/idle `capture-*` windows.
pub fn is_destroying_capture_pool() -> bool {
    CAPTURE_DESTROYING.load(Ordering::SeqCst)
}

fn destroy_capture_windows(app: &AppHandle, labels: &[String]) {
    if labels.is_empty() {
        return;
    }
    struct ResetGuard;
    impl Drop for ResetGuard {
        fn drop(&mut self) {
            CAPTURE_DESTROYING.store(false, Ordering::SeqCst);
        }
    }
    CAPTURE_DESTROYING.store(true, Ordering::SeqCst);
    let _reset = ResetGuard;
    for label in labels {
        if let Some(win) = app.get_webview_window(label) {
            if win.destroy().is_err() {
                let _ = win.close();
            }
        }
    }
}

#[cfg(target_os = "macos")]
#[link(name = "objc", kind = "dylib")]
extern "C" {
    fn sel_registerName(name: *const std::ffi::c_char) -> *mut std::ffi::c_void;
    fn objc_msgSend();
    fn objc_autoreleasePoolPush() -> *mut std::ffi::c_void;
    fn objc_autoreleasePoolPop(pool: *mut std::ffi::c_void);
}

/// Elevate a macOS capture overlay `NSWindow` to `NSScreenSaverWindowLevel` (1000) so it covers
/// the menu bar (24), Dock (20), and fullscreen Spaces without casting a drop shadow.
#[cfg(target_os = "macos")]
fn elevate_mac_capture_window(win: &tauri::WebviewWindow) {
    use std::ffi::c_void;
    const NS_SCREEN_SAVER_WINDOW_LEVEL: isize = 1000;
    // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | IgnoresCycle (1<<6) | FullScreenAuxiliary (1<<8)
    const COLLECTION_BEHAVIOR: usize = (1 << 0) | (1 << 4) | (1 << 6) | (1 << 8);

    let win_main = win.clone();
    let _ = win.run_on_main_thread(move || {
        let Ok(ns_win) = win_main.ns_window() else {
            return;
        };
        if ns_win.is_null() {
            return;
        }
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let sel_level = sel_registerName(c"setLevel:".as_ptr());
            let send_level: unsafe extern "C" fn(*mut c_void, *mut c_void, isize) =
                std::mem::transmute(objc_msgSend as *const ());
            send_level(ns_win, sel_level, NS_SCREEN_SAVER_WINDOW_LEVEL);

            let sel_behavior = sel_registerName(c"setCollectionBehavior:".as_ptr());
            let send_behavior: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) =
                std::mem::transmute(objc_msgSend as *const ());
            send_behavior(ns_win, sel_behavior, COLLECTION_BEHAVIOR);

            let sel_shadow = sel_registerName(c"setHasShadow:".as_ptr());
            let send_shadow: unsafe extern "C" fn(*mut c_void, *mut c_void, i8) =
                std::mem::transmute(objc_msgSend as *const ());
            send_shadow(ns_win, sel_shadow, 0);
            objc_autoreleasePoolPop(pool);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn elevate_mac_capture_window(_win: &tauri::WebviewWindow) {}

/// Keep the macOS menu bar popover floating above normal and fullscreen Spaces without switching desktops.
#[cfg(target_os = "macos")]
fn configure_mac_menubar_window(win: &tauri::WebviewWindow) {
    use std::ffi::c_void;
    const NS_STATUS_WINDOW_LEVEL: isize = 25;
    // CanJoinAllSpaces (1<<0) | Transient (1<<3) | Stationary (1<<4) | FullScreenAuxiliary (1<<8)
    const COLLECTION_BEHAVIOR: usize = (1 << 0) | (1 << 3) | (1 << 4) | (1 << 8);

    let win_main = win.clone();
    let _ = win.run_on_main_thread(move || {
        let Ok(ns_win) = win_main.ns_window() else {
            return;
        };
        if ns_win.is_null() {
            return;
        }
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let sel_level = sel_registerName(c"setLevel:".as_ptr());
            let send_level: unsafe extern "C" fn(*mut c_void, *mut c_void, isize) =
                std::mem::transmute(objc_msgSend as *const ());
            send_level(ns_win, sel_level, NS_STATUS_WINDOW_LEVEL);

            let sel_behavior = sel_registerName(c"setCollectionBehavior:".as_ptr());
            let send_behavior: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) =
                std::mem::transmute(objc_msgSend as *const ());
            send_behavior(ns_win, sel_behavior, COLLECTION_BEHAVIOR);
            objc_autoreleasePoolPop(pool);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn configure_mac_menubar_window(_win: &tauri::WebviewWindow) {}

/// Hide all pooled capture overlays, drop cached base64 snapshots from Rust/WebView memory,
/// optionally restore `main`, and schedule automatic destruction after 5 minutes of inactivity.
pub fn hide_all_capture_windows_internal(app: &AppHandle, restore_main: bool) {
    for (label, win) in app.webview_windows() {
        if is_capture_label(&label) {
            let _ = win.hide();
        }
    }

    if let Ok(mut map) = app.state::<AppState>().capture_snapshots.lock() {
        map.clear();
    }
    let _ = app.emit("doraemon://capture-cleared", ());

    let was_hidden = CAPTURE_HID_MAIN.swap(false, Ordering::SeqCst);
    if restore_main && was_hidden {
        restore_main_window_if_hidden(app);
    }

    let pool_gen = CAPTURE_POOL_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    let app_for_timer = app.clone();
    tauri::async_runtime::spawn(async move {
        tokio::time::sleep(Duration::from_secs(OVERLAY_IDLE_TIMEOUT_SECS)).await;
        if CAPTURE_POOL_GEN.load(Ordering::SeqCst) != pool_gen {
            return;
        }
        let hidden_labels: Vec<String> = app_for_timer
            .webview_windows()
            .into_iter()
            .filter(|(label, win)| is_capture_label(label) && !win.is_visible().unwrap_or(false))
            .map(|(label, _)| label)
            .collect();
        destroy_capture_windows(&app_for_timer, &hidden_labels);
    });
}

fn restore_main_window_if_hidden(app: &AppHandle) {
    if let Some(main) = app.get_webview_window("main") {
        if !main.is_visible().unwrap_or(false) {
            let _ = main.unminimize();
            let _ = main.show();
        }
    }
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
}

#[cfg(target_os = "macos")]
fn probe_macos_accessibility() -> bool {
    unsafe { AXIsProcessTrusted() != 0 }
}

#[cfg(target_os = "macos")]
fn probe_macos_screen_recording() -> bool {
    unsafe { CGPreflightScreenCaptureAccess() }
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
    settings.ai.selection_ignored_apps = settings
        .ai
        .selection_ignored_apps
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    settings
}

fn sync_autostart_best_effort(app: &AppHandle, enabled: bool) {
    let manager = app.autolaunch();
    if enabled {
        let _ = manager.enable();
    } else {
        let _ = manager.disable();
    }
}

pub fn show_main_window_internal(app: &AppHandle, tool_id: Option<String>) -> Result<(), String> {
    CAPTURE_HID_MAIN.store(false, Ordering::SeqCst);
    let win = app
        .get_webview_window("main")
        .ok_or_else(|| "主窗口不存在".to_string())?;
    let _ = win.unminimize();
    win.show().map_err(|e| format!("显示主窗口失败: {e}"))?;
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

pub fn toggle_palette_window_internal(app: &AppHandle) -> Result<(), String> {
    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(win) = app.get_webview_window("palette") {
        if win.is_visible().unwrap_or(false) {
            win.hide().map_err(|e| format!("隐藏命令面板失败: {e}"))?;
        } else {
            LAST_PALETTE_SHOW_MS.store(now_ms, Ordering::SeqCst);
            let _ = win.center();
            win.show().map_err(|e| format!("显示命令面板失败: {e}"))?;
            win.set_focus()
                .map_err(|e| format!("聚焦命令面板失败: {e}"))?;
        }
        return Ok(());
    }

    LAST_PALETTE_SHOW_MS.store(now_ms, Ordering::SeqCst);
    let win = WebviewWindowBuilder::new(
        app,
        "palette",
        WebviewUrl::App("index.html?window=palette".into()),
    )
    .title("Doraemon 命令面板")
    .inner_size(680.0, 460.0)
    .center()
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(true)
    .focused(true)
    .build()
    .map_err(|e| format!("创建命令面板窗口失败: {e}"))?;

    let win_for_blur = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            // Debounce transient macOS blur events fired immediately after creating/showing a frameless window.
            let elapsed =
                chrono::Utc::now().timestamp_millis() - LAST_PALETTE_SHOW_MS.load(Ordering::SeqCst);
            if elapsed > PALETTE_BLUR_DEBOUNCE_MS {
                let _ = win_for_blur.hide();
            }
        }
    });

    let _ = win.set_focus();
    Ok(())
}

/// Elevate the floating clipboard panel to NSPopUpMenuWindowLevel (101) so it appears
/// over normal and fullscreen Spaces without casting an OS frame shadow (matches devoo panel-window.js).
#[cfg(target_os = "macos")]
fn configure_mac_clipboard_window(win: &tauri::WebviewWindow) {
    use std::ffi::c_void;
    const NS_POP_UP_MENU_WINDOW_LEVEL: isize = 101;
    // CanJoinAllSpaces (1<<0) | Stationary (1<<4) | FullScreenAuxiliary (1<<8)
    const COLLECTION_BEHAVIOR: usize = (1 << 0) | (1 << 4) | (1 << 8);

    let win_main = win.clone();
    let _ = win.run_on_main_thread(move || {
        let Ok(ns_win) = win_main.ns_window() else {
            return;
        };
        if ns_win.is_null() {
            return;
        }
        unsafe {
            let pool = objc_autoreleasePoolPush();
            let sel_level = sel_registerName(c"setLevel:".as_ptr());
            let send_level: unsafe extern "C" fn(*mut c_void, *mut c_void, isize) =
                std::mem::transmute(objc_msgSend as *const ());
            send_level(ns_win, sel_level, NS_POP_UP_MENU_WINDOW_LEVEL);

            let sel_behavior = sel_registerName(c"setCollectionBehavior:".as_ptr());
            let send_behavior: unsafe extern "C" fn(*mut c_void, *mut c_void, usize) =
                std::mem::transmute(objc_msgSend as *const ());
            send_behavior(ns_win, sel_behavior, COLLECTION_BEHAVIOR);

            let sel_shadow = sel_registerName(c"setHasShadow:".as_ptr());
            let send_shadow: unsafe extern "C" fn(*mut c_void, *mut c_void, i8) =
                std::mem::transmute(objc_msgSend as *const ());
            send_shadow(ns_win, sel_shadow, 0);
            objc_autoreleasePoolPop(pool);
        }
    });
}

#[cfg(not(target_os = "macos"))]
fn configure_mac_clipboard_window(_win: &tauri::WebviewWindow) {}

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
    CLIPBOARD_EXPANDED.store(false, Ordering::SeqCst);
    CLIPBOARD_PASTE_STACK_ACTIVE.store(false, Ordering::SeqCst);
    if let Some(win) = app.get_webview_window("clipboard") {
        if win.is_visible().unwrap_or(false) {
            let _ = win.hide();
        }
    }
    if restore_focus {
        let pid = CLIPBOARD_TARGET_PID.load(Ordering::SeqCst);
        if pid > 0 && pid as u32 != std::process::id() {
            let _ = crate::commands::clipboard::macos_activate_pid(pid);
        }
    }
}

#[cfg(target_os = "macos")]
pub fn show_clipboard_window_preserve_target(app: &AppHandle) {
    let _ = show_clipboard_window_with_options(app, true);
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ClipboardWindowOpenedPayload {
    opened_at: i64,
    accessibility_trusted: bool,
    pinned: bool,
    has_target_app: bool,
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

    let payload = ClipboardWindowOpenedPayload {
        opened_at: now_ms,
        accessibility_trusted: crate::commands::clipboard::macos_can_post_events(false),
        pinned: CLIPBOARD_PINNED.load(Ordering::SeqCst),
        has_target_app: CLIPBOARD_TARGET_PID.load(Ordering::SeqCst) > 0,
    };

    CLIPBOARD_EXPANDED.store(false, Ordering::SeqCst);
    LAST_CLIPBOARD_SHOW_MS.store(now_ms, Ordering::SeqCst);
    suppress_clipboard_blur(320);

    if let Some(win) = app.get_webview_window("clipboard") {
        apply_clipboard_panel_bounds(app, &win, None, false);
        let _ = win.set_visible_on_all_workspaces(true);
        configure_mac_clipboard_window(&win);
        win.show()
            .map_err(|e| format!("显示剪贴板浮窗失败: {e}"))?;
        win.set_focus()
            .map_err(|e| format!("聚焦剪贴板浮窗失败: {e}"))?;
        let _ = app.emit_to("clipboard", "doraemon://clipboard-window-opened", payload);
        return Ok(());
    }

    let (init_x, init_y, init_w, init_h) = resolve_clipboard_work_area(app, None)
        .map(|(wx, wy, ww, wh)| compute_clipboard_panel_bounds(wx, wy, ww, wh, false))
        .unwrap_or((0.0, 0.0, CLIPBOARD_COMPACT_WIDTH, CLIPBOARD_COMPACT_HEIGHT));

    let mut builder = WebviewWindowBuilder::new(
        app,
        "clipboard",
        WebviewUrl::App("index.html?window=clipboard".into()),
    )
    .title("Doraemon 剪贴板")
    .inner_size(init_w, init_h)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(true);

    if resolve_clipboard_work_area(app, None).is_some() {
        builder = builder.position(init_x, init_y);
    } else {
        builder = builder.center();
    }

    let win = builder
        .build()
        .map_err(|e| format!("创建剪贴板浮窗失败: {e}"))?;

    let _ = win.set_visible_on_all_workspaces(true);
    configure_mac_clipboard_window(&win);

    let app_for_blur = app.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            let now = chrono::Utc::now().timestamp_millis();
            let elapsed = now - LAST_CLIPBOARD_SHOW_MS.load(Ordering::SeqCst);
            if elapsed <= PALETTE_BLUR_DEBOUNCE_MS
                || now < CLIPBOARD_SUPPRESS_BLUR_UNTIL_MS.load(Ordering::SeqCst)
                || CLIPBOARD_PINNED.load(Ordering::SeqCst)
                || CLIPBOARD_PASTE_STACK_ACTIVE.load(Ordering::SeqCst)
            {
                return;
            }
            hide_clipboard_window_internal(&app_for_blur, false);
        }
    });

    let _ = win.set_focus();
    let _ = app.emit_to("clipboard", "doraemon://clipboard-window-opened", payload);
    Ok(())
}

pub fn toggle_clipboard_window_internal(app: &AppHandle) -> Result<(), String> {
    if let Some(win) = app.get_webview_window("clipboard") {
        if win.is_visible().unwrap_or(false) {
            hide_clipboard_window_internal(app, true);
            return Ok(());
        }
    }
    show_clipboard_window_with_options(app, false)
}

fn position_menubar_window(app: &AppHandle, win: &tauri::WebviewWindow, anchor: Option<tauri::Rect>) {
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
            let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
            return;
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
        let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(x, y)));
    }
}

pub fn hide_menubar_window_internal(app: &AppHandle) {
    if let Some(win) = app.get_webview_window("menubar") {
        if win.is_visible().unwrap_or(false) {
            LAST_MENUBAR_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
            let _ = win.hide();
        }
    }
}

pub fn toggle_menubar_window_internal(
    app: &AppHandle,
    anchor: Option<tauri::Rect>,
) -> Result<(), String> {
    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(win) = app.get_webview_window("menubar") {
        if win.is_visible().unwrap_or(false) {
            LAST_MENUBAR_HIDE_MS.store(now_ms, Ordering::SeqCst);
            win.hide().map_err(|e| format!("隐藏菜单栏面板失败: {e}"))?;
            return Ok(());
        }
        // Prevent reopen flicker when macOS blurs & hides the popover right before delivering the tray click.
        if now_ms - LAST_MENUBAR_HIDE_MS.load(Ordering::SeqCst) < MENUBAR_REOPEN_GUARD_MS {
            return Ok(());
        }
        LAST_MENUBAR_SHOW_MS.store(now_ms, Ordering::SeqCst);
        position_menubar_window(app, &win, anchor);
        let _ = win.set_visible_on_all_workspaces(true);
        configure_mac_menubar_window(&win);
        win.show().map_err(|e| format!("显示菜单栏面板失败: {e}"))?;
        let _ = win.set_focus();
        let _ = app.emit("doraemon://menubar-opened", now_ms);
        return Ok(());
    }

    LAST_MENUBAR_SHOW_MS.store(now_ms, Ordering::SeqCst);
    let win = WebviewWindowBuilder::new(
        app,
        "menubar",
        WebviewUrl::App("index.html?window=menubar".into()),
    )
    .title("Doraemon 菜单栏")
    .inner_size(MENUBAR_WIDTH, MENUBAR_HEIGHT)
    .visible(false)
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(true)
    .build()
    .map_err(|e| format!("创建菜单栏面板失败: {e}"))?;

    let _ = win.set_visible_on_all_workspaces(true);
    configure_mac_menubar_window(&win);
    position_menubar_window(app, &win, anchor);

    let win_for_blur = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            let now = chrono::Utc::now().timestamp_millis();
            if now - LAST_MENUBAR_SHOW_MS.load(Ordering::SeqCst) > MENUBAR_BLUR_DEBOUNCE_MS {
                LAST_MENUBAR_HIDE_MS.store(now, Ordering::SeqCst);
                let _ = win_for_blur.hide();
            }
        }
    });

    win.show().map_err(|e| format!("显示菜单栏面板失败: {e}"))?;
    let _ = win.set_focus();
    let _ = app.emit("doraemon://menubar-opened", now_ms);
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
pub fn apply_window_preset_internal(preset: &str) -> Result<String, String> {
    // Validate preset immediately before touching Accessibility / osascript.
    let _ = compute_preset_frame(preset, 0, 0, 1920, 1080)?;

    if !probe_macos_accessibility() {
        return Err(
            "需要 macOS「辅助功能」权限才能移动和调整窗口，请在「系统设置 → 隐私与安全性 → 辅助功能」中授权 Doraemon"
                .to_string(),
        );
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
pub fn get_settings(state: State<'_, AppState>) -> AppSettings {
    state.db.load_settings()
}

#[tauri::command]
pub fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: AppSettings,
) -> Result<AppSettings, String> {
    let prev = state.db.load_settings();
    let mut cleaned = sanitize_settings(settings);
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
    state.db.save_settings(&cleaned)?;
    let warnings = crate::shortcuts::apply_shortcuts(&app, &cleaned.shortcuts);
    sync_autostart_best_effort(&app, cleaned.launch_at_login);
    crate::tray::apply_menubar_config(&app, &cleaned.menubar);
    if prev.sync.enabled != cleaned.sync.enabled
        || prev.sync.listen_port != cleaned.sync.listen_port
    {
        crate::commands::sync::reconfigure_sync_service_background(app.clone());
    }
    if prev.ai.selection_enabled != cleaned.ai.selection_enabled {
        crate::commands::ai::sync_selection_monitor(&app, cleaned.ai.selection_enabled);
    }
    let _ = app.emit("doraemon://settings-changed", &cleaned);
    let _ = app.emit("doraemon://shortcut-warnings", &warnings);
    Ok(cleaned)
}

#[tauri::command]
pub fn get_platform_info(state: State<'_, AppState>) -> PlatformInfo {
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
    };

    #[cfg(not(target_os = "macos"))]
    let permissions = PermissionStatus {
        screen_recording: "not_required".to_string(),
        accessibility: "not_required".to_string(),
    };

    let has_swift = crate::commands::ocr::has_real_swift_toolchain();

    PlatformInfo {
        os: std::env::consts::OS.to_string(),
        arch: std::env::consts::ARCH.to_string(),
        permissions,
        has_ffmpeg: command_exists("ffmpeg"),
        has_tesseract: command_exists("tesseract"),
        has_swift,
        data_dir: state.db.data_dir.to_string_lossy().to_string(),
    }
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
            "notifications" => "x-apple.systempreferences:com.apple.preference.notifications",
            other => return Err(format!("不支持的权限设置类型: {other}")),
        };
        let out = Command::new("/usr/bin/open")
            .arg(url)
            .output()
            .map_err(|e| format!("打开系统设置失败: {e}"))?;
        if !out.status.success() {
            let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
            return Err(format!("无法跳转到系统设置: {stderr}"));
        }
        Ok(())
    }

    #[cfg(not(target_os = "macos"))]
    {
        let _ = kind;
        Err("仅 macOS 支持跳转到系统隐私权限设置".to_string())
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
    toggle_palette_window_internal(&app)
}

#[tauri::command]
pub async fn toggle_clipboard_window(app: AppHandle) -> Result<(), String> {
    toggle_clipboard_window_internal(&app)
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
    toggle_menubar_window_internal(&app, None)
}

#[tauri::command]
pub fn toggle_menubar_hidden_icons(app: AppHandle) -> Result<bool, String> {
    crate::tray::toggle_hidden_bar(&app)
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
pub fn expand_ibar_for_reorder(app: AppHandle, seconds: Option<u32>) -> Result<(), String> {
    crate::tray::expand_ibar_for_reorder_internal(&app, seconds.unwrap_or(20))
}

#[tauri::command]
pub fn open_menubar_settings(app: AppHandle) -> Result<(), String> {
    crate::tray::hide_ibar_window_internal(&app);
    show_main_window_internal(&app, Some("settings".to_string()))?;
    let _ = app.emit("doraemon://open-settings-tab", "menubar");
    Ok(())
}

#[tauri::command]
pub fn get_menubar_status(app: AppHandle, state: State<'_, AppState>) -> MenubarStatusSnapshot {
    let keep_awake = crate::commands::daily::get_keep_awake_status(state.clone());
    let recorder = crate::commands::media::get_recorder_status(app.clone(), state.clone());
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
}

#[tauri::command]
pub async fn open_capture_window(
    app: AppHandle,
    state: State<'_, AppState>,
    mode: String,
) -> Result<CaptureSnapshot, String> {
    let valid_mode = match mode.trim() {
        "screenshot" => "screenshot",
        "color" => "color",
        "ocr" => "ocr",
        "qr" => "qr",
        other => return Err(format!("不支持的遮罩采集模式: {other}")),
    };

    let gen = CAPTURE_GEN.fetch_add(1, Ordering::SeqCst) + 1;
    // Cancel any pending 5-minute idle pool destruction.
    CAPTURE_POOL_GEN.fetch_add(1, Ordering::SeqCst);
    let prev_hid_main = CAPTURE_HID_MAIN.swap(false, Ordering::SeqCst);

    let mut capture_was_visible = false;
    for (label, win) in app.webview_windows() {
        if is_capture_label(&label) {
            if win.is_visible().unwrap_or(false) {
                capture_was_visible = true;
            }
            let _ = win.hide();
        }
    }

    let main_was_visible = app
        .get_webview_window("main")
        .map(|w| {
            let visible = w.is_visible().unwrap_or(false);
            if visible {
                let _ = w.hide();
            }
            visible
        })
        .unwrap_or(false);

    let palette_was_visible = app
        .get_webview_window("palette")
        .map(|w| {
            let visible = w.is_visible().unwrap_or(false);
            if visible {
                let _ = w.hide();
            }
            visible
        })
        .unwrap_or(false);

    let clipboard_was_visible = app
        .get_webview_window("clipboard")
        .map(|w| {
            let visible = w.is_visible().unwrap_or(false);
            if visible {
                let _ = w.hide();
            }
            visible
        })
        .unwrap_or(false);

    let menubar_was_visible = app
        .get_webview_window("menubar")
        .map(|w| {
            let visible = w.is_visible().unwrap_or(false);
            if visible {
                LAST_MENUBAR_HIDE_MS
                    .store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
                let _ = w.hide();
            }
            visible
        })
        .unwrap_or(false);

    let hid_main = prev_hid_main || main_was_visible;

    // Wait longer when hiding app windows so macOS fade/compositor settles before snapshotting.
    let delay_ms = if capture_was_visible
        || main_was_visible
        || palette_was_visible
        || clipboard_was_visible
        || menubar_was_visible
    {
        220
    } else {
        120
    };
    tokio::time::sleep(Duration::from_millis(delay_ms)).await;

    let data_dir = state.db.data_dir.clone();
    let mode_owned = valid_mode.to_string();
    let snapshots_res =
        tokio::task::spawn_blocking(move || capture_all_displays_sync(&data_dir, &mode_owned))
            .await
            .map_err(|e| format!("全屏采样任务异常: {e}"))
            .and_then(|r| r);

    #[allow(unused_mut)]
    let mut snapshots = match snapshots_res {
        Ok(list) if !list.is_empty() => list,
        Ok(_) => {
            if hid_main && CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                restore_main_window_if_hidden(&app);
            }
            return Err("未采集到有效的显示器截图".to_string());
        }
        Err(e) => {
            if hid_main && CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                restore_main_window_if_hidden(&app);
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

    let mut active_labels = HashSet::with_capacity(snapshots.len());
    {
        if let Ok(mut map) = state.capture_snapshots.lock() {
            map.clear();
            for (idx, snap) in snapshots.iter().enumerate() {
                let label = snap
                    .display_label
                    .clone()
                    .unwrap_or_else(|| format!("capture-{idx}"));
                active_labels.insert(label.clone());
                map.insert(label, snap.clone());
            }
        }
    }
    if let Ok(mut guard) = state.last_capture.lock() {
        *guard = Some(snapshots[0].clone());
    }

    let stale_labels: Vec<String> = app
        .webview_windows()
        .into_iter()
        .map(|(label, _)| label)
        .filter(|label| is_capture_label(label) && !active_labels.contains(label))
        .collect();
    destroy_capture_windows(&app, &stale_labels);

    let cursor_dip = current_cursor_global_dip();
    let focus_label = cursor_dip
        .and_then(|(cx, cy)| {
            snapshots.iter().enumerate().find_map(|(idx, s)| {
                let inside = s.display_width > 0.0
                    && s.display_height > 0.0
                    && cx >= s.display_x
                    && cx < s.display_x + s.display_width
                    && cy >= s.display_y
                    && cy < s.display_y + s.display_height;
                inside.then(|| {
                    s.display_label
                        .clone()
                        .unwrap_or_else(|| format!("capture-{idx}"))
                })
            })
        })
        .unwrap_or_else(|| {
            snapshots[0]
                .display_label
                .clone()
                .unwrap_or_else(|| "capture-0".to_string())
        });

    CAPTURE_HID_MAIN.store(hid_main, Ordering::SeqCst);

    for (idx, snap) in snapshots.iter().enumerate() {
        let label = snap
            .display_label
            .clone()
            .unwrap_or_else(|| format!("capture-{idx}"));

        if let Some(win) = app.get_webview_window(&label) {
            if snap.display_width > 0.0 && snap.display_height > 0.0 {
                let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(
                    snap.display_x,
                    snap.display_y,
                )));
                let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(
                    snap.display_width,
                    snap.display_height,
                )));
            }
            let _ = app.emit_to(&label, "doraemon://capture-ready", snap);
            let _ = win.show();
            let _ = win.set_visible_on_all_workspaces(true);
            elevate_mac_capture_window(&win);
            continue;
        }

        let url = WebviewUrl::App(
            format!("index.html?window=capture&mode={valid_mode}&label={label}").into(),
        );
        let mut builder = WebviewWindowBuilder::new(&app, &label, url)
            .title("Doraemon Capture")
            .decorations(false)
            .transparent(true)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .shadow(false)
            .focused(label == focus_label);

        if snap.display_width > 0.0 && snap.display_height > 0.0 {
            builder = builder
                .position(snap.display_x, snap.display_y)
                .inner_size(snap.display_width, snap.display_height);
        } else {
            builder = builder.fullscreen(true);
        }

        let win = match builder.build() {
            Ok(w) => w,
            Err(e) => {
                hide_all_capture_windows_internal(&app, true);
                return Err(format!("创建全屏选区窗口 ({label}) 失败: {e}"));
            }
        };

        let _ = win.set_visible_on_all_workspaces(true);
        elevate_mac_capture_window(&win);
        let _ = app.emit_to(&label, "doraemon://capture-ready", snap);
    }

    if let Some(target_win) = app.get_webview_window(&focus_label) {
        let _ = target_win.set_focus();
    }

    Ok(snapshots[0].clone())
}

#[tauri::command]
pub fn get_last_capture(state: State<'_, AppState>) -> Option<CaptureSnapshot> {
    state.last_capture.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
pub fn get_capture_snapshot(
    state: State<'_, AppState>,
    label: Option<String>,
) -> Option<CaptureSnapshot> {
    if let Some(key) = label
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        return state
            .capture_snapshots
            .lock()
            .ok()
            .and_then(|map| map.get(key).cloned());
    }
    state
        .capture_snapshots
        .lock()
        .ok()
        .and_then(|map| map.get("capture-0").cloned())
        .or_else(|| state.last_capture.lock().ok().and_then(|g| g.clone()))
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
    tokio::task::spawn_blocking(move || {
        inspect_ui_element_chain(
            pid,
            global_x,
            global_y,
            display_x,
            display_y,
            display_width,
            display_height,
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
    let Some(win) = app.get_webview_window(trimmed) else {
        return Ok(());
    };
    if trimmed == "palette" || trimmed == "clipboard" || trimmed == "menubar" {
        if trimmed == "menubar" {
            LAST_MENUBAR_HIDE_MS.store(chrono::Utc::now().timestamp_millis(), Ordering::SeqCst);
        }
        win.hide().map_err(|e| format!("隐藏浮窗失败: {e}"))
    } else {
        win.close().map_err(|e| format!("关闭窗口失败: {e}"))
    }
}

#[tauri::command]
pub fn export_app_data(state: State<'_, AppState>) -> Result<String, String> {
    let settings = state.db.load_settings();
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;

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

#[tauri::command]
pub fn import_app_data(
    app: AppHandle,
    state: State<'_, AppState>,
    json: String,
) -> Result<(), String> {
    let backup = parse_and_validate_backup(&json)?;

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
            for s in snippets {
                tx.execute(
                    "INSERT INTO snippets (id, title, keyword, category, content, use_count, created_at, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(id) DO UPDATE SET
                        title = excluded.title,
                        keyword = excluded.keyword,
                        category = excluded.category,
                        content = excluded.content,
                        use_count = excluded.use_count,
                        updated_at = excluded.updated_at",
                    params![
                        s.id.trim(),
                        s.title.trim(),
                        s.keyword.trim(),
                        if s.category.trim().is_empty() { "通用" } else { s.category.trim() },
                        s.content,
                        s.use_count as i64,
                        s.created_at,
                        s.updated_at
                    ],
                )
                .map_err(|e| format!("导入 snippets 失败: {e}"))?;
            }
        }

        if let Some(ref notes) = backup.sticky_notes {
            for n in notes {
                tx.execute(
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
                        n.id.trim(),
                        n.title,
                        n.content,
                        if n.color.trim().is_empty() { "yellow" } else { n.color.trim() },
                        if n.pinned { 1i64 } else { 0i64 },
                        n.opacity as f64,
                        n.created_at,
                        n.updated_at
                    ],
                )
                .map_err(|e| format!("导入 stickyNotes 失败: {e}"))?;
            }
        }

        if let Some(ref colors) = backup.color_history {
            for c in colors {
                tx.execute(
                    "INSERT INTO color_history (id, hex, label, created_at)
                     VALUES (?1, ?2, ?3, ?4)
                     ON CONFLICT(id) DO UPDATE SET
                        hex = excluded.hex,
                        label = excluded.label,
                        created_at = excluded.created_at",
                    params![c.id.trim(), c.hex, c.label, c.created_at],
                )
                .map_err(|e| format!("导入 colorHistory 失败: {e}"))?;
            }
        }

        if let Some(ref profiles) = backup.hosts_profiles {
            for p in profiles {
                tx.execute(
                    "INSERT INTO hosts_profiles (id, name, content, enabled, updated_at)
                     VALUES (?1, ?2, ?3, ?4, ?5)
                     ON CONFLICT(id) DO UPDATE SET
                        name = excluded.name,
                        content = excluded.content,
                        enabled = excluded.enabled,
                        updated_at = excluded.updated_at",
                    params![
                        p.id.trim(),
                        p.name.trim(),
                        p.content,
                        if p.enabled { 1i64 } else { 0i64 },
                        p.updated_at
                    ],
                )
                .map_err(|e| format!("导入 hostsProfiles 失败: {e}"))?;
            }
        }

        tx.commit().map_err(|e| format!("提交导入事务失败: {e}"))?;
    }

    if let Some(settings) = backup.settings {
        let warnings = crate::shortcuts::apply_shortcuts(&app, &settings.shortcuts);
        sync_autostart_best_effort(&app, settings.launch_at_login);
        let _ = app.emit("doraemon://settings-changed", &settings);
        let _ = app.emit("doraemon://shortcut-warnings", &warnings);
    }

    Ok(())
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
}
