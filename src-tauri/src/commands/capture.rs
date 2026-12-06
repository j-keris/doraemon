use crate::db::AppState;
#[cfg(target_os = "macos")]
use crate::models::DetectedWindow;
use crate::models::{
    CaptureRect, CaptureSnapshot, ColorHistoryItem, PinItem, ScreenRegion, ScreenTranslateItem,
};
use base64::engine::general_purpose::STANDARD as BASE64_STANDARD;
use base64::Engine;
use image::codecs::jpeg::JpegEncoder;
use image::ImageEncoder;
use rusqlite::params;
use std::path::{Path, PathBuf};
#[cfg(not(target_os = "windows"))]
use std::process::Command;
use tauri::{AppHandle, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};
use uuid::Uuid;

const PNG_MAGIC: &[u8; 8] = b"\x89PNG\r\n\x1a\n";
const MAX_DATA_URL_BYTES: usize = 64 * 1024 * 1024;
const MAX_CACHED_CAPTURES: usize = 20;
const MAX_COLOR_HISTORY: usize = 200;
const MIN_PIN_WIDTH: u32 = 120;
const MIN_PIN_HEIGHT: u32 = 90;
const MAX_PIN_WIDTH: u32 = 960;
const MAX_PIN_HEIGHT: u32 = 720;
const MIN_CAPTURE_RECT_SIDE: f64 = 4.0;
const RECT_DEDUP_EPSILON: f64 = 2.0;

/// Clip a global rectangle `(rx, ry, rw, rh)` to display `(dx, dy, dw, dh)` and translate into
/// display-local coordinates. Rejects non-finite rects or clipped rects smaller than 4×4.
#[allow(clippy::too_many_arguments)]
pub fn clip_rect_to_display(
    rx: f64,
    ry: f64,
    rw: f64,
    rh: f64,
    dx: f64,
    dy: f64,
    dw: f64,
    dh: f64,
) -> Option<CaptureRect> {
    if ![rx, ry, rw, rh, dx, dy, dw, dh]
        .iter()
        .all(|v| v.is_finite())
        || rw <= 0.0
        || rh <= 0.0
        || dw <= 0.0
        || dh <= 0.0
    {
        return None;
    }
    let left = rx.max(dx);
    let top = ry.max(dy);
    let right = (rx + rw).min(dx + dw);
    let bottom = (ry + rh).min(dy + dh);
    let width = right - left;
    let height = bottom - top;
    if !width.is_finite()
        || !height.is_finite()
        || width < MIN_CAPTURE_RECT_SIDE
        || height < MIN_CAPTURE_RECT_SIDE
    {
        return None;
    }
    Some(CaptureRect {
        x: left - dx,
        y: top - dy,
        width,
        height,
    })
}

/// Drop near-duplicate rectangles (all 4 coordinates within `2.0px`), preserving input order.
pub fn dedup_rects(rects: Vec<CaptureRect>) -> Vec<CaptureRect> {
    let mut out: Vec<CaptureRect> = Vec::with_capacity(rects.len());
    for rect in rects {
        if ![rect.x, rect.y, rect.width, rect.height]
            .iter()
            .all(|v| v.is_finite())
        {
            continue;
        }
        let duplicate = out.iter().any(|existing| {
            (existing.x - rect.x).abs() <= RECT_DEDUP_EPSILON
                && (existing.y - rect.y).abs() <= RECT_DEDUP_EPSILON
                && (existing.width - rect.width).abs() <= RECT_DEDUP_EPSILON
                && (existing.height - rect.height).abs() <= RECT_DEDUP_EPSILON
        });
        if !duplicate {
            out.push(rect);
        }
    }
    out
}

/// Decode a `data:<mime>;base64,<payload>` URL into raw bytes.
pub fn decode_data_url(data_url: &str) -> Result<Vec<u8>, String> {
    let trimmed = data_url.trim();
    if !trimmed.starts_with("data:") {
        return Err("无效的 Data URL：必须以 data: 开头".to_string());
    }
    let (header, payload) = trimmed
        .split_once(',')
        .ok_or_else(|| "无效的 Data URL：缺少逗号分隔符".to_string())?;
    let meta_lower = header["data:".len()..].to_ascii_lowercase();
    let Some(mime_raw) = meta_lower.strip_suffix(";base64") else {
        return Err("无效的 Data URL：仅支持 base64 编码".to_string());
    };
    let mime = mime_raw.split(';').next().unwrap_or("").trim();
    if !matches!(
        mime,
        "image/png"
            | "image/jpeg"
            | "image/jpg"
            | "image/webp"
            | "image/gif"
            | "image/bmp"
            | "image/ico"
            | "image/x-icon"
            | "image/vnd.microsoft.icon"
    ) {
        return Err(format!("不支持的图片 MIME 类型: {mime}"));
    }
    let max_b64_len = (MAX_DATA_URL_BYTES / 3 + 1) * 4;
    let non_ws_len = payload.bytes().filter(|b| !b.is_ascii_whitespace()).count();
    if non_ws_len == 0 {
        return Err("无效的 Data URL：内容为空".to_string());
    }
    if non_ws_len > max_b64_len {
        return Err("图片数据过大（上限 64 MB）".to_string());
    }
    let cleaned: String = payload.chars().filter(|c| !c.is_whitespace()).collect();
    let bytes = BASE64_STANDARD
        .decode(cleaned.as_bytes())
        .map_err(|e| format!("Data URL Base64 解码失败: {e}"))?;
    if bytes.is_empty() {
        return Err("无效的 Data URL：解码结果为空".to_string());
    }
    if bytes.len() > MAX_DATA_URL_BYTES {
        return Err("图片数据过大（上限 64 MB）".to_string());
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
    files.sort_by_key(|entry| std::cmp::Reverse(entry.0));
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
        display_label: None,
        display_x: 0.0,
        display_y: 0.0,
        display_width: width as f64,
        display_height: height as f64,
        scale_factor: 1.0,
        windows: Vec::new(),
    })
}

#[cfg(target_os = "macos")]
mod macos_native {
    use super::{clip_rect_to_display, dedup_rects, MIN_CAPTURE_RECT_SIDE};
    use crate::models::CaptureRect;
    use std::ffi::{c_char, c_void, CStr};
    use std::time::{Duration, Instant};

    pub type CFTypeRef = *const c_void;
    type CFTypeID = usize;
    type CFIndex = isize;
    type CGDirectDisplayID = u32;
    type CGWindowListOption = u32;
    type CGWindowID = u32;
    type CGWindowLevelKey = i32;
    type CGError = i32;
    type AXError = i32;

    const K_CF_STRING_ENCODING_UTF8: u32 = 0x0800_0100;
    const K_CF_NUMBER_SINT64_TYPE: isize = 4;
    const K_CF_NUMBER_FLOAT64_TYPE: isize = 6;
    const K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY: CGWindowListOption = 1 << 0;
    const K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS: CGWindowListOption = 1 << 4;
    const K_CG_NULL_WINDOW_ID: CGWindowID = 0;
    const K_CG_DOCK_WINDOW_LEVEL_KEY: CGWindowLevelKey = 7;
    const K_AX_VALUE_TYPE_CGPOINT: u32 = 1;
    const K_AX_VALUE_TYPE_CGSIZE: u32 = 2;
    const K_AX_ERROR_SUCCESS: AXError = 0;
    const MAX_AX_PARENT_DEPTH: usize = 24;
    const AX_TOTAL_BUDGET_MS: u64 = 200;
    const AX_PER_ELEMENT_TIMEOUT_SECS: f32 = 0.05;
    const MAX_DISPLAYS: usize = 32;

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct CGPoint {
        pub x: f64,
        pub y: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct CGSize {
        pub width: f64,
        pub height: f64,
    }

    #[repr(C)]
    #[derive(Clone, Copy, Default)]
    pub struct CGRect {
        pub origin: CGPoint,
        pub size: CGSize,
    }

    pub struct GlobalWindow {
        pub id: u64,
        pub pid: u32,
        pub owner: String,
        pub title: String,
        pub x: f64,
        pub y: f64,
        pub width: f64,
        pub height: f64,
    }

    /// RAII wrapper for CoreFoundation / Accessibility objects owned under the Create/Copy rule.
    struct CfGuard(CFTypeRef);

    impl CfGuard {
        fn new(ptr: CFTypeRef) -> Option<Self> {
            (!ptr.is_null()).then_some(Self(ptr))
        }

        fn as_ptr(&self) -> CFTypeRef {
            self.0
        }
    }

    impl Drop for CfGuard {
        fn drop(&mut self) {
            if !self.0.is_null() {
                unsafe { CFRelease(self.0) };
            }
        }
    }

    #[link(name = "CoreFoundation", kind = "framework")]
    extern "C" {
        fn CFRelease(cf: CFTypeRef);
        fn CFGetTypeID(cf: CFTypeRef) -> CFTypeID;
        fn CFEqual(cf1: CFTypeRef, cf2: CFTypeRef) -> u8;
        fn CFArrayGetCount(the_array: CFTypeRef) -> CFIndex;
        fn CFArrayGetValueAtIndex(the_array: CFTypeRef, idx: CFIndex) -> CFTypeRef;
        fn CFDictionaryGetTypeID() -> CFTypeID;
        fn CFDictionaryGetValue(the_dict: CFTypeRef, key: CFTypeRef) -> CFTypeRef;
        fn CFStringGetTypeID() -> CFTypeID;
        fn CFStringCreateWithCString(
            alloc: CFTypeRef,
            c_str: *const c_char,
            encoding: u32,
        ) -> CFTypeRef;
        fn CFStringGetLength(the_string: CFTypeRef) -> CFIndex;
        fn CFStringGetMaximumSizeForEncoding(length: CFIndex, encoding: u32) -> CFIndex;
        fn CFStringGetCString(
            the_string: CFTypeRef,
            buffer: *mut c_char,
            buffer_size: CFIndex,
            encoding: u32,
        ) -> u8;
        fn CFNumberGetTypeID() -> CFTypeID;
        fn CFNumberGetValue(number: CFTypeRef, the_type: isize, value_ptr: *mut c_void) -> u8;
    }

    #[link(name = "CoreGraphics", kind = "framework")]
    extern "C" {
        static kCGWindowNumber: CFTypeRef;
        static kCGWindowLayer: CFTypeRef;
        static kCGWindowBounds: CFTypeRef;
        static kCGWindowAlpha: CFTypeRef;
        static kCGWindowOwnerPID: CFTypeRef;
        static kCGWindowOwnerName: CFTypeRef;
        static kCGWindowName: CFTypeRef;

        fn CGGetActiveDisplayList(
            max_displays: u32,
            active_displays: *mut CGDirectDisplayID,
            display_count: *mut u32,
        ) -> CGError;
        fn CGDisplayBounds(display: CGDirectDisplayID) -> CGRect;
        fn CGWindowListCopyWindowInfo(
            option: CGWindowListOption,
            relative_to_window: CGWindowID,
        ) -> CFTypeRef;
        fn CGWindowLevelForKey(key: CGWindowLevelKey) -> i32;
        fn CGRectMakeWithDictionaryRepresentation(dict: CFTypeRef, rect: *mut CGRect) -> bool;
        fn CGEventCreate(source: CFTypeRef) -> CFTypeRef;
        fn CGEventGetLocation(event: CFTypeRef) -> CGPoint;
    }

    #[link(name = "ApplicationServices", kind = "framework")]
    extern "C" {
        fn AXIsProcessTrusted() -> u8;
        fn AXUIElementGetTypeID() -> CFTypeID;
        fn AXUIElementCreateApplication(pid: i32) -> CFTypeRef;
        fn AXUIElementSetMessagingTimeout(element: CFTypeRef, timeout_in_seconds: f32) -> AXError;
        fn AXUIElementCopyElementAtPosition(
            application: CFTypeRef,
            x: f32,
            y: f32,
            element: *mut CFTypeRef,
        ) -> AXError;
        fn AXUIElementCopyAttributeValue(
            element: CFTypeRef,
            attribute: CFTypeRef,
            value: *mut CFTypeRef,
        ) -> AXError;
        fn AXValueGetTypeID() -> CFTypeID;
        fn AXValueGetValue(value: CFTypeRef, the_type: u32, value_ptr: *mut c_void) -> u8;
    }

    unsafe fn cf_string_to_rust(ptr: CFTypeRef) -> Option<String> {
        if ptr.is_null() || CFGetTypeID(ptr) != CFStringGetTypeID() {
            return None;
        }
        let len = CFStringGetLength(ptr);
        if len < 0 {
            return None;
        }
        if len == 0 {
            return Some(String::new());
        }
        let max_bytes = CFStringGetMaximumSizeForEncoding(len, K_CF_STRING_ENCODING_UTF8)
            .checked_add(1)?;
        if max_bytes <= 0 || max_bytes > 1_048_576 {
            return None;
        }
        let mut buf = vec![0u8; max_bytes as usize];
        let ok = CFStringGetCString(
            ptr,
            buf.as_mut_ptr() as *mut c_char,
            max_bytes,
            K_CF_STRING_ENCODING_UTF8,
        );
        if ok == 0 {
            return None;
        }
        Some(
            CStr::from_ptr(buf.as_ptr() as *const c_char)
                .to_string_lossy()
                .into_owned(),
        )
    }

    unsafe fn cf_number_to_i64(ptr: CFTypeRef) -> Option<i64> {
        if ptr.is_null() || CFGetTypeID(ptr) != CFNumberGetTypeID() {
            return None;
        }
        let mut val: i64 = 0;
        if CFNumberGetValue(
            ptr,
            K_CF_NUMBER_SINT64_TYPE,
            (&mut val as *mut i64).cast::<c_void>(),
        ) != 0
        {
            Some(val)
        } else {
            None
        }
    }

    unsafe fn cf_number_to_f64(ptr: CFTypeRef) -> Option<f64> {
        if ptr.is_null() || CFGetTypeID(ptr) != CFNumberGetTypeID() {
            return None;
        }
        let mut val: f64 = 0.0;
        if CFNumberGetValue(
            ptr,
            K_CF_NUMBER_FLOAT64_TYPE,
            (&mut val as *mut f64).cast::<c_void>(),
        ) != 0
            && val.is_finite()
        {
            Some(val)
        } else {
            None
        }
    }

    pub fn active_display_bounds() -> Vec<CGRect> {
        unsafe {
            let mut count: u32 = 0;
            if CGGetActiveDisplayList(0, std::ptr::null_mut(), &mut count) != 0 || count == 0 {
                return Vec::new();
            }
            let cap = (count as usize).min(MAX_DISPLAYS);
            let mut ids = vec![0u32; cap];
            let mut actual: u32 = 0;
            if CGGetActiveDisplayList(cap as u32, ids.as_mut_ptr(), &mut actual) != 0 || actual == 0
            {
                return Vec::new();
            }
            ids.into_iter()
                .take((actual as usize).min(cap))
                .map(|id| CGDisplayBounds(id))
                .filter(|r| {
                    r.origin.x.is_finite()
                        && r.origin.y.is_finite()
                        && r.size.width.is_finite()
                        && r.size.height.is_finite()
                        && r.size.width > 0.0
                        && r.size.height > 0.0
                })
                .collect()
        }
    }

    pub fn cursor_global_dip() -> Option<(f64, f64)> {
        unsafe {
            let evt = CfGuard::new(CGEventCreate(std::ptr::null()))?;
            let pt = CGEventGetLocation(evt.as_ptr());
            (pt.x.is_finite() && pt.y.is_finite()).then_some((pt.x, pt.y))
        }
    }

    pub fn list_on_screen_windows() -> Vec<GlobalWindow> {
        unsafe {
            let options = K_CG_WINDOW_LIST_OPTION_ON_SCREEN_ONLY
                | K_CG_WINDOW_LIST_EXCLUDE_DESKTOP_ELEMENTS;
            let Some(list) = CfGuard::new(CGWindowListCopyWindowInfo(options, K_CG_NULL_WINDOW_ID))
            else {
                return Vec::new();
            };

            let dock_level = CGWindowLevelForKey(K_CG_DOCK_WINDOW_LEVEL_KEY) as i64;
            let dict_type_id = CFDictionaryGetTypeID();
            let self_pid = std::process::id();
            let count = CFArrayGetCount(list.as_ptr());
            let mut result = Vec::new();

            for idx in 0..count {
                let item = CFArrayGetValueAtIndex(list.as_ptr(), idx);
                if item.is_null() || CFGetTypeID(item) != dict_type_id {
                    continue;
                }

                let alpha = cf_number_to_f64(CFDictionaryGetValue(item, kCGWindowAlpha))
                    .unwrap_or(1.0);
                if alpha <= 0.01 {
                    continue;
                }

                let layer = cf_number_to_i64(CFDictionaryGetValue(item, kCGWindowLayer))
                    .unwrap_or(0);
                if layer < 0 || layer >= dock_level {
                    continue;
                }

                let owner = cf_string_to_rust(CFDictionaryGetValue(item, kCGWindowOwnerName))
                    .unwrap_or_default();
                if owner == "Window Server" {
                    continue;
                }

                let Some(raw_pid) =
                    cf_number_to_i64(CFDictionaryGetValue(item, kCGWindowOwnerPID))
                else {
                    continue;
                };
                if raw_pid <= 0 {
                    continue;
                }
                let pid = raw_pid as u32;
                if pid == self_pid {
                    continue;
                }

                let Some(raw_id) = cf_number_to_i64(CFDictionaryGetValue(item, kCGWindowNumber))
                else {
                    continue;
                };
                if raw_id < 0 {
                    continue;
                }

                let bounds_ref = CFDictionaryGetValue(item, kCGWindowBounds);
                if bounds_ref.is_null() || CFGetTypeID(bounds_ref) != dict_type_id {
                    continue;
                }
                let mut rect = CGRect::default();
                if !CGRectMakeWithDictionaryRepresentation(bounds_ref, &mut rect) {
                    continue;
                }
                if !rect.origin.x.is_finite()
                    || !rect.origin.y.is_finite()
                    || !rect.size.width.is_finite()
                    || !rect.size.height.is_finite()
                    || rect.size.width < MIN_CAPTURE_RECT_SIDE
                    || rect.size.height < MIN_CAPTURE_RECT_SIDE
                {
                    continue;
                }

                let title = cf_string_to_rust(CFDictionaryGetValue(item, kCGWindowName))
                    .unwrap_or_default();

                result.push(GlobalWindow {
                    id: raw_id as u64,
                    pid,
                    owner,
                    title,
                    x: rect.origin.x,
                    y: rect.origin.y,
                    width: rect.size.width,
                    height: rect.size.height,
                });
            }

            result
        }
    }

    unsafe fn ax_element_rect(
        element: CFTypeRef,
        pos_key: CFTypeRef,
        size_key: CFTypeRef,
        ax_val_type_id: CFTypeID,
    ) -> Option<CGRect> {
        let mut pos_raw: CFTypeRef = std::ptr::null();
        if AXUIElementCopyAttributeValue(element, pos_key, &mut pos_raw) != K_AX_ERROR_SUCCESS {
            return None;
        }
        let pos_guard = CfGuard::new(pos_raw)?;
        if CFGetTypeID(pos_guard.as_ptr()) != ax_val_type_id {
            return None;
        }

        let mut size_raw: CFTypeRef = std::ptr::null();
        if AXUIElementCopyAttributeValue(element, size_key, &mut size_raw) != K_AX_ERROR_SUCCESS {
            return None;
        }
        let size_guard = CfGuard::new(size_raw)?;
        if CFGetTypeID(size_guard.as_ptr()) != ax_val_type_id {
            return None;
        }

        let mut point = CGPoint::default();
        let mut size = CGSize::default();
        let got_pt = AXValueGetValue(
            pos_guard.as_ptr(),
            K_AX_VALUE_TYPE_CGPOINT,
            (&mut point as *mut CGPoint).cast::<c_void>(),
        );
        let got_sz = AXValueGetValue(
            size_guard.as_ptr(),
            K_AX_VALUE_TYPE_CGSIZE,
            (&mut size as *mut CGSize).cast::<c_void>(),
        );
        if got_pt == 0
            || got_sz == 0
            || !point.x.is_finite()
            || !point.y.is_finite()
            || !size.width.is_finite()
            || !size.height.is_finite()
            || size.width < MIN_CAPTURE_RECT_SIDE
            || size.height < MIN_CAPTURE_RECT_SIDE
        {
            return None;
        }
        Some(CGRect {
            origin: point,
            size,
        })
    }

    pub fn inspect_element_chain(
        pid: u32,
        global_x: f64,
        global_y: f64,
        dx: f64,
        dy: f64,
        dw: f64,
        dh: f64,
    ) -> Vec<CaptureRect> {
        if pid == 0
            || pid > i32::MAX as u32
            || ![global_x, global_y, dx, dy, dw, dh]
                .iter()
                .all(|v| v.is_finite())
            || dw <= 0.0
            || dh <= 0.0
        {
            return Vec::new();
        }

        unsafe {
            if AXIsProcessTrusted() == 0 {
                return Vec::new();
            }

            let Some(pos_key) = CfGuard::new(CFStringCreateWithCString(
                std::ptr::null(),
                c"AXPosition".as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            )) else {
                return Vec::new();
            };
            let Some(size_key) = CfGuard::new(CFStringCreateWithCString(
                std::ptr::null(),
                c"AXSize".as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            )) else {
                return Vec::new();
            };
            let Some(parent_key) = CfGuard::new(CFStringCreateWithCString(
                std::ptr::null(),
                c"AXParent".as_ptr(),
                K_CF_STRING_ENCODING_UTF8,
            )) else {
                return Vec::new();
            };

            let deadline = Instant::now() + Duration::from_millis(AX_TOTAL_BUDGET_MS);
            let Some(app_elem) = CfGuard::new(AXUIElementCreateApplication(pid as i32)) else {
                return Vec::new();
            };
            AXUIElementSetMessagingTimeout(app_elem.as_ptr(), AX_PER_ELEMENT_TIMEOUT_SECS);

            let mut hit_raw: CFTypeRef = std::ptr::null();
            if AXUIElementCopyElementAtPosition(
                app_elem.as_ptr(),
                global_x as f32,
                global_y as f32,
                &mut hit_raw,
            ) != K_AX_ERROR_SUCCESS
            {
                return Vec::new();
            }
            let Some(hit) = CfGuard::new(hit_raw) else {
                return Vec::new();
            };

            let ax_elem_type = AXUIElementGetTypeID();
            let ax_val_type = AXValueGetTypeID();
            let mut raw_rects = Vec::new();
            // Keep visited elements alive so CFEqual always compares valid refs, then drop all on exit.
            let mut visited: Vec<CfGuard> = Vec::with_capacity(MAX_AX_PARENT_DEPTH);
            let mut next_elem = Some(hit);

            for _ in 0..MAX_AX_PARENT_DEPTH {
                let remaining = deadline
                    .saturating_duration_since(Instant::now())
                    .as_secs_f32();
                if remaining <= 0.0 {
                    break;
                }
                let Some(elem) = next_elem.take() else {
                    break;
                };
                if CFGetTypeID(elem.as_ptr()) != ax_elem_type {
                    break;
                }
                if visited
                    .iter()
                    .any(|seen| CFEqual(seen.as_ptr(), elem.as_ptr()) != 0)
                {
                    break;
                }

                AXUIElementSetMessagingTimeout(
                    elem.as_ptr(),
                    remaining.min(AX_PER_ELEMENT_TIMEOUT_SECS),
                );

                if let Some(r) =
                    ax_element_rect(elem.as_ptr(), pos_key.as_ptr(), size_key.as_ptr(), ax_val_type)
                {
                    if let Some(clipped) = clip_rect_to_display(
                        r.origin.x,
                        r.origin.y,
                        r.size.width,
                        r.size.height,
                        dx,
                        dy,
                        dw,
                        dh,
                    ) {
                        raw_rects.push(clipped);
                    }
                }

                let mut parent_raw: CFTypeRef = std::ptr::null();
                if Instant::now() < deadline
                    && AXUIElementCopyAttributeValue(
                        elem.as_ptr(),
                        parent_key.as_ptr(),
                        &mut parent_raw,
                    ) == K_AX_ERROR_SUCCESS
                {
                    next_elem = CfGuard::new(parent_raw);
                }

                visited.push(elem);
            }

            let mut deduped = dedup_rects(raw_rects);
            deduped.sort_by(|a, b| {
                (a.width * a.height)
                    .total_cmp(&(b.width * b.height))
                    .then_with(|| a.x.total_cmp(&b.x))
                    .then_with(|| a.y.total_cmp(&b.y))
            });
            deduped
        }
    }
}

/// Return current global cursor position in logical top-left DIP coordinates on macOS.
pub(crate) fn current_cursor_global_dip() -> Option<(f64, f64)> {
    #[cfg(target_os = "macos")]
    {
        macos_native::cursor_global_dip()
    }
    #[cfg(not(target_os = "macos"))]
    {
        None
    }
}

/// Inspect the native UI element hierarchy under `(global_x, global_y)` for `pid`,
/// clipped to display `(dx, dy, dw, dh)`, deduplicated within 2px, and sorted smallest-area first.
pub fn inspect_ui_element_chain(
    pid: u32,
    global_x: f64,
    global_y: f64,
    dx: f64,
    dy: f64,
    dw: f64,
    dh: f64,
) -> Vec<CaptureRect> {
    #[cfg(target_os = "macos")]
    {
        macos_native::inspect_element_chain(pid, global_x, global_y, dx, dy, dw, dh)
    }
    #[cfg(not(target_os = "macos"))]
    {
        let _ = (pid, global_x, global_y, dx, dy, dw, dh);
        Vec::new()
    }
}

/// Capture all active displays atomically in a single frame with per-display native resolution
/// and front-to-back clipped window lists (macOS CoreGraphics + single `screencapture` call).
pub fn capture_all_displays_sync(
    data_dir: &Path,
    mode: &str,
) -> Result<Vec<CaptureSnapshot>, String> {
    #[cfg(target_os = "macos")]
    {
        let displays = macos_native::active_display_bounds();
        if displays.is_empty() {
            let mut single = capture_screen_sync(data_dir, "fullscreen", None)?;
            single.mode = mode.to_string();
            single.display_label = Some("capture-0".to_string());
            return Ok(vec![single]);
        }

        let global_windows = macos_native::list_on_screen_windows();
        let captures_dir = data_dir.join("captures");
        std::fs::create_dir_all(&captures_dir)
            .map_err(|e| format!("无法创建截图缓存目录: {e}"))?;

        let batch: Vec<(String, PathBuf, macos_native::CGRect)> = displays
            .iter()
            .enumerate()
            .map(|(idx, &bounds)| {
                let id = Uuid::new_v4().to_string();
                let path = captures_dir.join(format!("capture-{id}-d{idx}.png"));
                (id, path, bounds)
            })
            .collect();

        let mut cmd = Command::new("/usr/sbin/screencapture");
        if batch.len() == 1 {
            cmd.args(["-x", "-m", "-t", "png"]);
        } else {
            cmd.args(["-x", "-t", "png"]);
        }
        for (_, path, _) in &batch {
            cmd.arg(path);
        }

        let output = cmd
            .output()
            .map_err(|e| format!("调用 macOS screencapture 失败: {e}"))?;

        if !output.status.success() {
            for (_, path, _) in &batch {
                let _ = std::fs::remove_file(path);
            }
            let stderr = String::from_utf8_lossy(&output.stderr).trim().to_string();
            let lower = stderr.to_ascii_lowercase();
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

        let mut snapshots = Vec::with_capacity(batch.len());
        for (id, out_path, bounds) in batch {
            let file_len = std::fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
            if file_len == 0 {
                let _ = std::fs::remove_file(&out_path);
                continue;
            }
            let (pw, ph) = image::image_dimensions(&out_path).or_else(|_| {
                let img =
                    image::open(&out_path).map_err(|e| format!("无法解析截图尺寸: {e}"))?;
                Ok::<(u32, u32), String>((img.width(), img.height()))
            })?;
            let bytes =
                std::fs::read(&out_path).map_err(|e| format!("读取截图文件失败: {e}"))?;
            let data_url = format!("data:image/png;base64,{}", BASE64_STANDARD.encode(&bytes));
            let dx = bounds.origin.x;
            let dy = bounds.origin.y;
            let dw = bounds.size.width;
            let dh = bounds.size.height;
            let scale_factor = if dw > 0.0 {
                (pw as f64 / dw).max(1.0)
            } else {
                1.0
            };

            let clipped_windows: Vec<DetectedWindow> = global_windows
                .iter()
                .filter_map(|w| {
                    let local = clip_rect_to_display(w.x, w.y, w.width, w.height, dx, dy, dw, dh)?;
                    Some(DetectedWindow {
                        id: w.id,
                        pid: w.pid,
                        owner: w.owner.clone(),
                        title: w.title.clone(),
                        x: local.x,
                        y: local.y,
                        width: local.width,
                        height: local.height,
                    })
                })
                .collect();

            let label = format!("capture-{}", snapshots.len());
            snapshots.push(CaptureSnapshot {
                id,
                data_url,
                width: pw,
                height: ph,
                path: out_path.to_string_lossy().to_string(),
                mode: mode.to_string(),
                display_label: Some(label),
                display_x: dx,
                display_y: dy,
                display_width: dw,
                display_height: dh,
                scale_factor,
                windows: clipped_windows,
            });
        }

        if snapshots.is_empty() {
            return Err(
                "截图结果为空，请在「系统设置 → 隐私与安全性 → 屏幕录制」中为 Doraemon 开启权限后重试"
                    .to_string(),
            );
        }

        prune_old_captures(&captures_dir, MAX_CACHED_CAPTURES.max(displays.len() * 6));
        Ok(snapshots)
    }

    #[cfg(not(target_os = "macos"))]
    {
        let mut single = capture_screen_sync(data_dir, "fullscreen", None)?;
        single.mode = mode.to_string();
        single.display_label = Some("capture-0".to_string());
        Ok(vec![single])
    }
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
    // Opt into Per-Monitor V2 DPI awareness (fallback to system DPI aware) so CopyFromScreen captures native pixels instead of blurred virtualized frames.
    let dpi_prelude = r#"
Add-Type -TypeDefinition 'using System; using System.Runtime.InteropServices; public static class DoraDpi { [DllImport("user32.dll")] public static extern bool SetProcessDPIAware(); [DllImport("user32.dll")] public static extern IntPtr SetProcessDpiAwarenessContext(IntPtr value); }' -ErrorAction SilentlyContinue
try { [void][DoraDpi]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch { try { [void][DoraDpi]::SetProcessDPIAware() } catch {} }
"#;
    let script = if let Some(r) = region.filter(|_| mode == "region") {
        format!(
            "{dpi_prelude}
             Add-Type -AssemblyName System.Drawing;
             $bmp = New-Object System.Drawing.Bitmap({}, {});
             $g = [System.Drawing.Graphics]::FromImage($bmp);
             $g.CopyFromScreen({}, {}, 0, 0, $bmp.Size);
             $bmp.Save($env:DORAEMON_CAPTURE_OUT, [System.Drawing.Imaging.ImageFormat]::Png);
             $g.Dispose(); $bmp.Dispose()",
            r.width, r.height, r.x, r.y
        )
    } else {
        // Capture PrimaryScreen to match the single-display overlay bounds on Windows without squeezing multi-monitor desktops.
        format!(
            "{dpi_prelude}
             Add-Type -AssemblyName System.Windows.Forms;
             Add-Type -AssemblyName System.Drawing;
             $b = [System.Windows.Forms.Screen]::PrimaryScreen.Bounds;
             $bmp = New-Object System.Drawing.Bitmap($b.Width, $b.Height);
             $g = [System.Drawing.Graphics]::FromImage($bmp);
             $g.CopyFromScreen($b.Left, $b.Top, 0, 0, $bmp.Size);
             $bmp.Save($env:DORAEMON_CAPTURE_OUT, [System.Drawing.Imaging.ImageFormat]::Png);
             $g.Dispose(); $bmp.Dispose()"
        )
    };

    let output = crate::db::hidden_command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", &script])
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
                    &format!("{}x{}{:+}{:+}", r.width, r.height, r.x, r.y),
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
    if !target.is_absolute() {
        return Err("保存路径必须是绝对路径".to_string());
    }
    if target
        .components()
        .any(|c| matches!(c, std::path::Component::ParentDir))
    {
        return Err("保存路径不允许包含 `..` 上级目录跳转".to_string());
    }
    let ext = validate_save_image_extension(&target)?;
    if let Ok(meta) = std::fs::symlink_metadata(&target) {
        if meta.file_type().is_symlink() {
            return Err("拒绝覆盖符号链接目标文件".to_string());
        }
        if meta.is_dir() {
            return Err("保存路径不能是目录".to_string());
        }
    }
    let parent = target
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "保存路径缺少有效父目录".to_string())?;
    let bytes = decode_data_url(data_url)?;

    // Preserve already-encoded PNG/JPEG bytes after verifying full image decode to avoid re-encoding loss and polyglots.
    let output_bytes = match ext.as_str() {
        "jpg" | "jpeg" => {
            if bytes.starts_with(&[0xFF, 0xD8, 0xFF]) {
                image::load_from_memory_with_format(&bytes, image::ImageFormat::Jpeg)
                    .map_err(|e| format!("JPEG 图像数据无效: {e}"))?;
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
        "png" if bytes.starts_with(PNG_MAGIC) => {
            image::load_from_memory_with_format(&bytes, image::ImageFormat::Png)
                .map_err(|e| format!("PNG 图像数据无效: {e}"))?;
            bytes
        }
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

    std::fs::create_dir_all(parent).map_err(|e| format!("创建目标目录失败: {e}"))?;
    let tmp_path = parent.join(format!(".doraemon.tmp.{}", Uuid::new_v4()));
    {
        use std::io::Write;
        let mut file = std::fs::OpenOptions::new()
            .write(true)
            .create_new(true)
            .open(&tmp_path)
            .map_err(|e| format!("创建临时图片文件失败: {e}"))?;
        if let Err(e) = file.write_all(&output_bytes).and_then(|_| file.sync_all()) {
            let _ = std::fs::remove_file(&tmp_path);
            return Err(format!("写入图片文件失败: {e}"));
        }
    }
    if let Err(e) = std::fs::rename(&tmp_path, &target) {
        let _ = std::fs::remove_file(&tmp_path);
        return Err(format!("保存图片文件失败: {e}"));
    }
    Ok(target.to_string_lossy().to_string())
}

#[tauri::command]
pub async fn save_data_url_image(
    window: tauri::WebviewWindow,
    data_url: String,
    path: String,
) -> Result<String, String> {
    let label = window.label();
    if label != "main"
        && label != "capture"
        && !label.starts_with("capture-")
        && !label.starts_with("pin-")
        && !label.starts_with("translate-")
    {
        return Err("当前窗口无权保存图片文件".to_string());
    }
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
    items.sort_by_key(|item| std::cmp::Reverse(item.created_at));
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
pub async fn create_screen_translate_window(
    app: AppHandle,
    state: State<'_, AppState>,
    image_data_url: String,
    x: Option<f64>,
    y: Option<f64>,
    width: Option<f64>,
    height: Option<f64>,
) -> Result<String, String> {
    let (image_data_url, raw_w, raw_h) = tokio::task::spawn_blocking(move || {
        let raw_bytes = decode_data_url(&image_data_url)?;
        let (w, h) = match (
            width.filter(|v| v.is_finite() && *v > 0.0),
            height.filter(|v| v.is_finite() && *v > 0.0),
        ) {
            (Some(w), Some(h)) => (w, h),
            _ => {
                let img = image::load_from_memory(&raw_bytes)
                    .map_err(|e| format!("无法解析翻译截图: {e}"))?;
                (img.width() as f64, img.height() as f64)
            }
        };
        Ok::<(String, f64, f64), String>((image_data_url, w, h))
    })
    .await
    .map_err(|e| format!("解析翻译截图任务异常中断: {e}"))??;

    // Preserve exact 1:1 dimensions for pages/windows while enforcing a minimal usable box for tiny strips.
    let win_w = raw_w.clamp(240.0, 16_384.0);
    let win_h = raw_h.clamp(96.0, 16_384.0);
    let has_pos = x.is_some_and(f64::is_finite) && y.is_some_and(f64::is_finite);
    let win_x = x.filter(|v| v.is_finite()).unwrap_or(0.0);
    let win_y = y.filter(|v| v.is_finite()).unwrap_or(0.0);

    let id = Uuid::new_v4().to_string();
    let window_label = format!("translate-{id}");
    let item = ScreenTranslateItem {
        id: id.clone(),
        window_label: window_label.clone(),
        data_url: image_data_url,
        width: win_w,
        height: win_h,
        x: win_x,
        y: win_y,
        created_at: chrono::Utc::now().timestamp_millis(),
    };

    {
        let mut map = state.screen_translations.lock().map_err(|e| e.to_string())?;
        map.insert(id.clone(), item);
    }

    crate::commands::ai::cancel_pending_mouse_selection();

    let url = WebviewUrl::App(format!("index.html?window=screen-translate&id={id}").into());
    let mut builder = WebviewWindowBuilder::new(&app, &window_label, url)
        .title("整页翻译")
        .inner_size(win_w, win_h)
        .min_inner_size(240.0, 96.0)
        .decorations(false)
        .transparent(true)
        .initialization_script(
            "if(document.documentElement)document.documentElement.classList.add('window-transparent');",
        )
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(true)
        .shadow(false);
    builder = if has_pos {
        builder.position(win_x, win_y)
    } else {
        builder.center()
    };

    let win = match builder.build() {
        Ok(w) => w,
        Err(e) => {
            if let Ok(mut map) = state.screen_translations.lock() {
                map.remove(&id);
            }
            return Err(format!("创建翻译浮窗失败: {e}"));
        }
    };

    if has_pos {
        let _ = win.set_position(tauri::Position::Logical(tauri::LogicalPosition::new(
            win_x, win_y,
        )));
    }
    let _ = win.set_size(tauri::Size::Logical(tauri::LogicalSize::new(win_w, win_h)));
    let _ = win.set_visible_on_all_workspaces(true);
    crate::commands::system::elevate_mac_translate_window(&win, win_x, win_y, win_w, win_h, has_pos);
    let _ = win.set_focus();

    let app_for_event = app.clone();
    let id_for_event = id.clone();
    win.on_window_event(move |event| {
        if matches!(
            event,
            WindowEvent::CloseRequested { .. } | WindowEvent::Destroyed
        ) {
            if let Ok(mut map) = app_for_event
                .state::<AppState>()
                .screen_translations
                .lock()
            {
                map.remove(&id_for_event);
            }
        }
    });

    Ok(id)
}

#[tauri::command]
pub async fn quick_screen_translate(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<String, String> {
    crate::commands::ai::cancel_pending_mouse_selection();

    let mut dismissed_any = false;
    for label in ["palette", "menubar"] {
        if let Some(win) = app.get_webview_window(label) {
            if win.is_visible().unwrap_or(false) {
                let _ = win.hide();
                dismissed_any = true;
            }
        }
    }
    if app
        .get_webview_window("ai-popup")
        .and_then(|w| w.is_visible().ok())
        .unwrap_or(false)
    {
        crate::commands::ai::hide_ai_popup_internal(&app, false);
        dismissed_any = true;
    }

    let existing_overlays: Vec<(String, tauri::WebviewWindow)> = app
        .webview_windows()
        .into_iter()
        .filter(|(label, _)| {
            label == "capture" || label.starts_with("capture-") || label.starts_with("translate-")
        })
        .collect();
    for (label, win) in existing_overlays {
        if win.is_visible().unwrap_or(false) {
            dismissed_any = true;
        }
        if label.starts_with("translate-") {
            let _ = win.close();
        } else {
            let _ = win.hide();
        }
    }
    if let Ok(mut map) = state.screen_translations.lock() {
        map.clear();
    }

    if dismissed_any {
        tokio::time::sleep(std::time::Duration::from_millis(160)).await;
    }

    let data_dir = state.db.data_dir.clone();
    let snapshots = tokio::task::spawn_blocking(move || {
        capture_all_displays_sync(&data_dir, "translate")
    })
    .await
    .map_err(|e| format!("整页翻译截屏任务异常: {e}"))??;

    let cursor = current_cursor_global_dip();
    let chosen = cursor
        .and_then(|(cx, cy)| {
            snapshots.iter().position(|s| {
                s.display_width > 0.0
                    && s.display_height > 0.0
                    && cx >= s.display_x
                    && cx < s.display_x + s.display_width
                    && cy >= s.display_y
                    && cy < s.display_y + s.display_height
            })
        })
        .unwrap_or(0);
    let snap = snapshots
        .into_iter()
        .nth(chosen)
        .ok_or_else(|| "未采集到有效的显示器截图".to_string())?;

    let w = (snap.display_width > 0.0).then_some(snap.display_width);
    let h = (snap.display_height > 0.0).then_some(snap.display_height);
    let (x, y) = if w.is_some() && h.is_some() {
        (Some(snap.display_x), Some(snap.display_y))
    } else {
        (None, None)
    };
    create_screen_translate_window(app, state, snap.data_url, x, y, w, h).await
}

#[tauri::command]
pub fn get_screen_translate_item(
    state: State<'_, AppState>,
    id: String,
) -> Option<ScreenTranslateItem> {
    state
        .screen_translations
        .lock()
        .ok()
        .and_then(|m| m.get(&id).cloned())
}

#[tauri::command]
pub fn close_screen_translate_window(
    app: AppHandle,
    state: State<'_, AppState>,
    id: String,
) -> Result<(), String> {
    let label = {
        let mut map = state.screen_translations.lock().map_err(|e| e.to_string())?;
        map.remove(&id)
            .map(|item| item.window_label)
            .unwrap_or_else(|| format!("translate-{id}"))
    };
    if let Some(win) = app.get_webview_window(&label) {
        win.close().map_err(|e| format!("关闭翻译浮窗失败: {e}"))?;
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
        assert!(decode_data_url(&format!("data:image/svg+xml;base64,{encoded}")).is_err());
        assert!(decode_data_url(&format!("data:text/html;base64,{encoded}")).is_err());
        assert!(decode_data_url(&format!("data:;base64,{encoded}")).is_err());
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

        let dir = std::env::temp_dir().join(format!("doraemon-cap-save-{}", Uuid::new_v4()));
        std::fs::create_dir_all(&dir).unwrap();
        let mut valid_png = Vec::new();
        image::DynamicImage::new_rgba8(1, 1)
            .write_to(&mut std::io::Cursor::new(&mut valid_png), image::ImageFormat::Png)
            .unwrap();
        let valid_url = format!("data:image/png;base64,{}", BASE64_STANDARD.encode(&valid_png));

        // Reject relative path, traversal, and spoofed PNG magic header.
        assert!(save_data_url_image_sync(&valid_url, "relative.png").is_err());
        assert!(save_data_url_image_sync(&valid_url, &format!("{}/../x.png", dir.display())).is_err());
        let mut fake_png = PNG_MAGIC.to_vec();
        fake_png.extend_from_slice(b"not-a-real-png");
        let fake_url = format!("data:image/png;base64,{}", BASE64_STANDARD.encode(&fake_png));
        assert!(save_data_url_image_sync(&fake_url, dir.join("fake.png").to_str().unwrap()).is_err());

        // Valid PNG writes atomically with no lingering temp files.
        let out = dir.join("ok.png");
        save_data_url_image_sync(&valid_url, out.to_str().unwrap()).unwrap();
        assert_eq!(std::fs::read(&out).unwrap(), valid_png);
        let leftovers: Vec<_> = std::fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter(|e| e.file_name().to_string_lossy().contains(".doraemon.tmp."))
            .collect();
        assert!(leftovers.is_empty());

        #[cfg(unix)]
        {
            let link = dir.join("link.png");
            std::os::unix::fs::symlink(&out, &link).unwrap();
            assert!(save_data_url_image_sync(&valid_url, link.to_str().unwrap()).is_err());
        }

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn clip_rect_to_display_handles_local_partial_and_offscreen() {
        // Inside primary display
        let inside = clip_rect_to_display(100.0, 50.0, 400.0, 300.0, 0.0, 0.0, 1440.0, 900.0)
            .expect("should clip inside primary");
        assert_eq!((inside.x, inside.y, inside.width, inside.height), (100.0, 50.0, 400.0, 300.0));

        // Window straddling across left/right dual monitors ([-1920, 0) and [0, 1440))
        let on_left = clip_rect_to_display(-200.0, 100.0, 500.0, 400.0, -1920.0, 0.0, 1920.0, 1080.0)
            .expect("should clip onto left monitor");
        assert_eq!((on_left.x, on_left.y, on_left.width, on_left.height), (1720.0, 100.0, 200.0, 400.0));

        let on_right = clip_rect_to_display(-200.0, 100.0, 500.0, 400.0, 0.0, 0.0, 1440.0, 900.0)
            .expect("should clip onto right monitor");
        assert_eq!((on_right.x, on_right.y, on_right.width, on_right.height), (0.0, 100.0, 300.0, 400.0));

        // Completely off-screen and sliver smaller than 4px
        assert!(clip_rect_to_display(2000.0, 0.0, 300.0, 300.0, 0.0, 0.0, 1440.0, 900.0).is_none());
        assert!(clip_rect_to_display(1437.0, 0.0, 100.0, 100.0, 0.0, 0.0, 1440.0, 900.0).is_none());
        assert!(clip_rect_to_display(f64::NAN, 0.0, 100.0, 100.0, 0.0, 0.0, 1440.0, 900.0).is_none());
    }

    #[test]
    fn dedup_rects_drops_near_duplicates_preserving_order() {
        let input = vec![
            CaptureRect { x: 10.0, y: 20.0, width: 100.0, height: 50.0 },
            CaptureRect { x: 11.5, y: 19.0, width: 101.0, height: 48.5 }, // dup within 2px
            CaptureRect { x: 10.0, y: 20.0, width: 300.0, height: 200.0 }, // distinct
            CaptureRect { x: 12.0, y: 22.0, width: 102.0, height: 52.0 }, // dup of first (exact 2px)
            CaptureRect { x: 15.0, y: 20.0, width: 100.0, height: 50.0 }, // distinct (x diff 5px)
        ];
        let out = dedup_rects(input);
        assert_eq!(out.len(), 3);
        assert_eq!(out[0].width, 100.0);
        assert_eq!(out[1].width, 300.0);
        assert_eq!(out[2].x, 15.0);
    }

    #[cfg(target_os = "macos")]
    #[test]
    fn macos_on_screen_windows_does_not_crash() {
        let windows = macos_native::list_on_screen_windows();
        let self_pid = std::process::id();
        for w in &windows {
            assert_ne!(w.pid, self_pid);
            assert_ne!(w.owner, "Window Server");
            assert!(w.width >= MIN_CAPTURE_RECT_SIDE && w.height >= MIN_CAPTURE_RECT_SIDE);
        }
    }
}
