use crate::db::{resolve_command_path, AppState};
use crate::models::{
    IconGenRequest, IconGenResult, ImageConvertRequest, ImageConvertResult, RecorderStatus,
    RecordingResult, ScreenRegion, StartRecordingRequest,
};
use base64::Engine as _;
use image::codecs::gif::GifEncoder;
use image::codecs::jpeg::JpegEncoder;
use image::codecs::png::PngEncoder;
use image::imageops::FilterType;
use image::{
    DynamicImage, ExtendedColorType, Frame as ImageFrame, ImageEncoder, ImageFormat, ImageReader,
    Limits, RgbImage, RgbaImage,
};
use qrcode::{render::svg, EcLevel, QrCode};
use std::collections::{HashMap, HashSet};
use std::fs::{self, File};
use std::io::{BufWriter, Cursor, Read as _, Write as _};
use std::path::{Component, Path, PathBuf};
#[cfg(not(target_os = "windows"))]
use std::process::Command;
use std::process::{Child, Stdio};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex, OnceLock};
use std::time::{Duration, Instant};
use tauri::{Manager, State, WebviewWindow};

const MAX_RESIZE_PIXELS: u64 = 200_000_000;
const MAX_DECODE_PIXELS: u64 = 100_000_000;
const MAX_DECODE_DIMENSION: u32 = 32_768;
const MAX_DECODE_ALLOC_BYTES: u64 = 512 * 1024 * 1024;
const MAX_QR_IMAGE_BYTES: usize = 32 * 1024 * 1024;
const MAX_QR_DECODE_SIDE: u32 = 2400;
const MAX_ICON_SIZES: usize = 32;
const FFMPEG_CACHE_TTL: Duration = Duration::from_secs(30);
const SCREENCAPTURE_FRAME_TIMEOUT: Duration = Duration::from_secs(3);
const FFMPEG_GIF_ENCODE_TIMEOUT: Duration = Duration::from_secs(120);

static FFMPEG_PATH_CACHE: OnceLock<Mutex<Option<(Instant, Option<PathBuf>)>>> = OnceLock::new();
static IMAGE_WORK_SEM: OnceLock<tokio::sync::Semaphore> = OnceLock::new();

fn image_work_sem() -> &'static tokio::sync::Semaphore {
    IMAGE_WORK_SEM.get_or_init(|| tokio::sync::Semaphore::new(3))
}

fn image_decode_limits() -> Limits {
    let mut limits = Limits::default();
    limits.max_image_width = Some(MAX_DECODE_DIMENSION);
    limits.max_image_height = Some(MAX_DECODE_DIMENSION);
    limits.max_alloc = Some(MAX_DECODE_ALLOC_BYTES);
    limits
}

fn validate_decode_dimensions(w: u32, h: u32) -> Result<(), String> {
    if w == 0 || h == 0 {
        return Err("图片尺寸无效（宽或高为 0）".into());
    }
    if w > MAX_DECODE_DIMENSION || h > MAX_DECODE_DIMENSION {
        return Err(format!(
            "图片尺寸 {w}×{h} 超过单边 {MAX_DECODE_DIMENSION}px 上限"
        ));
    }
    let pixels = (w as u64).saturating_mul(h as u64);
    if pixels > MAX_DECODE_PIXELS {
        return Err(format!(
            "图片尺寸 {w}×{h}（{pixels} 像素）超过 {MAX_DECODE_PIXELS} 像素解码上限"
        ));
    }
    Ok(())
}

fn decode_image_from_path_bounded(path: &Path) -> Result<DynamicImage, String> {
    let mut probe = ImageReader::open(path)
        .map_err(|e| format!("无法打开图片: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {e}"))?;
    probe.limits(image_decode_limits());
    let (w, h) = probe
        .into_dimensions()
        .map_err(|e| format!("无法读取图片尺寸: {e}"))?;
    validate_decode_dimensions(w, h)?;

    let mut reader = ImageReader::open(path)
        .map_err(|e| format!("无法打开图片: {e}"))?
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {e}"))?;
    reader.limits(image_decode_limits());
    reader
        .decode()
        .map_err(|e| format!("无法解码图片: {e}"))
}

fn decode_image_from_memory_bounded(bytes: &[u8]) -> Result<DynamicImage, String> {
    let mut probe = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {e}"))?;
    probe.limits(image_decode_limits());
    let (w, h) = probe
        .into_dimensions()
        .map_err(|e| format!("无法读取图片尺寸: {e}"))?;
    validate_decode_dimensions(w, h)?;

    let mut reader = ImageReader::new(Cursor::new(bytes))
        .with_guessed_format()
        .map_err(|e| format!("无法识别图片格式: {e}"))?;
    reader.limits(image_decode_limits());
    reader
        .decode()
        .map_err(|e| format!("无法解析图片内容: {e}"))
}

fn validate_no_traversal(raw: &str, label: &str) -> Result<PathBuf, String> {
    if raw.is_empty() {
        return Err(format!("{label}不能为空"));
    }
    if raw.contains('\0') {
        return Err(format!("{label}包含非法 NUL 字节"));
    }
    let path = PathBuf::from(raw);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return Err(format!("{label}不允许包含 `..` 上级目录跳转"));
    }
    Ok(path)
}

fn reject_symlink(path: &Path, label: &str) -> Result<(), String> {
    if let Ok(meta) = fs::symlink_metadata(path) {
        if meta.file_type().is_symlink() {
            return Err(format!("{label}不允许为符号链接"));
        }
    }
    Ok(())
}

fn validate_recording_output_path(raw: &str) -> Result<String, String> {
    let expanded = expand_tilde(raw);
    if expanded.starts_with('-') {
        return Err("输出文件路径不能以 `-` 开头".into());
    }
    let path = validate_no_traversal(&expanded, "输出文件路径")?;
    if !path.is_absolute() {
        return Err("输出文件路径必须是绝对路径".into());
    }
    let file_name = path
        .file_name()
        .and_then(|n| n.to_str())
        .filter(|n| !n.is_empty() && *n != "." && *n != "..")
        .ok_or_else(|| "输出文件路径缺少有效文件名".to_string())?;
    if file_name.starts_with('-') || file_name.contains(':') {
        return Err("输出文件名包含非法字符（不能以 `-` 开头或包含 `:`）".into());
    }
    let ext = path
        .extension()
        .and_then(|e| e.to_str())
        .map(|e| e.to_ascii_lowercase())
        .unwrap_or_default();
    if ext != "mp4" && ext != "gif" {
        return Err("录屏输出文件扩展名仅支持 .mp4 或 .gif".into());
    }
    if let Ok(meta) = fs::symlink_metadata(&path) {
        if meta.file_type().is_symlink() {
            return Err("拒绝覆盖符号链接目标文件".into());
        }
        if meta.is_dir() {
            return Err("输出文件路径不能是目录".into());
        }
    }
    let parent = path
        .parent()
        .filter(|p| !p.as_os_str().is_empty())
        .ok_or_else(|| "输出文件路径缺少有效父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("无法创建输出目录: {e}"))?;
    let parent_meta = fs::metadata(parent).map_err(|e| format!("无法读取输出目录信息: {e}"))?;
    if !parent_meta.is_dir() {
        return Err("输出路径的父级不是目录".into());
    }
    let canon_parent =
        fs::canonicalize(parent).map_err(|e| format!("无法解析输出目录规范路径: {e}"))?;
    #[cfg(target_os = "windows")]
    let clean_parent = {
        let s = canon_parent.to_string_lossy();
        let stripped = if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
            format!(r"\\{unc}")
        } else {
            s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
        };
        PathBuf::from(stripped)
    };
    #[cfg(not(target_os = "windows"))]
    let clean_parent = canon_parent;

    let final_path = clean_parent.join(file_name);
    if let Ok(meta) = fs::symlink_metadata(&final_path) {
        if meta.file_type().is_symlink() {
            return Err("拒绝覆盖符号链接目标文件".into());
        }
        if meta.is_dir() {
            return Err("输出文件路径不能是目录".into());
        }
    }
    Ok(final_path.to_string_lossy().to_string())
}

/// Resolve absolute path to `ffmpeg` with a 30s TTL cache (covering both present and absent
/// states so polling `get_recorder_status` never hammers `$PATH` with repeated `stat()` calls,
/// while still picking up newly installed `ffmpeg` without restarting).
fn resolve_ffmpeg_path() -> Option<PathBuf> {
    let cache = FFMPEG_PATH_CACHE.get_or_init(|| Mutex::new(None));
    if let Ok(guard) = cache.lock() {
        if let Some((checked_at, cached)) = guard.as_ref() {
            if checked_at.elapsed() < FFMPEG_CACHE_TTL {
                match cached {
                    Some(path) if path.is_file() => return Some(path.clone()),
                    None => return None,
                    Some(_) => {}
                }
            }
        }
    }
    let found = resolve_command_path("ffmpeg");
    if let Ok(mut guard) = cache.lock() {
        *guard = Some((Instant::now(), found.clone()));
    }
    found
}

fn has_ffmpeg_available() -> bool {
    resolve_ffmpeg_path().is_some()
}

// ── Image Converter (#8) ────────────────────────────────────────────────────

#[tauri::command]
pub async fn convert_images(
    window: WebviewWindow,
    req: ImageConvertRequest,
) -> Result<Vec<ImageConvertResult>, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let _permit = image_work_sem()
        .acquire()
        .await
        .map_err(|_| "图像处理并发信号量已关闭".to_string())?;
    tokio::task::spawn_blocking(move || convert_images_blocking(req))
        .await
        .map_err(|e| format!("图片转换任务异常: {e}"))?
}

fn expand_tilde(raw: &str) -> String {
    let trimmed = raw.trim();
    if let Some(rest) = trimmed.strip_prefix("~/").or_else(|| trimmed.strip_prefix("~\\")) {
        if let Some(home) = std::env::var_os("HOME").or_else(|| std::env::var_os("USERPROFILE")) {
            return PathBuf::from(home).join(rest).to_string_lossy().to_string();
        }
    }
    trimmed.to_string()
}

fn convert_images_blocking(req: ImageConvertRequest) -> Result<Vec<ImageConvertResult>, String> {
    let (norm_fmt, ext) = normalize_image_format(&req.format)?;
    let out_dir_str = expand_tilde(&req.output_dir);
    let output_dir = validate_no_traversal(&out_dir_str, "输出目录")?;
    reject_symlink(&output_dir, "输出目录")?;
    let suffix = req.suffix.as_deref().unwrap_or("");
    if suffix.contains('/') || suffix.contains('\\') || suffix.contains('\0') || suffix.contains("..")
    {
        return Err("文件名后缀包含非法路径字符".into());
    }

    fs::create_dir_all(&output_dir).map_err(|e| format!("无法创建输出目录: {e}"))?;

    let mut claimed_outputs: HashSet<String> = HashSet::new();
    let mut results = Vec::with_capacity(req.input_paths.len());

    for input_path in &req.input_paths {
        let res = convert_single_image(
            input_path,
            &output_dir,
            norm_fmt,
            ext,
            suffix,
            &req,
            &mut claimed_outputs,
        );
        results.push(res);
    }

    Ok(results)
}

fn normalize_image_format(fmt: &str) -> Result<(&'static str, &'static str), String> {
    match fmt.trim().to_ascii_lowercase().as_str() {
        "png" => Ok(("png", "png")),
        "jpg" | "jpeg" => Ok(("jpeg", "jpg")),
        "webp" => Ok(("webp", "webp")),
        "bmp" => Ok(("bmp", "bmp")),
        "gif" => Ok(("gif", "gif")),
        other => Err(format!(
            "不支持的目标图片格式: {other}（支持 png/jpeg/webp/bmp/gif）"
        )),
    }
}

fn path_identity_key(path: &Path) -> String {
    let resolved = path
        .canonicalize()
        .or_else(|_| {
            let parent = path
                .parent()
                .and_then(|p| p.canonicalize().ok())
                .unwrap_or_else(|| PathBuf::from("."));
            let name = path.file_name().unwrap_or_default();
            Ok::<PathBuf, std::io::Error>(parent.join(name))
        })
        .unwrap_or_else(|_| path.to_path_buf());
    let s = resolved.to_string_lossy().to_string();
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        s.to_lowercase()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        s
    }
}

fn resolve_unique_output_path(
    src: &Path,
    output_dir: &Path,
    suffix: &str,
    ext: &str,
    claimed: &mut HashSet<String>,
) -> PathBuf {
    let stem = src
        .file_stem()
        .and_then(|s| s.to_str())
        .filter(|s| !s.is_empty())
        .unwrap_or("image");
    let src_key = path_identity_key(src);

    let mut candidate = output_dir.join(format!("{stem}{suffix}.{ext}"));
    if path_identity_key(&candidate) == src_key || fs::symlink_metadata(&candidate).is_ok() {
        candidate = output_dir.join(format!("{stem}{suffix}_converted.{ext}"));
    }

    let mut counter = 1u32;
    while claimed.contains(&path_identity_key(&candidate))
        || path_identity_key(&candidate) == src_key
        || fs::symlink_metadata(&candidate).is_ok()
    {
        candidate = output_dir.join(format!("{stem}{suffix}_converted_{counter}.{ext}"));
        counter += 1;
    }
    claimed.insert(path_identity_key(&candidate));
    candidate
}

fn convert_single_image(
    input_path: &str,
    output_dir: &Path,
    norm_fmt: &str,
    ext: &str,
    suffix: &str,
    req: &ImageConvertRequest,
    claimed: &mut HashSet<String>,
) -> ImageConvertResult {
    let src = match validate_no_traversal(input_path.trim(), "输入图片路径") {
        Ok(p) => p,
        Err(msg) => {
            return ImageConvertResult {
                input_path: input_path.to_string(),
                output_path: String::new(),
                original_bytes: 0,
                output_bytes: 0,
                width: 0,
                height: 0,
                error: Some(msg),
            };
        }
    };
    let original_bytes = match fs::symlink_metadata(&src) {
        Ok(meta) if meta.file_type().is_symlink() => {
            return ImageConvertResult {
                input_path: input_path.to_string(),
                output_path: String::new(),
                original_bytes: 0,
                output_bytes: 0,
                width: 0,
                height: 0,
                error: Some("输入图片路径不允许为符号链接".into()),
            };
        }
        Ok(meta) if !meta.is_file() => {
            return ImageConvertResult {
                input_path: input_path.to_string(),
                output_path: String::new(),
                original_bytes: 0,
                output_bytes: 0,
                width: 0,
                height: 0,
                error: Some("输入路径不是普通文件".into()),
            };
        }
        Ok(meta) => meta.len(),
        Err(_) => 0,
    };
    let out_path = resolve_unique_output_path(&src, output_dir, suffix, ext, claimed);
    let out_path_str = out_path.to_string_lossy().to_string();

    let fail = |msg: String| ImageConvertResult {
        input_path: input_path.to_string(),
        output_path: out_path_str.clone(),
        original_bytes,
        output_bytes: 0,
        width: 0,
        height: 0,
        error: Some(msg),
    };

    if let Err(msg) = reject_symlink(&out_path, "输出图片路径") {
        return fail(msg);
    }

    let img = match decode_image_from_path_bounded(&src) {
        Ok(i) => i,
        Err(msg) => return fail(msg),
    };

    let resized = match apply_resize(img, req) {
        Ok(r) => r,
        Err(msg) => return fail(msg),
    };
    let width = resized.width();
    let height = resized.height();

    let encode_res: Result<(), String> = match norm_fmt {
        "jpeg" => {
            let rgb = flatten_to_rgb_white(resized);
            File::create(&out_path)
                .map_err(|e| format!("无法创建输出文件: {e}"))
                .and_then(|file| {
                    let mut writer = BufWriter::new(file);
                    let mut encoder =
                        JpegEncoder::new_with_quality(&mut writer, req.quality.clamp(1, 100));
                    encoder
                        .encode(rgb.as_raw(), width, height, ExtendedColorType::Rgb8)
                        .map_err(|e| format!("JPEG 编码失败: {e}"))?;
                    writer.flush().map_err(|e| format!("写入 JPEG 失败: {e}"))
                })
        }
        "png" => resized
            .save_with_format(&out_path, ImageFormat::Png)
            .map_err(|e| format!("PNG 编码失败: {e}")),
        "webp" => {
            // shortcut: image 0.25 built-in WebP encoder is lossless-only without libwebp lossy quality control; swap in webp crate when lossy quality knob is needed
            let rgba = match resized {
                DynamicImage::ImageRgba8(_) => resized,
                other => DynamicImage::ImageRgba8(other.into_rgba8()),
            };
            rgba.save_with_format(&out_path, ImageFormat::WebP)
                .map_err(|e| format!("WebP 编码失败: {e}"))
        }
        "bmp" => {
            let rgb = DynamicImage::ImageRgb8(flatten_to_rgb_white(resized));
            rgb.save_with_format(&out_path, ImageFormat::Bmp)
                .map_err(|e| format!("BMP 编码失败: {e}"))
        }
        "gif" => {
            let rgba = resized.into_rgba8();
            File::create(&out_path)
                .map_err(|e| format!("无法创建输出文件: {e}"))
                .and_then(|file| {
                    let mut writer = BufWriter::new(file);
                    {
                        let mut encoder = GifEncoder::new_with_speed(&mut writer, 10);
                        encoder
                            .encode_frame(ImageFrame::new(rgba))
                            .map_err(|e| format!("GIF 编码失败: {e}"))?;
                    }
                    writer.flush().map_err(|e| format!("写入 GIF 失败: {e}"))
                })
        }
        _ => Err(format!("不支持的格式: {norm_fmt}")),
    };

    if let Err(err) = encode_res {
        let _ = fs::remove_file(&out_path);
        return fail(err);
    }

    let output_bytes = fs::metadata(&out_path).map(|m| m.len()).unwrap_or(0);
    ImageConvertResult {
        input_path: input_path.to_string(),
        output_path: out_path_str,
        original_bytes,
        output_bytes,
        width,
        height,
        error: None,
    }
}

fn check_pixel_limit(w: u32, h: u32) -> Result<(), String> {
    let pixels = (w as u64).saturating_mul(h as u64);
    if pixels > MAX_RESIZE_PIXELS {
        return Err(format!(
            "目标图片尺寸 {w}×{h}（{pixels} 像素）超过 200,000,000 像素上限"
        ));
    }
    Ok(())
}

fn apply_resize(img: DynamicImage, req: &ImageConvertRequest) -> Result<DynamicImage, String> {
    let orig_w = img.width().max(1);
    let orig_h = img.height().max(1);

    if let Some(pct) = req.scale_percent.filter(|&p| p > 0 && p != 100) {
        let pct = pct.clamp(1, 1000) as u64;
        let new_w = ((orig_w as u64 * pct + 50) / 100).max(1);
        let new_h = ((orig_h as u64 * pct + 50) / 100).max(1);
        let (nw, nh) = (
            u32::try_from(new_w).unwrap_or(u32::MAX),
            u32::try_from(new_h).unwrap_or(u32::MAX),
        );
        check_pixel_limit(nw, nh)?;
        return Ok(img.resize_exact(nw, nh, FilterType::Lanczos3));
    }

    let rw = req.resize_width.filter(|&w| w > 0);
    let rh = req.resize_height.filter(|&h| h > 0);
    match (rw, rh) {
        (Some(w), Some(h)) => {
            if req.keep_aspect {
                let wratio = w as f64 / orig_w as f64;
                let hratio = h as f64 / orig_h as f64;
                let ratio = wratio.min(hratio);
                let est_w = (orig_w as f64 * ratio).round().max(1.0) as u32;
                let est_h = (orig_h as f64 * ratio).round().max(1.0) as u32;
                check_pixel_limit(est_w, est_h)?;
                Ok(img.resize(w, h, FilterType::Lanczos3))
            } else {
                check_pixel_limit(w, h)?;
                Ok(img.resize_exact(w, h, FilterType::Lanczos3))
            }
        }
        (Some(w), None) => {
            let h = if req.keep_aspect {
                let calc = ((orig_h as u64 * w as u64 + orig_w as u64 / 2) / orig_w as u64).max(1);
                u32::try_from(calc).unwrap_or(u32::MAX)
            } else {
                orig_h
            };
            check_pixel_limit(w, h)?;
            Ok(img.resize_exact(w, h, FilterType::Lanczos3))
        }
        (None, Some(h)) => {
            let w = if req.keep_aspect {
                let calc = ((orig_w as u64 * h as u64 + orig_h as u64 / 2) / orig_h as u64).max(1);
                u32::try_from(calc).unwrap_or(u32::MAX)
            } else {
                orig_w
            };
            check_pixel_limit(w, h)?;
            Ok(img.resize_exact(w, h, FilterType::Lanczos3))
        }
        (None, None) => Ok(img),
    }
}

/// Composite RGBA onto an opaque white background so transparent PNGs convert cleanly to JPEG/BMP/luma.
/// Consumes `img` so `ImageRgb8` is zero-copy and `ImageRgba8` avoids redundant buffer clones.
fn flatten_to_rgb_white(img: DynamicImage) -> RgbImage {
    let rgba = match img {
        DynamicImage::ImageRgb8(rgb) => return rgb,
        DynamicImage::ImageRgba8(rgba) => rgba,
        other => other.into_rgba8(),
    };
    let (w, h) = rgba.dimensions();
    let mut rgb = RgbImage::new(w, h);
    for (x, y, px) in rgba.enumerate_pixels() {
        let a = px[3] as u16;
        if a == 255 {
            rgb.put_pixel(x, y, image::Rgb([px[0], px[1], px[2]]));
        } else {
            let inv = 255 - a;
            let r = ((px[0] as u16 * a + 255 * inv + 127) / 255) as u8;
            let g = ((px[1] as u16 * a + 255 * inv + 127) / 255) as u8;
            let b = ((px[2] as u16 * a + 255 * inv + 127) / 255) as u8;
            rgb.put_pixel(x, y, image::Rgb([r, g, b]));
        }
    }
    rgb
}

// ── QR Code (#9) ────────────────────────────────────────────────────────────

pub(crate) fn validate_hex_color(input: &str) -> Result<String, String> {
    let trimmed = input.trim();
    let Some(hex_part) = trimmed.strip_prefix('#') else {
        return Err(format!("无效的十六进制颜色值: {input}（必须以 # 开头）"));
    };
    let valid_len = matches!(hex_part.len(), 3 | 4 | 6 | 8);
    if !valid_len || !hex_part.bytes().all(|b| b.is_ascii_hexdigit()) {
        return Err(format!(
            "无效的十六进制颜色值: {input}（仅支持 #RGB/#RGBA/#RRGGBB/#RRGGBBAA）"
        ));
    }
    Ok(trimmed.to_string())
}

#[tauri::command]
pub fn generate_qr_svg(
    text: String,
    fg: String,
    bg: String,
    ec_level: String,
    size: Option<u32>,
    margin: Option<u32>,
) -> Result<String, String> {
    if text.is_empty() {
        return Err("二维码内容不能为空".into());
    }
    let fg_safe = validate_hex_color(&fg)?;
    let bg_safe = if bg.trim().eq_ignore_ascii_case("transparent") {
        "transparent".to_string()
    } else {
        validate_hex_color(&bg)?
    };
    let level = match ec_level.trim().to_ascii_uppercase().as_str() {
        "L" => EcLevel::L,
        "M" | "" => EcLevel::M,
        "Q" => EcLevel::Q,
        "H" => EcLevel::H,
        other => return Err(format!("不支持的容错级别: {other}（可选 L/M/Q/H）")),
    };

    let code = QrCode::with_error_correction_level(text.as_bytes(), level)
        .map_err(|e| format!("生成二维码失败: {e}"))?;

    let dim = size.unwrap_or(256).clamp(64, 4096);
    let use_quiet_zone = margin.unwrap_or(4) > 0;
    let svg_markup = code
        .render::<svg::Color>()
        .min_dimensions(dim, dim)
        .quiet_zone(use_quiet_zone)
        .dark_color(svg::Color(&fg_safe))
        .light_color(svg::Color(&bg_safe))
        .build();

    Ok(svg_markup)
}

#[tauri::command]
pub async fn decode_qr_image(
    image_data_url: Option<String>,
    image_path: Option<String>,
) -> Result<Vec<String>, String> {
    let _permit = image_work_sem()
        .acquire()
        .await
        .map_err(|_| "图像处理并发信号量已关闭".to_string())?;
    tokio::task::spawn_blocking(move || decode_qr_image_blocking(image_data_url, image_path))
        .await
        .map_err(|e| format!("二维码识别任务异常: {e}"))?
}

fn decode_qr_image_blocking(
    image_data_url: Option<String>,
    image_path: Option<String>,
) -> Result<Vec<String>, String> {
    let mut img = if let Some(data_url) = image_data_url.filter(|s| !s.trim().is_empty()) {
        let cleaned: String = {
            let trimmed = data_url.trim();
            let b64 = if let Some((_, payload)) = trimmed.split_once(',') {
                payload
            } else {
                trimmed
            };
            let max_b64_len = (MAX_QR_IMAGE_BYTES / 3 + 1) * 4;
            let non_ws_len = b64.bytes().filter(|b| !b.is_ascii_whitespace()).count();
            if non_ws_len > max_b64_len {
                return Err("二维码图片数据过大（上限 32 MB）".into());
            }
            b64.chars().filter(|c| !c.is_ascii_whitespace()).collect()
        };
        drop(data_url);
        let bytes = base64::engine::general_purpose::STANDARD
            .decode(&cleaned)
            .map_err(|e| format!("无法解码 Base64 图片数据: {e}"))?;
        drop(cleaned);
        if bytes.len() > MAX_QR_IMAGE_BYTES {
            return Err("二维码图片数据过大（上限 32 MB）".into());
        }
        let decoded = decode_image_from_memory_bounded(&bytes)?;
        drop(bytes);
        decoded
    } else if let Some(path) = image_path.filter(|s| !s.trim().is_empty()) {
        let expanded = expand_tilde(&path);
        let p = validate_no_traversal(&expanded, "图片路径")?;
        let meta = fs::symlink_metadata(&p).map_err(|e| format!("无法读取图片文件信息: {e}"))?;
        if meta.file_type().is_symlink() {
            return Err("图片路径不允许为符号链接".into());
        }
        if !meta.is_file() {
            return Err("图片路径不是普通文件".into());
        }
        if meta.len() > MAX_QR_IMAGE_BYTES as u64 {
            return Err("二维码图片文件过大（上限 32 MB）".into());
        }
        let file = File::open(&p).map_err(|e| format!("无法打开图片文件: {e}"))?;
        let mut bytes = Vec::with_capacity(meta.len().min(MAX_QR_IMAGE_BYTES as u64) as usize);
        file.take(MAX_QR_IMAGE_BYTES as u64 + 1)
            .read_to_end(&mut bytes)
            .map_err(|e| format!("无法读取图片文件: {e}"))?;
        if bytes.len() > MAX_QR_IMAGE_BYTES {
            return Err("二维码图片文件过大（上限 32 MB）".into());
        }
        let decoded = decode_image_from_memory_bounded(&bytes)?;
        drop(bytes);
        decoded
    } else {
        return Err("请提供图片 Data URL 或图片路径".into());
    };

    if img.width().max(img.height()) > MAX_QR_DECODE_SIDE {
        img = img.thumbnail(MAX_QR_DECODE_SIDE, MAX_QR_DECODE_SIDE);
    }

    let luma = DynamicImage::ImageRgb8(flatten_to_rgb_white(img)).into_luma8();
    let (w, h) = luma.dimensions();

    let mut prepared = rqrr::PreparedImage::prepare_from_greyscale(w as usize, h as usize, |x, y| {
        luma.get_pixel(x as u32, y as u32)[0]
    });

    let mut payloads = Vec::new();
    for grid in prepared.detect_grids() {
        if let Ok((_meta, content)) = grid.decode() {
            payloads.push(content);
        }
    }
    Ok(payloads)
}

// ── App Icon Generator (#10) ────────────────────────────────────────────────

#[tauri::command]
pub async fn generate_app_icons(
    window: WebviewWindow,
    req: IconGenRequest,
) -> Result<IconGenResult, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let _permit = image_work_sem()
        .acquire()
        .await
        .map_err(|_| "图像处理并发信号量已关闭".to_string())?;
    tokio::task::spawn_blocking(move || generate_app_icons_blocking(req))
        .await
        .map_err(|e| format!("图标生成任务异常: {e}"))?
}

fn generate_app_icons_blocking(req: IconGenRequest) -> Result<IconGenResult, String> {
    let input_expanded = expand_tilde(&req.input_path);
    let input_path = validate_no_traversal(&input_expanded, "源图片路径")?;
    let input_meta =
        fs::symlink_metadata(&input_path).map_err(|e| format!("无法读取源图片信息: {e}"))?;
    if input_meta.file_type().is_symlink() {
        return Err("源图片路径不允许为符号链接".into());
    }
    if !input_meta.is_file() {
        return Err("源图片路径不是普通文件".into());
    }

    let output_expanded = expand_tilde(&req.output_dir);
    let output_dir = validate_no_traversal(&output_expanded, "输出目录")?;
    reject_symlink(&output_dir, "输出目录")?;

    let mut sizes: Vec<u32> = req
        .sizes
        .into_iter()
        .filter(|&s| (1..=2048).contains(&s))
        .collect();
    sizes.sort_unstable();
    sizes.dedup();
    if sizes.len() > MAX_ICON_SIZES {
        return Err(format!("输出尺寸数量超过上限（最多 {MAX_ICON_SIZES} 种）"));
    }

    if sizes.is_empty() && !req.generate_ico && !req.generate_icns && !req.generate_manifest {
        return Err("请至少选择一种输出尺寸或图标格式".into());
    }

    const ICO_SIZES: &[u32] = &[16, 32, 48, 64, 128, 256];
    const ICNS_SPEC: &[([u8; 4], u32)] = &[
        (*b"ic07", 128),
        (*b"ic08", 256),
        (*b"ic09", 512),
        (*b"ic10", 1024),
        (*b"ic11", 32),
        (*b"ic12", 64),
        (*b"ic13", 256),
        (*b"ic14", 512),
    ];

    let source = decode_image_from_path_bounded(&input_path)?;
    fs::create_dir_all(&output_dir).map_err(|e| format!("无法创建输出目录: {e}"))?;

    let should_cache = |size: u32| -> bool {
        (req.generate_ico && ICO_SIZES.contains(&size))
            || (req.generate_icns && ICNS_SPEC.iter().any(|&(_, s)| s == size))
    };

    let mut png_cache: HashMap<u32, Vec<u8>> = HashMap::new();
    let mut get_png = |size: u32| -> Result<Vec<u8>, String> {
        if let Some(cached) = png_cache.get(&size) {
            return Ok(cached.clone());
        }
        let canvas = render_square_icon(&source, size);
        let bytes = encode_rgba_png(&canvas)?;
        if should_cache(size) {
            png_cache.insert(size, bytes.clone());
        }
        Ok(bytes)
    };

    let mut generated_files = Vec::new();
    for &size in &sizes {
        let bytes = get_png(size)?;
        let out_path = output_dir.join(format!("icon_{size}x{size}.png"));
        reject_symlink(&out_path, "输出图标文件")?;
        fs::write(&out_path, &bytes).map_err(|e| format!("写入 {} 失败: {e}", out_path.display()))?;
        generated_files.push(out_path.to_string_lossy().to_string());
    }

    if req.generate_ico {
        let mut entries = Vec::with_capacity(ICO_SIZES.len());
        for &s in ICO_SIZES {
            entries.push((s, get_png(s)?));
        }
        let ico_bytes = build_ico_bytes(&entries)?;
        let ico_path = output_dir.join("favicon.ico");
        reject_symlink(&ico_path, "favicon.ico")?;
        fs::write(&ico_path, ico_bytes).map_err(|e| format!("写入 favicon.ico 失败: {e}"))?;
        generated_files.push(ico_path.to_string_lossy().to_string());
    }

    if req.generate_icns {
        let mut chunks = Vec::with_capacity(ICNS_SPEC.len());
        for &(tag, size) in ICNS_SPEC {
            chunks.push((tag, get_png(size)?));
        }
        let icns_bytes = build_icns_bytes(&chunks)?;
        let icns_path = output_dir.join("AppIcon.icns");
        reject_symlink(&icns_path, "AppIcon.icns")?;
        fs::write(&icns_path, icns_bytes).map_err(|e| format!("写入 AppIcon.icns 失败: {e}"))?;
        generated_files.push(icns_path.to_string_lossy().to_string());
    }

    let manifest_json = if req.generate_manifest {
        let icons: Vec<serde_json::Value> = sizes
            .iter()
            .map(|&s| {
                serde_json::json!({
                    "src": format!("icon_{s}x{s}.png"),
                    "sizes": format!("{s}x{s}"),
                    "type": "image/png"
                })
            })
            .collect();
        let manifest = serde_json::json!({
            "icons": icons
        });
        let pretty =
            serde_json::to_string_pretty(&manifest).map_err(|e| format!("序列化 manifest 失败: {e}"))?;
        let manifest_path = output_dir.join("manifest.json");
        reject_symlink(&manifest_path, "manifest.json")?;
        fs::write(&manifest_path, &pretty).map_err(|e| format!("写入 manifest.json 失败: {e}"))?;
        generated_files.push(manifest_path.to_string_lossy().to_string());
        Some(pretty)
    } else {
        None
    };

    Ok(IconGenResult {
        output_dir: output_dir.to_string_lossy().to_string(),
        generated_files,
        manifest_json,
    })
}

fn render_square_icon(source: &DynamicImage, size: u32) -> RgbaImage {
    if source.width() == source.height() {
        return source
            .resize_exact(size, size, FilterType::Lanczos3)
            .into_rgba8();
    }
    let fitted = source.resize(size, size, FilterType::Lanczos3).into_rgba8();
    let mut canvas = RgbaImage::new(size, size);
    let offset_x = (size.saturating_sub(fitted.width())) / 2;
    let offset_y = (size.saturating_sub(fitted.height())) / 2;
    image::imageops::overlay(&mut canvas, &fitted, offset_x as i64, offset_y as i64);
    canvas
}

fn encode_rgba_png(img: &RgbaImage) -> Result<Vec<u8>, String> {
    let mut buf = Vec::new();
    let encoder = PngEncoder::new(&mut buf);
    encoder
        .write_image(
            img.as_raw(),
            img.width(),
            img.height(),
            ExtendedColorType::Rgba8,
        )
        .map_err(|e| format!("PNG 编码失败: {e}"))?;
    Ok(buf)
}

/// Pure Rust multi-resolution PNG-in-ICO builder (supports 1..=256px entries).
pub(crate) fn build_ico_bytes(entries: &[(u32, Vec<u8>)]) -> Result<Vec<u8>, String> {
    if entries.is_empty() || entries.len() > u16::MAX as usize {
        return Err("ICO 图标条目数量无效".into());
    }
    let header_len = 6usize;
    let dir_len = entries.len() * 16;
    let total_payload: usize = entries.iter().map(|(_, d)| d.len()).sum();
    let mut out = Vec::with_capacity(header_len + dir_len + total_payload);

    // ICONDIR header
    out.extend_from_slice(&0u16.to_le_bytes()); // reserved
    out.extend_from_slice(&1u16.to_le_bytes()); // type = 1 (ICO)
    out.extend_from_slice(&(entries.len() as u16).to_le_bytes());

    let mut offset = (header_len + dir_len) as u32;
    for (size, data) in entries {
        if *size == 0 || *size > 256 {
            return Err(format!("ICO 仅支持 1..=256 尺寸，收到 {size}"));
        }
        let dim = if *size == 256 { 0u8 } else { *size as u8 };
        let len_u32 = u32::try_from(data.len()).map_err(|_| "ICO 图像数据过大".to_string())?;
        out.push(dim); // bWidth
        out.push(dim); // bHeight
        out.push(0); // bColorCount
        out.push(0); // bReserved
        out.extend_from_slice(&1u16.to_le_bytes()); // wPlanes
        out.extend_from_slice(&32u16.to_le_bytes()); // wBitCount
        out.extend_from_slice(&len_u32.to_le_bytes()); // dwBytesInRes
        out.extend_from_slice(&offset.to_le_bytes()); // dwImageOffset
        offset = offset
            .checked_add(len_u32)
            .ok_or_else(|| "ICO 文件大小溢出".to_string())?;
    }

    for (_, data) in entries {
        out.extend_from_slice(data);
    }
    Ok(out)
}

/// Pure Rust macOS ICNS container builder wrapping PNG payloads (cross-platform).
pub(crate) fn build_icns_bytes(chunks: &[([u8; 4], Vec<u8>)]) -> Result<Vec<u8>, String> {
    if chunks.is_empty() {
        return Err("ICNS 块不能为空".into());
    }
    let mut total_len: u32 = 8;
    for (_, data) in chunks {
        let chunk_len = u32::try_from(data.len())
            .ok()
            .and_then(|n| n.checked_add(8))
            .ok_or_else(|| "ICNS 块大小溢出".to_string())?;
        total_len = total_len
            .checked_add(chunk_len)
            .ok_or_else(|| "ICNS 文件大小溢出".to_string())?;
    }

    let mut out = Vec::with_capacity(total_len as usize);
    out.extend_from_slice(b"icns");
    out.extend_from_slice(&total_len.to_be_bytes());
    for (tag, data) in chunks {
        let chunk_len = (data.len() as u32) + 8;
        out.extend_from_slice(tag);
        out.extend_from_slice(&chunk_len.to_be_bytes());
        out.extend_from_slice(data);
    }
    Ok(out)
}

// ── Screen Recorder (#13) ───────────────────────────────────────────────────

pub(crate) fn get_recorder_status_sync(app: &tauri::AppHandle, state: &AppState) -> RecorderStatus {
    let has_ffmpeg = has_ffmpeg_available();
    let (status, clear_badge) = {
        let Ok(mut rec) = state.recorder.lock() else {
            return RecorderStatus {
                recording: false,
                format: None,
                output_path: None,
                started_at: None,
                frame_count: 0,
                has_ffmpeg,
                engine: "idle".to_string(),
            };
        };

        let mut exited = false;
        if rec.recording {
            let child_exited = rec
                .child
                .as_mut()
                .and_then(|c| c.try_wait().ok())
                .flatten()
                .is_some();
            let worker_exited = rec.worker.as_ref().is_some_and(|w| w.is_finished());
            if child_exited || worker_exited {
                rec.recording = false;
                exited = true;
            }
        }

        let frames = rec.frame_count.lock().map(|g| *g).unwrap_or(0);
        (
            RecorderStatus {
                recording: rec.recording,
                format: rec.format.clone(),
                output_path: rec.output_path.clone(),
                started_at: rec.started_at,
                frame_count: frames,
                has_ffmpeg,
                engine: rec.engine.clone(),
            },
            exited,
        )
    };
    if clear_badge {
        crate::tray::set_recording_badge(app, false);
    }
    status
}

#[tauri::command]
pub async fn get_recorder_status(app: tauri::AppHandle) -> RecorderStatus {
    let app_for_task = app.clone();
    tokio::task::spawn_blocking(move || {
        let state = app_for_task.state::<AppState>();
        get_recorder_status_sync(&app_for_task, &state)
    })
    .await
    .unwrap_or_else(|_| RecorderStatus {
        recording: false,
        format: None,
        output_path: None,
        started_at: None,
        frame_count: 0,
        has_ffmpeg: false,
        engine: "idle".to_string(),
    })
}

#[tauri::command]
pub async fn start_screen_recording(
    window: WebviewWindow,
    app: tauri::AppHandle,
    req: StartRecordingRequest,
) -> Result<RecorderStatus, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let app_for_task = app.clone();
    let status = tokio::task::spawn_blocking(move || {
        start_screen_recording_blocking(&app_for_task, req)
    })
    .await
    .map_err(|e| format!("启动录屏任务异常: {e}"))??;
    crate::tray::set_recording_badge(&app, true);
    Ok(status)
}

fn start_screen_recording_blocking(
    app: &tauri::AppHandle,
    req: StartRecordingRequest,
) -> Result<RecorderStatus, String> {
    let format = req.format.trim().to_ascii_lowercase();
    if format != "mp4" && format != "gif" {
        return Err(format!("不支持的录制格式: {}（仅支持 mp4/gif）", req.format));
    }
    if let Some(region) = &req.region {
        if region.width == 0 || region.height == 0 {
            return Err("录制区域宽高必须大于 0".into());
        }
    }
    let output_path = validate_recording_output_path(&req.output_path)?;
    let ffmpeg_bin = resolve_ffmpeg_path();
    let has_ffmpeg = ffmpeg_bin.is_some();

    let state = app.state::<AppState>();
    let (old_child, old_worker) = {
        let mut rec = state
            .recorder
            .lock()
            .map_err(|e| format!("录屏状态锁异常: {e}"))?;

        if rec.recording {
            let still_running = rec
                .child
                .as_mut()
                .map(|c| matches!(c.try_wait(), Ok(None)))
                .unwrap_or(false)
                || rec.worker.as_ref().is_some_and(|w| !w.is_finished());
            if still_running {
                return Err("当前正在录制中，请先停止现有录屏".into());
            }
        }
        (rec.child.take(), rec.worker.take())
    };

    // Reap previously finished handles outside the recorder mutex so we never hold the lock across wait/join.
    if let Some(mut c) = old_child {
        stop_child_gracefully(&mut c);
    }
    if let Some(w) = old_worker {
        let _ = w.join();
    }

    let mut rec = state
        .recorder
        .lock()
        .map_err(|e| format!("录屏状态锁异常: {e}"))?;

    if rec.recording {
        return Err("当前正在录制中，请先停止现有录屏".into());
    }

    let stop_flag = Arc::new(AtomicBool::new(false));
    let frame_count = Arc::new(Mutex::new(0u32));
    let started_at = chrono::Utc::now().timestamp_millis();

    if format == "mp4" {
        let (child, engine) = spawn_mp4_recorder(&output_path, &req, ffmpeg_bin.as_deref())?;
        rec.recording = true;
        rec.format = Some("mp4".to_string());
        rec.output_path = Some(output_path.clone());
        rec.started_at = Some(started_at);
        rec.frame_count = frame_count;
        rec.stop_flag = stop_flag;
        rec.child = Some(child);
        rec.worker = None;
        rec.engine = engine.to_string();
    } else {
        #[cfg(not(target_os = "macos"))]
        if !has_ffmpeg {
            return Err(missing_ffmpeg_message());
        }

        let fps = req.fps.clamp(1, 15);
        let max_width = req.max_width.unwrap_or(800).clamp(64, 3840);
        let max_seconds = req.max_seconds.unwrap_or(30).clamp(1, 300);
        let region = req.region.clone();
        let out_clone = output_path.clone();
        let stop_clone = Arc::clone(&stop_flag);
        let count_clone = Arc::clone(&frame_count);

        let (worker, engine) = if let Some(ffmpeg_path) = ffmpeg_bin.clone() {
            let mut video_req = req.clone();
            video_req.fps = fps;
            video_req.max_seconds = Some(max_seconds);
            let worker = std::thread::Builder::new()
                .name("doraemon-gif-ffmpeg".to_string())
                .spawn(move || {
                    run_gif_ffmpeg_pipeline(
                        &out_clone,
                        &video_req,
                        &ffmpeg_path,
                        fps,
                        max_width,
                        max_seconds,
                        stop_clone,
                        count_clone,
                    )
                })
                .map_err(|e| format!("无法启动 GIF 录制线程: {e}"))?;
            (worker, "ffmpeg-gif")
        } else {
            let worker = std::thread::Builder::new()
                .name("doraemon-gif-recorder".to_string())
                .spawn(move || {
                    run_gif_capture_loop(
                        &out_clone,
                        region.as_ref(),
                        fps,
                        max_width,
                        max_seconds,
                        stop_clone,
                        count_clone,
                    )
                })
                .map_err(|e| format!("无法启动 GIF 录制线程: {e}"))?;
            (worker, "rust-gif-screencapture")
        };

        rec.recording = true;
        rec.format = Some("gif".to_string());
        rec.output_path = Some(output_path.clone());
        rec.started_at = Some(started_at);
        rec.frame_count = frame_count;
        rec.stop_flag = stop_flag;
        rec.child = None;
        rec.worker = Some(worker);
        rec.engine = engine.to_string();
    }

    Ok(RecorderStatus {
        recording: rec.recording,
        format: rec.format.clone(),
        output_path: rec.output_path.clone(),
        started_at: rec.started_at,
        frame_count: 0,
        has_ffmpeg,
        engine: rec.engine.clone(),
    })
}

#[tauri::command]
pub async fn stop_screen_recording(
    app: tauri::AppHandle,
    state: State<'_, AppState>,
) -> Result<RecordingResult, String> {
    let (format, output_path, started_at, stop_flag, frame_count, child, worker) = {
        let mut rec = state
            .recorder
            .lock()
            .map_err(|e| format!("录屏状态锁异常: {e}"))?;

        let has_session = rec.recording || rec.child.is_some() || rec.worker.is_some();
        if !has_session {
            return Err("当前没有正在进行的录屏".into());
        }

        let format = rec.format.take().unwrap_or_else(|| "mp4".to_string());
        let output_path = rec
            .output_path
            .take()
            .ok_or_else(|| "缺少录屏输出路径".to_string())?;
        let started_at = rec
            .started_at
            .take()
            .unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
        let stop_flag = Arc::clone(&rec.stop_flag);
        let frame_count = Arc::clone(&rec.frame_count);
        let child = rec.child.take();
        let worker = rec.worker.take();
        rec.recording = false;
        rec.engine = "idle".to_string();

        (
            format,
            output_path,
            started_at,
            stop_flag,
            frame_count,
            child,
            worker,
        )
    };
    crate::tray::set_recording_badge(&app, false);

    tokio::task::spawn_blocking(move || {
        stop_flag.store(true, Ordering::SeqCst);

        if let Some(mut c) = child {
            stop_child_gracefully(&mut c);
        }

        let mut final_frames = frame_count.lock().map(|g| *g).unwrap_or(0);
        if let Some(handle) = worker {
            match handle.join() {
                Ok(Ok(count)) => final_frames = count,
                Ok(Err(e)) => return Err(e),
                Err(_) => return Err("GIF 录制线程意外中止".into()),
            }
        }

        let duration_ms = chrono::Utc::now()
            .timestamp_millis()
            .saturating_sub(started_at)
            .max(0) as u64;
        let bytes = fs::metadata(&output_path).map(|m| m.len()).unwrap_or(0);
        if bytes == 0 {
            return Err("录屏文件为空或未生成，请确认已授予屏幕录制权限".into());
        }

        Ok(RecordingResult {
            output_path,
            format,
            bytes,
            duration_ms,
            frame_count: final_frames,
        })
    })
    .await
    .map_err(|e| format!("停止录屏任务异常: {e}"))?
}

fn spawn_mp4_recorder(
    output_path: &str,
    req: &StartRecordingRequest,
    ffmpeg_bin: Option<&Path>,
) -> Result<(Child, &'static str), String> {
    #[cfg(target_os = "macos")]
    {
        let _ = ffmpeg_bin;
        let mut cmd = Command::new("/usr/sbin/screencapture");
        cmd.args(["-v", "-x"]);
        if let Some(r) = &req.region {
            cmd.arg("-R")
                .arg(format!("{},{},{},{}", r.x, r.y, r.width, r.height));
        }
        if let Some(secs) = req.max_seconds.filter(|&s| s > 0) {
            cmd.arg("-V").arg(secs.to_string());
        }
        cmd.arg(output_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 macOS screencapture: {e}"))?;
        Ok((child, "screencapture"))
    }

    #[cfg(target_os = "windows")]
    {
        let Some(ffmpeg_path) = ffmpeg_bin else {
            return Err(missing_ffmpeg_message());
        };
        let fps = req.fps.clamp(1, 60);
        let mut cmd = crate::db::hidden_command(ffmpeg_path);
        cmd.args(["-y", "-f", "gdigrab", "-framerate", &fps.to_string()]);
        if let Some(r) = &req.region {
            // libx264 + yuv420p requires even dimensions; round down to >= 2.
            let w = (r.width & !1).max(2);
            let h = (r.height & !1).max(2);
            cmd.args([
                "-offset_x",
                &r.x.to_string(),
                "-offset_y",
                &r.y.to_string(),
                "-video_size",
                &format!("{w}x{h}"),
            ]);
        }
        cmd.args(["-i", "desktop"]);
        if let Some(secs) = req.max_seconds.filter(|&s| s > 0) {
            cmd.args(["-t", &secs.to_string()]);
        }
        cmd.args([
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "mp4",
            output_path,
        ])
        .stdin(Stdio::piped())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 ffmpeg: {e}"))?;
        Ok((child, "ffmpeg"))
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let Some(ffmpeg_path) = ffmpeg_bin else {
            return Err(missing_ffmpeg_message());
        };
        // shortcut: Linux MP4 recording uses ffmpeg x11grab on DISPLAY; add PipeWire/xdg-desktop-portal capture for Wayland-only sessions
        let fps = req.fps.clamp(1, 60);
        let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0.0".to_string());
        let mut cmd = Command::new(ffmpeg_path);
        cmd.args(["-y", "-f", "x11grab", "-framerate", &fps.to_string()]);
        let input = if let Some(r) = &req.region {
            // libx264 + yuv420p requires even dimensions; round down to >= 2.
            let w = (r.width & !1).max(2);
            let h = (r.height & !1).max(2);
            cmd.args(["-video_size", &format!("{w}x{h}")]);
            format!("{display}+{},{}", r.x, r.y)
        } else {
            display
        };
        cmd.args(["-i", &input]);
        if let Some(secs) = req.max_seconds.filter(|&s| s > 0) {
            cmd.args(["-t", &secs.to_string()]);
        }
        cmd.args([
            "-c:v",
            "libx264",
            "-preset",
            "ultrafast",
            "-pix_fmt",
            "yuv420p",
            "-f",
            "mp4",
            output_path,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());
        let child = cmd
            .spawn()
            .map_err(|e| format!("无法启动 ffmpeg: {e}"))?;
        Ok((child, "ffmpeg"))
    }
}

#[cfg(not(target_os = "macos"))]
fn missing_ffmpeg_message() -> String {
    #[cfg(target_os = "windows")]
    {
        "未检测到 ffmpeg，请先安装（例如运行 `winget install Gyan.FFmpeg`）并重启应用。".into()
    }
    #[cfg(not(target_os = "windows"))]
    {
        "未检测到 ffmpeg，请先安装（例如 `sudo apt install ffmpeg` 或 `brew install ffmpeg`）后重试。"
            .into()
    }
}

pub(crate) fn stop_child_gracefully(child: &mut Child) {
    if matches!(child.try_wait(), Ok(Some(_))) {
        return;
    }

    #[cfg(unix)]
    {
        let pid = child.id().to_string();
        let _ = Command::new("/bin/kill")
            .args(["-INT", &pid])
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .status()
            .or_else(|_| Command::new("kill").args(["-INT", &pid]).status());
    }

    #[cfg(windows)]
    {
        if let Some(mut stdin) = child.stdin.take() {
            let _ = stdin.write_all(b"q\n");
            let _ = stdin.flush();
        }
    }

    let deadline = Instant::now() + Duration::from_secs(5);
    while Instant::now() < deadline {
        if matches!(child.try_wait(), Ok(Some(_))) {
            return;
        }
        std::thread::sleep(Duration::from_millis(100));
    }

    let _ = child.kill();
    let _ = child.wait();
}

struct TempFileGuard(PathBuf);
impl Drop for TempFileGuard {
    fn drop(&mut self) {
        let _ = fs::remove_file(&self.0);
    }
}

/// Records to a temporary video via a single persistent capture process (zero per-frame fork+exec),
/// then converts to an optimized palettegen/paletteuse GIF in one `ffmpeg` pass on stop.
#[allow(clippy::too_many_arguments)]
fn run_gif_ffmpeg_pipeline(
    output_path: &str,
    video_req: &StartRecordingRequest,
    ffmpeg_path: &Path,
    fps: u8,
    max_width: u32,
    max_seconds: u64,
    stop_flag: Arc<AtomicBool>,
    frame_count: Arc<Mutex<u32>>,
) -> Result<u32, String> {
    let tmp_video = TempFileGuard(
        std::env::temp_dir().join(format!("doraemon-gif-src-{}.mp4", uuid::Uuid::new_v4())),
    );
    let tmp_video_str = tmp_video.0.to_string_lossy().to_string();
    let (mut child, _) = spawn_mp4_recorder(&tmp_video_str, video_req, Some(ffmpeg_path))?;

    let session_start = Instant::now();
    let max_duration = Duration::from_secs(max_seconds);
    while !stop_flag.load(Ordering::SeqCst) && session_start.elapsed() < max_duration {
        if matches!(child.try_wait(), Ok(Some(_))) {
            break;
        }
        let est_frames = ((session_start.elapsed().as_millis() * fps.max(1) as u128) / 1000) as u32;
        if let Ok(mut guard) = frame_count.lock() {
            *guard = est_frames;
        }
        std::thread::sleep(Duration::from_millis(50));
    }

    let recorded_ms = session_start.elapsed().as_millis();
    stop_child_gracefully(&mut child);

    let video_bytes = fs::metadata(&tmp_video.0).map(|m| m.len()).unwrap_or(0);
    if video_bytes == 0 {
        return Err("未捕获到任何画面，请确认已授予屏幕录制权限".into());
    }

    let vf = format!(
        "fps={},scale='min({},iw)':-1:flags=lanczos,split[s0][s1];[s0]palettegen=stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=3",
        fps.max(1),
        max_width
    );
    let mut convert_cmd = crate::db::hidden_command(ffmpeg_path);
    convert_cmd
        .args([
            "-y",
            "-i",
            &tmp_video_str,
            "-vf",
            &vf,
            "-loop",
            "0",
            output_path,
        ])
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null());

    let mut conv_child = convert_cmd
        .spawn()
        .map_err(|e| format!("无法启动 ffmpeg 生成 GIF: {e}"))?;
    let conv_deadline = Instant::now() + FFMPEG_GIF_ENCODE_TIMEOUT;
    let conv_status = loop {
        match conv_child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) => {
                if Instant::now() >= conv_deadline {
                    let _ = conv_child.kill();
                    let _ = conv_child.wait();
                    let _ = fs::remove_file(output_path);
                    return Err("ffmpeg 转换 GIF 超时".into());
                }
                std::thread::sleep(Duration::from_millis(50));
            }
            Err(e) => {
                let _ = conv_child.kill();
                let _ = conv_child.wait();
                let _ = fs::remove_file(output_path);
                return Err(format!("等待 ffmpeg 转换 GIF 失败: {e}"));
            }
        }
    };
    if !conv_status.success() {
        let _ = fs::remove_file(output_path);
        return Err("ffmpeg 转换 GIF 失败".into());
    }

    let final_frames = ((recorded_ms * fps.max(1) as u128) / 1000).max(1) as u32;
    if let Ok(mut guard) = frame_count.lock() {
        *guard = final_frames;
    }
    Ok(final_frames)
}

fn wait_child_interruptible(
    child: &mut Child,
    timeout: Duration,
    stop_flag: &AtomicBool,
    label: &str,
) -> Result<std::process::ExitStatus, String> {
    let deadline = Instant::now() + timeout;
    loop {
        if stop_flag.load(Ordering::SeqCst) {
            let _ = child.kill();
            let _ = child.wait();
            return Err("cancelled".into());
        }
        match child.try_wait() {
            Ok(Some(status)) => return Ok(status),
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    return Err(format!("{label} 抓帧超时"));
                }
                std::thread::sleep(Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                return Err(format!("等待 {label} 失败: {e}"));
            }
        }
    }
}

fn capture_single_png_frame(
    tmp_path: &Path,
    region: Option<&ScreenRegion>,
    stop_flag: &AtomicBool,
) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        let mut cmd = Command::new("/usr/sbin/screencapture");
        cmd.args(["-x", "-t", "png"]);
        if let Some(r) = region {
            cmd.arg("-R")
                .arg(format!("{},{},{},{}", r.x, r.y, r.width, r.height));
        }
        let mut child = cmd
            .arg(tmp_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法调用 screencapture: {e}"))?;
        let status = wait_child_interruptible(
            &mut child,
            SCREENCAPTURE_FRAME_TIMEOUT,
            stop_flag,
            "screencapture",
        )?;
        if !status.success() {
            return Err("screencapture 抓帧失败，请检查屏幕录制权限".into());
        }
        Ok(())
    }

    #[cfg(target_os = "windows")]
    {
        let ffmpeg_path = resolve_ffmpeg_path().ok_or_else(missing_ffmpeg_message)?;
        let mut cmd = crate::db::hidden_command(ffmpeg_path);
        cmd.args(["-y", "-f", "gdigrab"]);
        if let Some(r) = region {
            cmd.args([
                "-offset_x",
                &r.x.to_string(),
                "-offset_y",
                &r.y.to_string(),
                "-video_size",
                &format!("{}x{}", r.width, r.height),
            ]);
        }
        let mut child = cmd
            .args(["-i", "desktop", "-frames:v", "1"])
            .arg(tmp_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法调用 ffmpeg: {e}"))?;
        let status =
            wait_child_interruptible(&mut child, SCREENCAPTURE_FRAME_TIMEOUT, stop_flag, "ffmpeg")?;
        if !status.success() {
            return Err("ffmpeg 抓帧失败".into());
        }
        Ok(())
    }

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let ffmpeg_path = resolve_ffmpeg_path().ok_or_else(missing_ffmpeg_message)?;
        let display = std::env::var("DISPLAY").unwrap_or_else(|_| ":0.0".to_string());
        let mut cmd = Command::new(ffmpeg_path);
        cmd.args(["-y", "-f", "x11grab"]);
        let input = if let Some(r) = region {
            cmd.args(["-video_size", &format!("{}x{}", r.width, r.height)]);
            format!("{display}+{},{}", r.x, r.y)
        } else {
            display
        };
        let mut child = cmd
            .args(["-i", &input, "-frames:v", "1"])
            .arg(tmp_path)
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null())
            .spawn()
            .map_err(|e| format!("无法调用 ffmpeg: {e}"))?;
        let status =
            wait_child_interruptible(&mut child, SCREENCAPTURE_FRAME_TIMEOUT, stop_flag, "ffmpeg")?;
        if !status.success() {
            return Err("ffmpeg 抓帧失败".into());
        }
        Ok(())
    }
}

fn run_gif_capture_loop(
    output_path: &str,
    region: Option<&ScreenRegion>,
    fps: u8,
    max_width: u32,
    max_seconds: u64,
    stop_flag: Arc<AtomicBool>,
    frame_count: Arc<Mutex<u32>>,
) -> Result<u32, String> {
    let tmp_guard = TempFileGuard(
        std::env::temp_dir().join(format!("doraemon-gif-frame-{}.png", uuid::Uuid::new_v4())),
    );
    let interval = Duration::from_millis((1000 / fps.max(1) as u64).max(1));
    let max_duration = Duration::from_secs(max_seconds);
    let session_start = Instant::now();

    let mut encoder: Option<gif::Encoder<BufWriter<File>>> = None;
    let mut target_dims: Option<(u32, u32)> = None;
    let mut captured = 0u32;
    let mut consecutive_errors = 0u32;

    while !stop_flag.load(Ordering::SeqCst) && session_start.elapsed() < max_duration {
        let frame_start = Instant::now();

        if let Err(err) = capture_single_png_frame(&tmp_guard.0, region, &stop_flag) {
            let _ = fs::remove_file(&tmp_guard.0);
            if stop_flag.load(Ordering::SeqCst) || err == "cancelled" {
                break;
            }
            consecutive_errors += 1;
            if captured == 0 && consecutive_errors >= 3 {
                return Err(err);
            }
            if consecutive_errors >= 10 {
                break;
            }
            std::thread::sleep(Duration::from_millis(50));
            continue;
        }

        let decoded = decode_image_from_path_bounded(&tmp_guard.0);
        let _ = fs::remove_file(&tmp_guard.0);

        let img = match decoded {
            Ok(i) => {
                consecutive_errors = 0;
                i
            }
            Err(_) => {
                consecutive_errors += 1;
                if consecutive_errors >= 10 {
                    break;
                }
                continue;
            }
        };

        let (tw, th) = match target_dims {
            Some(dims) => dims,
            None => {
                let w = img.width().max(1);
                let h = img.height().max(1);
                let (nw, nh) = if w > max_width {
                    let nh = ((h as u64 * max_width as u64 + w as u64 / 2) / w as u64).max(1) as u32;
                    (max_width, nh)
                } else {
                    (w, h)
                };
                let dims = (nw.min(u16::MAX as u32), nh.min(u16::MAX as u32));
                let file = File::create(output_path)
                    .map_err(|e| format!("无法创建 GIF 输出文件: {e}"))?;
                let writer = BufWriter::new(file);
                let mut enc = gif::Encoder::new(writer, dims.0 as u16, dims.1 as u16, &[])
                    .map_err(|e| format!("初始化 GIF 编码器失败: {e}"))?;
                enc.set_repeat(gif::Repeat::Infinite)
                    .map_err(|e| format!("设置 GIF 循环失败: {e}"))?;
                encoder = Some(enc);
                target_dims = Some(dims);
                dims
            }
        };

        let rgba_img = if img.width() == tw && img.height() == th {
            img.into_rgba8()
        } else {
            img.resize_exact(tw, th, FilterType::Triangle).into_rgba8()
        };

        // Sleep remaining interval in small ticks so stopping responds immediately.
        while !stop_flag.load(Ordering::SeqCst) {
            let elapsed = frame_start.elapsed();
            if elapsed >= interval {
                break;
            }
            let remaining = interval - elapsed;
            std::thread::sleep(remaining.min(Duration::from_millis(25)));
        }

        let delay_cs = ((frame_start.elapsed().as_millis() + 5) / 10).clamp(2, 200) as u16;
        let mut raw = rgba_img.into_raw();
        let mut frame = gif::Frame::from_rgba_speed(tw as u16, th as u16, &mut raw, 10);
        frame.delay = delay_cs;

        if let Some(enc) = encoder.as_mut() {
            enc.write_frame(&frame)
                .map_err(|e| format!("写入 GIF 帧失败: {e}"))?;
        }

        captured += 1;
        if let Ok(mut guard) = frame_count.lock() {
            *guard = captured;
        }
    }

    if let Some(enc) = encoder.take() {
        let mut writer = enc
            .into_inner()
            .map_err(|e| format!("写入 GIF 结束标记失败: {e}"))?;
        writer
            .flush()
            .map_err(|e| format!("刷新 GIF 文件缓冲失败: {e}"))?;
    }
    if captured == 0 {
        let _ = fs::remove_file(output_path);
        return Err("未捕获到任何画面，请确认已授予屏幕录制权限".into());
    }

    Ok(captured)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_validate_hex_color() {
        assert_eq!(validate_hex_color("#fff").unwrap(), "#fff");
        assert_eq!(validate_hex_color(" #00AAff ").unwrap(), "#00AAff");
        assert_eq!(validate_hex_color("#1234").unwrap(), "#1234");
        assert_eq!(validate_hex_color("#11223344").unwrap(), "#11223344");

        assert!(validate_hex_color("red").is_err());
        assert!(validate_hex_color("#12").is_err());
        assert!(validate_hex_color("#12345").is_err());
        assert!(validate_hex_color("#zzzzzz").is_err());
        assert!(validate_hex_color("#000\" onload=\"alert(1)").is_err());
    }

    #[test]
    fn test_generate_qr_svg_valid_and_safe() {
        let svg = generate_qr_svg(
            "https://doraemon.dev".to_string(),
            "#111827".to_string(),
            "#ffffff".to_string(),
            "M".to_string(),
            None,
            None,
        )
        .unwrap();
        assert!(svg.contains("<svg"));
        assert!(svg.contains("#111827"));
        assert!(svg.contains("#ffffff"));

        let svg_custom = generate_qr_svg(
            "https://doraemon.dev".to_string(),
            "#000000".to_string(),
            "#ffffff".to_string(),
            "M".to_string(),
            Some(512),
            Some(0),
        )
        .unwrap();
        assert!(svg_custom.contains("<svg"));
        // Verify custom size and margin=0 produce distinct dimensions from default 256 + quiet_zone.
        assert_ne!(svg_custom, svg);

        assert!(generate_qr_svg(
            "".to_string(),
            "#000000".to_string(),
            "#ffffff".to_string(),
            "M".to_string(),
            None,
            None,
        )
        .is_err());

        assert!(generate_qr_svg(
            "hello".to_string(),
            "#000\"/><script>alert(1)</script>".to_string(),
            "#ffffff".to_string(),
            "M".to_string(),
            None,
            None,
        )
        .is_err());

        assert!(generate_qr_svg(
            "hello".to_string(),
            "#000".to_string(),
            "#fff".to_string(),
            "X".to_string(),
            None,
            None,
        )
        .is_err());
    }

    #[test]
    fn test_build_ico_header_and_offsets() {
        let png16 = vec![0x89, b'P', b'N', b'G', 1, 2, 3, 4];
        let png256 = vec![0x89, b'P', b'N', b'G', 9, 8, 7, 6, 5];
        let ico = build_ico_bytes(&[(16, png16.clone()), (256, png256.clone())]).unwrap();

        // ICONDIR: reserved=0, type=1, count=2
        assert_eq!(&ico[0..6], &[0, 0, 1, 0, 2, 0]);
        // Entry 0: 16x16, len=8, offset=6 + 32 = 38
        assert_eq!(ico[6], 16);
        assert_eq!(ico[7], 16);
        assert_eq!(u32::from_le_bytes(ico[14..18].try_into().unwrap()), 8);
        assert_eq!(u32::from_le_bytes(ico[18..22].try_into().unwrap()), 38);
        // Entry 1: 256 encoded as 0x00, len=9, offset=46
        assert_eq!(ico[22], 0);
        assert_eq!(ico[23], 0);
        assert_eq!(u32::from_le_bytes(ico[30..34].try_into().unwrap()), 9);
        assert_eq!(u32::from_le_bytes(ico[34..38].try_into().unwrap()), 46);
        // Payloads match
        assert_eq!(&ico[38..46], png16.as_slice());
        assert_eq!(&ico[46..55], png256.as_slice());
    }

    #[test]
    fn test_build_icns_header_and_chunks() {
        let c1 = vec![1u8, 2, 3, 4];
        let c2 = vec![5u8, 6, 7];
        let icns = build_icns_bytes(&[(*b"ic07", c1.clone()), (*b"ic10", c2.clone())]).unwrap();

        // Total length: 8 + (8 + 4) + (8 + 3) = 31
        assert_eq!(&icns[0..4], b"icns");
        assert_eq!(u32::from_be_bytes(icns[4..8].try_into().unwrap()), 31);
        // Chunk 1
        assert_eq!(&icns[8..12], b"ic07");
        assert_eq!(u32::from_be_bytes(icns[12..16].try_into().unwrap()), 12);
        assert_eq!(&icns[16..20], c1.as_slice());
        // Chunk 2
        assert_eq!(&icns[20..24], b"ic10");
        assert_eq!(u32::from_be_bytes(icns[24..28].try_into().unwrap()), 11);
        assert_eq!(&icns[28..31], c2.as_slice());
    }

    #[test]
    fn test_resolve_unique_output_path_never_overwrites_existing() {
        let dir =
            std::env::temp_dir().join(format!("doraemon-img-out-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let src = dir.join("IMG_1.png");
        let existing_jpg = dir.join("IMG_1.jpg");
        fs::write(&src, b"png").unwrap();
        fs::write(&existing_jpg, b"keep-jpg").unwrap();

        let mut claimed = HashSet::new();
        let first = resolve_unique_output_path(&src, &dir, "", "jpg", &mut claimed);
        assert_eq!(first.file_name().unwrap(), "IMG_1_converted.jpg");

        fs::write(&first, b"keep-converted").unwrap();
        let second = resolve_unique_output_path(&src, &dir, "", "jpg", &mut claimed);
        assert_eq!(second.file_name().unwrap(), "IMG_1_converted_1.jpg");

        assert_eq!(fs::read(&existing_jpg).unwrap(), b"keep-jpg");
        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_check_pixel_limit() {
        assert!(check_pixel_limit(10_000, 20_000).is_ok());
        assert!(check_pixel_limit(20_000, 20_000).is_err());
    }

    #[test]
    fn test_validate_recording_output_path() {
        let dir = std::env::temp_dir().join(format!("doraemon-rec-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let ok_mp4 = dir.join("clip.mp4");
        let ok_gif = dir.join("CLIP.GIF");
        assert!(validate_recording_output_path(ok_mp4.to_str().unwrap()).is_ok());
        assert!(validate_recording_output_path(ok_gif.to_str().unwrap()).is_ok());

        // Reject relative, traversal, NUL, leading dash, colon in filename, wrong extension, directory.
        assert!(validate_recording_output_path("relative.mp4").is_err());
        assert!(validate_recording_output_path("-flag.mp4").is_err());
        assert!(validate_recording_output_path(dir.join("-bad.mp4").to_str().unwrap()).is_err());
        assert!(validate_recording_output_path(dir.join("bad:name.mp4").to_str().unwrap()).is_err());
        assert!(validate_recording_output_path(
            &format!("{}/../escape.mp4", dir.display())
        )
        .is_err());
        assert!(validate_recording_output_path(
            &format!("{}/bad\0.mp4", dir.display())
        )
        .is_err());
        assert!(validate_recording_output_path(dir.join("out.sh").to_str().unwrap()).is_err());
        assert!(validate_recording_output_path(dir.join("out.mkv").to_str().unwrap()).is_err());
        let sub = dir.join("subdir.mp4");
        fs::create_dir_all(&sub).unwrap();
        assert!(validate_recording_output_path(sub.to_str().unwrap()).is_err());

        #[cfg(unix)]
        {
            let real = dir.join("real.mp4");
            let link = dir.join("link.mp4");
            fs::write(&real, b"x").unwrap();
            std::os::unix::fs::symlink(&real, &link).unwrap();
            assert!(validate_recording_output_path(link.to_str().unwrap()).is_err());
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_generate_app_icons_rejects_excess_sizes_and_qr_size_cap() {
        let dir = std::env::temp_dir().join(format!("doraemon-icon-cap-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();
        let src = dir.join("src.png");
        let img = RgbaImage::new(2, 2);
        fs::write(&src, encode_rgba_png(&img).unwrap()).unwrap();

        let err = generate_app_icons_blocking(IconGenRequest {
            input_path: src.to_string_lossy().to_string(),
            output_dir: dir.to_string_lossy().to_string(),
            sizes: (1..=40).collect(),
            generate_ico: false,
            generate_icns: false,
            generate_manifest: false,
        });
        assert!(err.is_err());

        let huge_b64 = "A".repeat((MAX_QR_IMAGE_BYTES / 3 + 2) * 4);
        assert!(decode_qr_image_blocking(Some(huge_b64), None).is_err());

        let _ = fs::remove_dir_all(&dir);
    }
}
