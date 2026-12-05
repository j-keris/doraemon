use crate::commands::capture::{capture_screen_sync, normalize_hex_color};
use crate::db::{command_exists, AppState};
use crate::models::{
    AppSettings, CaptureSnapshot, ColorHistoryItem, HostsProfile, PermissionStatus, PlatformInfo,
    SnippetItem, StickyNote,
};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use std::process::Command;
use std::sync::atomic::{AtomicBool, AtomicI64, AtomicU64, Ordering};
use std::time::Duration;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use tauri_plugin_autostart::ManagerExt;

static LAST_PALETTE_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static LAST_CLIPBOARD_SHOW_MS: AtomicI64 = AtomicI64::new(0);
static CAPTURE_HID_MAIN: AtomicBool = AtomicBool::new(false);
static CAPTURE_GEN: AtomicU64 = AtomicU64::new(0);
const PALETTE_BLUR_DEBOUNCE_MS: i64 = 300;
const MAX_IMPORT_JSON_BYTES: usize = 10 * 1024 * 1024;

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

pub fn toggle_clipboard_window_internal(app: &AppHandle) -> Result<(), String> {
    let now_ms = chrono::Utc::now().timestamp_millis();

    if let Some(win) = app.get_webview_window("clipboard") {
        if win.is_visible().unwrap_or(false) {
            win.hide()
                .map_err(|e| format!("隐藏剪贴板浮窗失败: {e}"))?;
        } else {
            LAST_CLIPBOARD_SHOW_MS.store(now_ms, Ordering::SeqCst);
            let _ = win.center();
            let _ = win.set_visible_on_all_workspaces(true);
            win.show()
                .map_err(|e| format!("显示剪贴板浮窗失败: {e}"))?;
            win.set_focus()
                .map_err(|e| format!("聚焦剪贴板浮窗失败: {e}"))?;
            let _ = app.emit("doraemon://clipboard-window-opened", now_ms);
        }
        return Ok(());
    }

    LAST_CLIPBOARD_SHOW_MS.store(now_ms, Ordering::SeqCst);
    let win = WebviewWindowBuilder::new(
        app,
        "clipboard",
        WebviewUrl::App("index.html?window=clipboard".into()),
    )
    .title("Doraemon 剪贴板")
    .inner_size(480.0, 640.0)
    .center()
    .decorations(false)
    .transparent(true)
    .always_on_top(true)
    .skip_taskbar(true)
    .resizable(false)
    .shadow(false)
    .focused(true)
    .build()
    .map_err(|e| format!("创建剪贴板浮窗失败: {e}"))?;

    let _ = win.set_visible_on_all_workspaces(true);

    let win_for_blur = win.clone();
    win.on_window_event(move |event| {
        if let WindowEvent::Focused(false) = event {
            let elapsed = chrono::Utc::now().timestamp_millis()
                - LAST_CLIPBOARD_SHOW_MS.load(Ordering::SeqCst);
            if elapsed > PALETTE_BLUR_DEBOUNCE_MS {
                let _ = win_for_blur.hide();
            }
        }
    });

    let _ = win.set_focus();
    let _ = app.emit("doraemon://clipboard-window-opened", now_ms);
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
    let cleaned = sanitize_settings(settings);
    state.db.save_settings(&cleaned)?;
    let warnings = crate::shortcuts::apply_shortcuts(&app, &cleaned.shortcuts);
    sync_autostart_best_effort(&app, cleaned.launch_at_login);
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
    let prev_hid_main = CAPTURE_HID_MAIN.swap(false, Ordering::SeqCst);

    if let Some(existing) = app.get_webview_window("capture") {
        let _ = existing.hide();
        let _ = existing.close();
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

    let hid_main = prev_hid_main || main_was_visible;

    // Wait longer when hiding app windows so macOS fade/compositor settles before snapshotting.
    let delay_ms = if main_was_visible || palette_was_visible || clipboard_was_visible {
        220
    } else {
        120
    };
    tokio::time::sleep(Duration::from_millis(delay_ms)).await;

    let data_dir = state.db.data_dir.clone();
    let snapshot_res =
        tokio::task::spawn_blocking(move || capture_screen_sync(&data_dir, "fullscreen", None))
            .await
            .map_err(|e| format!("全屏采样任务异常: {e}"))
            .and_then(|r| r);

    let mut snapshot = match snapshot_res {
        Ok(s) => s,
        Err(e) => {
            if hid_main && CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                restore_main_window_if_hidden(&app);
            }
            return Err(e);
        }
    };
    snapshot.mode = valid_mode.to_string();

    if let Ok(mut guard) = state.last_capture.lock() {
        *guard = Some(snapshot.clone());
    }

    // shortcut: covers the primary display without triggering macOS native Space transition; upgrade to per-display overlay windows (like devoo capture.js) for mixed-DPI multi-monitor setups
    let url = WebviewUrl::App(format!("index.html?window=capture&mode={valid_mode}").into());
    let mut builder = WebviewWindowBuilder::new(&app, "capture", url)
        .title("Doraemon Capture")
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .shadow(false)
        .focused(true);

    if let Ok(Some(monitor)) = app.primary_monitor() {
        let scale = monitor.scale_factor().max(1.0);
        let pos = monitor.position();
        let size = monitor.size();
        builder = builder
            .position(pos.x as f64 / scale, pos.y as f64 / scale)
            .inner_size(size.width as f64 / scale, size.height as f64 / scale);
    } else {
        builder = builder.fullscreen(true);
    }

    let win = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            if hid_main && CAPTURE_GEN.load(Ordering::SeqCst) == gen {
                restore_main_window_if_hidden(&app);
            }
            return Err(format!("创建全屏选区窗口失败: {e}"));
        }
    };

    CAPTURE_HID_MAIN.store(hid_main, Ordering::SeqCst);
    let app_for_close = app.clone();
    win.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) && CAPTURE_GEN.load(Ordering::SeqCst) == gen
            && CAPTURE_HID_MAIN.swap(false, Ordering::SeqCst)
        {
            restore_main_window_if_hidden(&app_for_close);
        }
    });

    let _ = win.set_visible_on_all_workspaces(true);
    let _ = win.set_focus();
    let _ = app.emit("doraemon://capture-ready", &snapshot);

    Ok(snapshot)
}

#[tauri::command]
pub fn get_last_capture(state: State<'_, AppState>) -> Option<CaptureSnapshot> {
    state.last_capture.lock().ok().and_then(|g| g.clone())
}

#[tauri::command]
pub fn close_window_by_label(app: AppHandle, label: String) -> Result<(), String> {
    let trimmed = label.trim();
    if trimmed.is_empty() {
        return Err("窗口标识不能为空".to_string());
    }
    if let Some(pin_id) = trimmed.strip_prefix("pin-") {
        if let Ok(mut pins) = app.state::<AppState>().pins.lock() {
            pins.remove(pin_id);
        }
    }
    let Some(win) = app.get_webview_window(trimmed) else {
        return Ok(());
    };
    if trimmed == "palette" {
        win.hide().map_err(|e| format!("隐藏命令面板失败: {e}"))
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
}
