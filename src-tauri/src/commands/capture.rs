use crate::db::AppState;
use crate::models::{CaptureSnapshot, ColorHistoryItem, PinItem, ScreenRegion};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::ImageEncoder;
use rusqlite::params;
use std::path::{Path, PathBuf};
use std::process::Command;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use uuid::Uuid;

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_CACHED_CAPTURES: usize = 20;
const MAX_COLOR_HISTORY: usize = 200;
const MIN_PIN_WIDTH: u32 = 120;
const MIN_PIN_HEIGHT: u32 = 90;
const MAX_PIN_WIDTH: u32 = 960;
const MAX_PIN_HEIGHT: u32 = 720;

/// Decode a `data:<mime>;base64,<payload>` URL into raw bytes.
pub fn decode_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    let trimmed = data_url.trim();
    if !trimmed.starts_with("data:") {
        return Err("无效的 Data URL：必须以 data: 开头".to_string());
    }
    let (header, payload) = trimmed
        .split_once(',')
        .ok_or_else(|| "无效的 Data URL：缺少逗号分隔符".to_string())?;
    let meta = &header["data:".len()..];
    if !meta.to_ascii_lowercase().ends_with(";base64") {
        return Err("无效的 Data URL：仅支持 base64 编码".to_string());
    }
    let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    if cleaned.is_empty() {
        return Err("无效的 Data URL：内容为空".to_string());
    }
    let bytes = BASE64_STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|e| format!("Data URL Base64 解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("无效的 Data URL：解码结果为空".to_string());
    }
    Ok(bytes)
}

fn validate_save_image_extension(path: &Path) -> Result<String, String> {
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|s| s.to_ascii_lowercase())
        .unwrap_or_default();
    match ext.as_str() {
        "png" | "jpg" | "jpeg" | "webp" | "bmp" | "gif" => Ok(ext),
        _ => Err("仅支持保存为 png / jpg / webp / bmp / gif 图片格式".to_string()),
    }
}

/// Normalize `#RGB`, `#RRGGBB`, or `#RRGGBBAA` (optional leading `#`) into uppercase `#RRGGBB[AA]`.
pub fn normalize_hex_color(raw: &str) -> Result<String, String> {
    let trimmed = raw.trim();
    let body = trimmed.strip_prefix('#').unwrap_or(trimmed);
    if !body.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!("无效的颜色值: {raw}"));
    }
    let upper = body.to_ascii_uppercase();
    match upper.len() {
        3 => {
            let mut expanded = String::with_capacity(7);
            expanded.push('#');
            for ch in upper.chars() {
                expanded.push(ch);
                expanded.push(ch);
            }
            Ok(expanded)
        }
        6 | 8 => Ok(format!("#{upper}")),
        _ => Err(format!("颜色值长度无效（需 3/6/8 位十六进制）: {raw}")),
    }
}

/// Clamp initial pin window size to `[120..=960]` x `[90..=720]` while preserving aspect ratio.
pub fn compute_pin_window_size(src_w: u32, src_h: u32) -> (u32, u32) {
    if src_w == 0 || src_h == 0 {
        return (360, 240);
    }
    let mut w = src_w as f64;
    let mut h = src_h as f64;

    let down_scale = (MAX_PIN_WIDTH as f64 / w)
        .min(MAX_PIN_HEIGHT as f64 / h)
        .min(1.0);
    w *= down_scale;
    h *= down_scale;

    if w < MIN_PIN_WIDTH as f64 && h < MIN_PIN_HEIGHT as f64 {
        let up_scale = (MIN_PIN_WIDTH as f64 / w).min(MIN_PIN_HEIGHT as f64 / h);
        let max_up = (MAX_PIN_WIDTH as f64 / w).min(MAX_PIN_HEIGHT as f64 / h);
        let scale = up_scale.min(max_up).max(1.0);
        w *= scale;
        h *= scale;
    }

    let final_w = (w.round() as u32).clamp(MIN_PIN_WIDTH, MAX_PIN_WIDTH);
    let final_h = (h.round() as u32).clamp(MIN_PIN_HEIGHT, MAX_PIN_HEIGHT);
    (final_w, final_h)
}

fn prune_old_captures(dir: &Path, keep: usize) {
    let Ok(entries) = std::fs::read_dir(dir) else {
        return;
    };
    let mut files: Vec<(std::time::SystemTime, PathBuf)> = entries
        .filter_map(|e| e.ok())
        .filter_map(|e| {
            let meta = e.metadata().ok()?;
            if !meta.is_file() {
                return None;
            }
            let modified = meta.modified().unwrap_or(std::time::UNIX_EPOCH);
            Some((modified, e.path()))
        })
        .collect();
    if files.len() <= keep {
        return;
    }
    files.sort_by(|a, b| b.0.cmp(&a.0));
    for (_, path) in files.into_iter().skip(keep) {
        let _ = std::fs::remove_file(path);
    }
}

pub fn capture_screen_sync(
    data_dir: &Path,
    mode: &str,
    region: Option<ScreenRegion>,
) -> Result<CaptureSnapshot, String> {
    match mode {
        "fullscreen" | "interactive" | "window" | "region" => {}
        other => return Err(format!("不支持的截图模式: {other}")),
    }

    if mode == "region" {
        let r = region
            .as_ref()
            .ok_or_else(|| "区域截图必须提供 region 参数".to_string())?;
        if r.width == 0 || r.height == 0 {
            return Err("截图区域宽高必须大于 0".to_string());
        }
    }

    let captures_dir = data_dir.join("captures");
    std::fs::create_dir_all(&captures_dir)
        .map_err(|e| format!("无法创建截图缓存目录: {e}"))?;

    let id = Uuid::new_v4().to_string();
    let out_path = captures_dir.join(format!("capture-{id}.png"));

    run_platform_screencapture(&out_path, mode, region.as_ref())?;

    let meta = std::fs::metadata(&out_path).ok();
    if meta.as_ref().map(|m| m.len()).unwrap_or(0) == 0 {
        let _ = std::fs::remove_file(&out_path);
        if mode == "interactive" || mode == "window" {
            return Err("已取消截图".to_string());
        }
        #[cfg(target_os = "macos")]
        return Err(
            "截图结果为空，请在「系统设置 → 隐私与安全性 → 屏幕录制」中为 Doraemon 开启权限后重试"
                .to_string(),
        );
        #[cfg(not(target_os = "macos"))]
        return Err("截图失败：未生成有效的图像文件".to_string());
    }

    let (width, height) = image::image_dimensions(&out_path).or_else(|_| {
        let img = image::open(&out_path).map_err(|e| format!("无法解析截图尺寸: {e}"))?;
        Ok::<(u32, u32), String>((img.width(), img.height()))
    })?;

    let bytes = std::fs::read(&out_path).map_err(|e| format!("读取截图文件失败: {e}"))?;
    let data_url = format!("data:image/png;base64,{}", BASE64_STANDARD.encode(&bytes));

    prune_old_captures(&captures_dir, MAX_CACHED_CAPTURES);

    Ok(CaptureSnapshot {
        id,
        data_url,
        width,
        height,
        path: out_path.to_string_lossy().to_string(),
        mode: mode.to_string(),
    })
}

#[cfg(target_os = "macos")]
fn run_platform_screencapture(
    out_path: &Path,
    mode: &str,
    region: Option<&ScreenRegion>,
) -> Result<(), String> {
    let mut cmd = Command::new("/usr/sbin/screencapture");
    match mode {
        "fullscreen" => {
            cmd.args(["-x", "-t", "png"]);
        }
        "interactive" => {
            cmd.args(["-i", "-x", "-t", "png"]);
        }
        "window" => {
            cmd.args(["-i", "-W", "-x", "-t", "png"]);
        }
        "region" => {
            let r = region.ok_or_else(|| "区域截图缺少 region 参数".to_string())?;
            cmd.args([
                "-x",
                "-R",
                &format!("{},{},{},{}", r.x, r.y, r.width, r.height),
                "-t",
                "png",
            ]);
        }
        other => return Err(format!("不支持的截图模式: {other}")),
    }
    cmd.arg(out_path);

    let output = cmd
        .output()
        .map_err(|e| format!("调用 macOS screencapture 失败: {e}"))?;

    if !output.status.success() {
        let exists_non_empty = std::fs::metadata(out_path)
            .map(|m| m.len() > 0)
            .unwrap_or(false);
        if !exists_non_empty && (mode == "interactive" || mode == "window") {
            let _ = std::fs::remove_file(out_path);
            return Err("已取消截图".to_string());
        }
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        let lower = stderr.to_ascii_lowercase();
        let _ = std::fs::remove_file(out_path);
        if lower.contains("could not create image")
            || lower.contains("permission")
            || lower.contains("not permitted")
        {
            return Err(
                "需要 macOS「屏幕录制」权限才能截取屏幕，请在「系统设置 → 隐私与安全性 → 屏幕录制」中授权 Doraemon"
                    .to_string(),
            );
        }
        return Err(if stderr.is_empty() {
            format!("screencapture 执行失败 (exit: {:?})", output.status.code())
        } else {
            format!("screencapture 执行失败: {stderr}")
        });
    }
    Ok(())
}

#[cfg(target_os = "windows")]
fn run_platform_screencapture(
    out_path: &Path,
    mode: &str,
    region: Option<&ScreenRegion>,
) -> Result<(), String> {
    // shortcut: uses PowerShell CopyFromScreen for fullscreen/region, interactive selection uses the built-in capture overlay window
    if mode == "interactive" || mode == "window" {
        return Err("Windows 请使用全屏遮罩选区截图模式".to_string());
    }
    let script = if let Some(r) = region.filter(|_| mode == "region") {
        format!(
            "Add-Type -AssemblyName System.Drawing; \
             $bmp = New-Object System.Drawing.Bitmap({}, {}); \
             $g = [System.Drawing.Graphics]::FromImage($bmp); \
             $g.CopyFromScreen({}, {}, 0, 0, $bmp.Size); \
             $bmp.Save($env:DORAEMON_CAPTURE_OUT, [System.Drawing.Imaging.ImageFormat]::Png); \
             $g.Dispose(); $bmp.Dispose()",
            r.width, r.height, r.x, r.y
        )
    } else {
        "Add-Type -AssemblyName System.Windows.Forms; \
         Add-Type -AssemblyName System.Drawing; \
         $b = [System.Windows.Forms.SystemInformation]::VirtualScreen; \
         $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height); \
         $g = [System.Drawing.Graphics]::FromImage($bmp); \
         $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size); \
         $bmp.Save($env:DORAEMON_CAPTURE_OUT, [System.Drawing.Imaging.ImageFormat]::Png); \
         $g.Dispose(); $bmp.Dispose()"
            .to_string()
    };

    let output = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", &script])
        .env("DORAEMON_CAPTURE_OUT", out_path)
        .output()
        .map_err(|e| format!("调用 PowerShell 截图失败: {e}"))?;
    if !output.status.success() {
        let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
        return Err(format!("Windows 截图失败: {stderr}"));
    }
    Ok(())
}

#[cfg(not(any(target_os = "macos", target_os = "windows")))]
fn run_platform_screencapture(
    out_path: &Path,
    mode: &str,
    region: Option<&ScreenRegion>,
) -> Result<(), String> {
    use crate::db::command_exists;

    if command_exists("grim") {
        let mut cmd = Command::new("grim");
        match mode {
            "region" => {
                let r = region.ok_or_else(|| "区域截图缺少 region 参数".to_string())?;
                cmd.args(["-g", &format!("{},{} {}x{}", r.x, r.y, r.width, r.height)]);
            }
            "interactive" | "window" => {
                if !command_exists("slurp") {
                    return Err("Wayland 交互截图需要安装 slurp（或使用全屏遮罩选区）".to_string());
                }
                let slurp = Command::new("slurp")
                    .output()
                    .map_err(|e| format!("启动 slurp 失败: {e}"))?;
                if !slurp.status.success() {
                    return Err("已取消截图".to_string());
                }
                let geom = String::from_utf8_lossy(&slurp.stdout).trim().to_string();
                if geom.is_empty() {
                    return Err("已取消截图".to_string());
                }
                cmd.args(["-g", &geom]);
            }
            _ => {}
        }
        cmd.arg(out_path);
        let out = cmd.output().map_err(|e| format!("调用 grim 失败: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        return Err(format!(
            "grim 截图失败: {}",
            String::from_utf8_lossy(&out.stderr).trim()
        ));
    }

    if command_exists("gnome-screenshot") && mode != "region" {
        let mut cmd = Command::new("gnome-screenshot");
        match mode {
            "interactive" => {
                cmd.arg("-a");
            }
            "window" => {
                cmd.arg("-w");
            }
            _ => {}
        }
        cmd.arg("-f").arg(out_path);
        let out = cmd
            .output()
            .map_err(|e| format!("调用 gnome-screenshot 失败: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        if mode == "interactive" || mode == "window" {
            return Err("已取消截图".to_string());
        }
    }

    if command_exists("scrot") {
        let mut cmd = Command::new("scrot");
        match mode {
            "interactive" => {
                cmd.arg("-s");
            }
            "window" => {
                cmd.arg("-u");
            }
            "region" => {
                let r = region.ok_or_else(|| "区域截图缺少 region 参数".to_string())?;
                cmd.args(["-a", &format!("{},{},{},{}", r.x, r.y, r.width, r.height)]);
            }
            _ => {}
        }
        cmd.arg(out_path);
        let out = cmd.output().map_err(|e| format!("调用 scrot 失败: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        if mode == "interactive" {
            return Err("已取消截图".to_string());
        }
    }

    if command_exists("import") {
        let mut cmd = Command::new("import");
        match mode {
            "fullscreen" => {
                cmd.args(["-window", "root"]);
            }
            "region" => {
                let r = region.ok_or_else(|| "区域截图缺少 region 参数".to_string())?;
                cmd.args([
                    "-window",
                    "root",
                    "-crop",
                    &format!("{}x{}+{}+{}", r.width, r.height, r.x, r.y),
                ]);
            }
            _ => {}
        }
        cmd.arg(out_path);
        let out = cmd.output().map_err(|e| format!("调用 import 失败: {e}"))?;
        if out.status.success() {
            return Ok(());
        }
        if mode == "interactive" || mode == "window" {
            return Err("已取消截图".to_string());
        }
    }

    Err("未找到可用的 Linux 截图工具，请安装 grim（Wayland）、gnome-screenshot、scrot 或 imagemagick".to_string())
}

#[tauri::command]
pub async fn capture_screen(
    state: State<'_, AppState>,
    mode: String,
    region: Option<ScreenRegion>,
) -> Result<CaptureSnapshot, String> {
    let data_dir = state.db.data_dir.clone();
    let snapshot =
        tokio::task::spawn_blocking(move || capture_screen_sync(&data_dir, &mode, region))
            .await
            .map_err(|e| format!("截图任务异常中断: {e}"))??;

    if let Ok(mut guard) = state.last_capture.lock() {
        *guard = Some(snapshot.clone());
    }
    Ok(snapshot)
}

fn save_data_url_image_sync(data_url: &str, path: &str) -> Result<String, String> {
    let trimmed_path = path.trim();
    if trimmed_path.is_empty() || trimmed_path.contains('\0') {
        return Err("保存路径无效".to_string());
    }
    let target = PathBuf::from(trimmed_path);
    let ext = validate_save_image_extension(&target)?;
    let bytes = decode_data_url(data_url)?;
    if let Some(parent) = target.parent().filter(|p| !p.as_os_str().is_empty()) {
        std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    }

    // Preserve already-encoded PNG bytes directly (inspired by devoo/capture.js) to avoid unnecessary re-encoding.
    let output_bytes = match ext.as_str() {
        "jpg" | "jpeg" => {
            if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
                bytes
            } else {
                let img = image::load_from_memory(&bytes)
                    .map_err(|e| format!("解析图像以转换 JPEG 失败: {e}"))?
                    .to_rgb8();
                let mut buf = Vec::new();
                JpegEncoder::new_with_quality(&mut buf, 92)
                    .write_image(
                        img.as_raw(),
                        img.width(),
                        img.height(),
                        image::ExtendedColorType::Rgb8,
                    )
                    .map_err(|e| format!("编码 JPEG 失败: {e}"))?;
                buf
            }
        }
        "png" if bytes.starts_with(PNG_MAGIC) => bytes,
        "png" | "webp" | "bmp" | "gif" => {
            let img = image::load_from_memory(&bytes)
                .map_err(|e| format!("解析图像失败: {e}"))?;
            let fmt = match ext.as_str() {
                "png" => image::ImageFormat::Png,
                "webp" => image::ImageFormat::WebP,
                "bmp" => image::ImageFormat::Bmp,
                "gif" => image::ImageFormat::Gif,
                _ => unreachable!(),
            };
            let mut cursor = std::io::Cursor::new(Vec::new());
            img.write_to(&mut cursor, fmt)
                .map_err(|e| format!("编码 {ext} 图像失败: {e}"))?;
            cursor.into_inner()
        }
        _ => unreachable!(),
    };

    std::fs::write(&target, &output_bytes).map_err(|e| format!("写入图片文件失败: {e}"))?;
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn save_data_url_image(data_url: String, path: String) -> Result<String, String> {
    tokio::task::spawn_blocking(move || save_data_url_image_sync(&data_url, &path))
        .await
        .map_err(|e| format!("保存图片任务异常中断: {e}"))?
}

#[tauri::command]
pub async fn create_pin_window(
    app: AppHandle,
    state: State<'_, AppState>,
    image_data_url: String,
    title: Option<String>,
    width: Option<u32>,
    height: Option<u32>,
) -> Result<PinItem, String> {
    let (image_data_url, win_w, win_h) = tokio::task::spawn_blocking(move || {
        let raw_bytes = decode_data_url(&image_data_url)?;
        let (src_w, src_h) = match (width.filter(|&w| w > 0), height.filter(|&h| h > 0)) {
            (Some(w), Some(h)) => (w, h),
            _ => {
                let img = image::load_from_memory(&raw_bytes)
                    .map_err(|e| format!("无法解析贴图图片: {e}"))?;
                (img.width(), img.height())
            }
        };
        let (win_w, win_h) = compute_pin_window_size(src_w, src_h);
        Ok::<(String, u32, u32), String>((image_data_url, win_w, win_h))
    })
    .await
    .map_err(|e| format!("解析贴图任务异常中断: {e}"))??;

    let id = Uuid::new_v4().to_string();
    let window_label = format!("pin-{id}");
    let pin_title = title
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .unwrap_or("屏幕贴图")
        .to_string();
    let now = chrono::Utc::now().timestamp_millis();

    let item = PinItem {
        id: id.clone(),
        window_label: window_label.clone(),
        title: pin_title.clone(),
        data_url: image_data_url,
        width: win_w,
        height: win_h,
        click_through: false,
        created_at: now,
    };

    {
        let mut pins = state.pins.lock().map_err(|e| e.to_string())?;
        pins.insert(id.clone(), item.clone());
    }

    let url = WebviewUrl::App(format!("index.html?window=pin&id={id}").into());
    let build_res = WebviewWindowBuilder::new(&app, &window_label, url)
        .title(&pin_title)
        .inner_size(win_w as f64, win_h as f64)
        .min_inner_size(MIN_PIN_WIDTH as f64, MIN_PIN_HEIGHT as f64)
        .center()
        .decorations(false)
        .transparent(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(true)
        .build();

    let win = match build_res {
        Ok(w) => w,
        Err(e) => {
            if let Ok(mut pins) = state.pins.lock() {
                pins.remove(&id);
            }
            return Err(format!("创建贴图窗口失败: {e}"));
        }
    };

    let _ = win.set_visible_on_all_workspaces(true);
    let _ = win.set_focus();

    let app_for_event = app.clone();
    let pin_id_for_event = id.clone();
    win.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) {
            if let Ok(mut pins) = app_for_event.state::<AppState>().pins.lock() {
                pins.remove(&pin_id_for_event);
            }
        }
    });

    Ok(item)
}

#[tauri::command]
pub fn list_pins(state: State<'_, AppState>) -> Result<Vec<PinItem>, String> {
    let pins = state.pins.lock().map_err(|e| e.to_string())?;
    let mut items: Vec<PinItem> = pins.values().cloned().collect();
    items.sort_by(|a, b| b.created_at.cmp(&a.created_at));
    Ok(items)
}

#[tauri::command]
pub fn get_pin_item(state: State<'_, AppState>, id: String) -> Option<PinItem> {
    state.pins.lock().ok().and_then(|p| p.get(&id).cloned())
}

#[tauri::command]
pub fn close_pin_window(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let label = {
        let mut pins = state.pins.lock().map_err(|e| e.to_string())?;
        pins.remove(&id)
            .map(|p| p.window_label)
            .unwrap_or_else(|| format!("pin-{id}"))
    };
    if let Some(win) = app.get_webview_window(&label) {
        win.close().map_err(|e| format!("关闭贴图窗口失败: {e}"))?;
    }
    Ok(())
}

#[tauri::command]
pub fn set_pin_click_through(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
    enabled: bool,
) -> Result<(), String> {
    let label = {
        let pins = state.pins.lock().map_err(|e| e.to_string())?;
        pins.get(&id)
            .map(|p| p.window_label.clone())
            .unwrap_or_else(|| format!("pin-{id}"))
    };
    let win = app
        .get_webview_window(&label)
        .ok_or_else(|| "贴图窗口不存在或已关闭".to_string())?;
    win.set_ignore_cursor_events(enabled)
        .map_err(|e| format!("切换鼠标穿透失败: {e}"))?;

    if let Ok(mut pins) = state.pins.lock() {
        if let Some(pin) = pins.get_mut(&id) {
            pin.click_through = enabled;
        }
    }
    Ok(())
}

#[tauri::command]
pub fn list_color_history(state: State<'_, AppState>) -> Result<Vec<ColorHistoryItem>, String> {
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    let mut stmt = conn
        .prepare(
            "SELECT id, hex, label, created_at
             FROM color_history
             ORDER BY created_at DESC
             LIMIT ?1",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map(params![MAX_COLOR_HISTORY as i64], |r| {
            Ok(ColorHistoryItem {
                id: r.get(0)?,
                hex: r.get(1)?,
                label: r.get(2)?,
                created_at: r.get(3)?,
            })
        })
        .map_err(|e| e.to_string())?;
    let mut items = Vec::new();
    for row in rows {
        items.push(row.map_err(|e| e.to_string())?);
    }
    Ok(items)
}

#[tauri::command]
pub fn add_color_history(
    state: State<'_, AppState>,
    hex: String,
    label: Option<String>,
) -> Result<ColorHistoryItem, String> {
    let normalized = normalize_hex_color(&hex)?;
    let clean_label = label
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());
    let now = chrono::Utc::now().timestamp_millis();

    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;

    let existing: Option<(String, Option<String>)> = conn
        .query_row(
            "SELECT id, label FROM color_history WHERE UPPER(hex) = ?1 ORDER BY created_at DESC LIMIT 1",
            params![normalized],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )
        .ok();

    let item = if let Some((existing_id, existing_label)) = existing {
        let final_label = clean_label.or(existing_label);
        conn.execute(
            "DELETE FROM color_history WHERE UPPER(hex) = ?1 AND id != ?2",
            params![normalized, existing_id],
        )
        .map_err(|e| e.to_string())?;
        conn.execute(
            "UPDATE color_history SET hex = ?1, label = ?2, created_at = ?3 WHERE id = ?4",
            params![normalized, final_label, now, existing_id],
        )
        .map_err(|e| e.to_string())?;
        ColorHistoryItem {
            id: existing_id,
            hex: normalized,
            label: final_label,
            created_at: now,
        }
    } else {
        let id = Uuid::new_v4().to_string();
        conn.execute(
            "INSERT INTO color_history (id, hex, label, created_at) VALUES (?1, ?2, ?3, ?4)",
            params![id, normalized, clean_label, now],
        )
        .map_err(|e| e.to_string())?;
        let _ = conn.execute(
            "DELETE FROM color_history WHERE id IN (
                SELECT id FROM color_history ORDER BY created_at DESC LIMIT -1 OFFSET ?1
            )",
            params![MAX_COLOR_HISTORY as i64],
        );
        ColorHistoryItem {
            id,
            hex: normalized,
            label: clean_label,
            created_at: now,
        }
    };

    Ok(item)
}

#[tauri::command]
pub fn delete_color_history(state: State<'_, AppState>, id: String) -> Result<(), String> {
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM color_history WHERE id = ?1", params![id])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[tauri::command]
pub fn clear_color_history(state: State<'_, AppState>) -> Result<(), String> {
    let conn = state.db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute("DELETE FROM color_history", [])
        .map_err(|e| e.to_string())?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn decode_data_url_validates_and_decodes() {
        let encoded = BASE64_STANDARD.encode(b"hello-png");
        let url = format!("data:image/png;base64,{encoded}");
        assert_eq!(decode_data_url(&url).unwrap(), b"hello-png");

        assert!(decode_data_url("https://example.com/a.png").is_err());
        assert!(decode_data_url("data:image/png,plain").is_err());
        assert!(decode_data_url("data:image/png;base64,").is_err());
        assert!(decode_data_url("data:image/png;base64,!!!invalid!!!").is_err());
    }

    #[test]
    fn normalize_hex_color_handles_short_and_full() {
        assert_eq!(normalize_hex_color("#a1b2c3").unwrap(), "#A1B2C3");
        assert_eq!(normalize_hex_color("00ff88").unwrap(), "#00FF88");
        assert_eq!(normalize_hex_color("#0f8").unwrap(), "#00FF88");
        assert_eq!(normalize_hex_color("#112233aa").unwrap(), "#112233AA");
        assert!(normalize_hex_color("#12345").is_err());
        assert!(normalize_hex_color("#gggggg").is_err());
    }

    #[test]
    fn compute_pin_window_size_clamps_preserving_aspect() {
        assert_eq!(compute_pin_window_size(1920, 1080), (960, 540));
        assert_eq!(compute_pin_window_size(800, 1600), (360, 720));
        assert_eq!(compute_pin_window_size(400, 300), (400, 300));
        assert_eq!(compute_pin_window_size(40, 30), (120, 90));
        assert_eq!(compute_pin_window_size(0, 0), (360, 240));
    }

    #[test]
    fn save_data_url_image_rejects_disallowed_extensions() {
        let dummy = format!("data:image/png;base64,{}", BASE64_STANDARD.encode(b"abc"));
        assert!(save_data_url_image_sync(&dummy, "/tmp/doraemon-test.plist").is_err());
        assert!(save_data_url_image_sync(&dummy, "/tmp/doraemon-test.sh").is_err());
        assert!(save_data_url_image_sync(&dummy, "/tmp/doraemon-test.svg").is_err());
        assert!(save_data_url_image_sync(&dummy, "/tmp/doraemon-no-ext").is_err());
        assert_eq!(
            validate_save_image_extension(Path::new("/tmp/shot.PNG")).unwrap(),
            "png"
        );
        assert_eq!(
            validate_save_image_extension(Path::new("/tmp/shot.jpeg")).unwrap(),
            "jpeg"
        );
    }
}
