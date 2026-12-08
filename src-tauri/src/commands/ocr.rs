use crate::commands::capture::decode_data_url;
use crate::db::{hidden_command, resolve_command_path, AppState};
use crate::models::{OcrBlock, OcrResult};
use std::path::{Path, PathBuf};
use std::time::Instant;
use tauri::State;
use uuid::Uuid;

const DEFAULT_OCR_LANGUAGES: &[&str] = &["zh-Hans", "zh-Hant", "en-US"];

#[cfg(target_os = "macos")]
extern "C" {
    fn doraemon_macos_vision_ocr(
        image_path_utf8: *const std::ffi::c_char,
        languages_csv_utf8: *const std::ffi::c_char,
    ) -> *mut std::ffi::c_char;
    fn doraemon_free_c_str(ptr: *mut std::ffi::c_char);
}

#[cfg(target_os = "macos")]
struct OwnedCStr(*mut std::ffi::c_char);

#[cfg(target_os = "macos")]
impl Drop for OwnedCStr {
    fn drop(&mut self) {
        if !self.0.is_null() {
            // Safety: pointer returned by `doraemon_macos_vision_ocr` allocated via malloc/strdup.
            unsafe { doraemon_free_c_str(self.0) };
        }
    }
}

/// Reports whether the built-in OS OCR engine is available (macOS links Vision.framework directly;
/// Windows uses PowerShell 5.1 WinRT Windows.Media.Ocr). Function name preserved for PlatformInfo callers.
pub(crate) fn has_real_swift_toolchain() -> bool {
    #[cfg(target_os = "macos")]
    {
        true
    }
    #[cfg(target_os = "windows")]
    {
        resolve_command_path("powershell").is_some()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        false
    }
}

struct TempFileGuard(Option<PathBuf>);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
}

fn data_url_extension(data_url: &str) -> &'static str {
    let header = data_url.split(',').next().unwrap_or("").to_ascii_lowercase();
    if header.contains("image/jpeg") || header.contains("image/jpg") {
        "jpg"
    } else if header.contains("image/webp") {
        "webp"
    } else if header.contains("image/bmp") {
        "bmp"
    } else if header.contains("image/gif") {
        "gif"
    } else if header.contains("image/tiff") {
        "tiff"
    } else {
        "png"
    }
}

#[cfg(any(target_os = "windows", test))]
fn is_cjk_char(c: char) -> bool {
    matches!(
        c as u32,
        0x3000..=0x303F
            | 0x3040..=0x30FF
            | 0x3400..=0x4DBF
            | 0x4E00..=0x9FFF
            | 0xF900..=0xFAFF
            | 0xFF00..=0xFFEF
    )
}

/// Windows.Media.Ocr inserts spaces between every CJK character; collapse single spaces joining CJK glyphs.
#[cfg(any(target_os = "windows", test))]
fn compact_cjk_spaces(line: &str) -> String {
    let chars: Vec<char> = line.chars().collect();
    let mut out = String::with_capacity(line.len());
    for i in 0..chars.len() {
        let ch = chars[i];
        if ch == ' '
            && i > 0
            && i + 1 < chars.len()
            && is_cjk_char(chars[i - 1])
            && is_cjk_char(chars[i + 1])
        {
            continue;
        }
        out.push(ch);
    }
    out
}

pub fn sanitize_languages(languages: Option<Vec<String>>) -> Vec<String> {
    let cleaned: Vec<String> = languages
        .unwrap_or_default()
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| {
            (2..=20).contains(&s.len())
                && s.bytes()
                    .all(|b| b.is_ascii_alphanumeric() || b == b'-' || b == b'_')
        })
        .collect();
    if cleaned.is_empty() {
        DEFAULT_OCR_LANGUAGES
            .iter()
            .map(|s| (*s).to_string())
            .collect()
    } else {
        cleaned
    }
}

pub fn map_tesseract_languages(languages: &[String]) -> String {
    let mut mapped: Vec<&'static str> = Vec::new();
    for lang in languages {
        let code = match lang.to_ascii_lowercase().as_str() {
            "zh-hans" | "zh-cn" | "zh" | "chi_sim" => "chi_sim",
            "zh-hant" | "zh-tw" | "zh-hk" | "chi_tra" => "chi_tra",
            "en-us" | "en-gb" | "en" | "eng" => "eng",
            "ja-jp" | "ja" | "jpn" => "jpn",
            "ko-kr" | "ko" | "kor" => "kor",
            _ => continue,
        };
        if !mapped.contains(&code) {
            mapped.push(code);
        }
    }
    if mapped.is_empty() {
        "chi_sim+eng".to_string()
    } else {
        mapped.join("+")
    }
}

#[cfg(any(target_os = "macos", target_os = "windows", test))]
fn parse_normalized_blocks(val: &serde_json::Value) -> Vec<OcrBlock> {
    let items: Vec<&serde_json::Value> = match val.as_array() {
        Some(arr) => arr.iter().collect(),
        None if val.is_object() => vec![val],
        None => return Vec::new(),
    };
    let mut out = Vec::with_capacity(items.len());
    for item in items {
        let Some(text) = item.get("text").and_then(|v| v.as_str()).map(str::trim) else {
            continue;
        };
        if text.is_empty() {
            continue;
        }
        let (Some(x), Some(y), Some(w), Some(h)) = (
            item.get("x").and_then(|v| v.as_f64()),
            item.get("y").and_then(|v| v.as_f64()),
            item.get("width").and_then(|v| v.as_f64()),
            item.get("height").and_then(|v| v.as_f64()),
        ) else {
            continue;
        };
        if ![x, y, w, h].iter().all(|v| v.is_finite()) {
            continue;
        }
        let cx = x.clamp(0.0, 1.0);
        let cy = y.clamp(0.0, 1.0);
        let cw = w.clamp(0.0, 1.0 - cx);
        let ch = h.clamp(0.0, 1.0 - cy);
        if cw <= 0.0 || ch <= 0.0 {
            continue;
        }
        out.push(OcrBlock {
            text: text.to_string(),
            x: cx,
            y: cy,
            width: cw,
            height: ch,
        });
    }
    out
}

#[cfg(any(target_os = "macos", test))]
fn parse_vision_json(stdout: &[u8]) -> Result<(String, Vec<String>, Vec<OcrBlock>), String> {
    let raw = String::from_utf8_lossy(stdout);
    let line = raw
        .lines()
        .rev()
        .find(|l| !l.trim().is_empty())
        .ok_or_else(|| "Apple Vision OCR 未返回结果".to_string())?;
    let val: serde_json::Value =
        serde_json::from_str(line).map_err(|e| format!("解析 Apple Vision OCR 输出失败: {e}"))?;
    if val["ok"].as_bool() != Some(true) {
        let msg = val["error"].as_str().unwrap_or("unknown-error");
        return Err(format!("Apple Vision OCR 识别失败: {msg}"));
    }
    let lines: Vec<String> = val["lines"]
        .as_array()
        .map(|arr| {
            arr.iter()
                .filter_map(|v| v.as_str().map(str::trim).filter(|s| !s.is_empty()))
                .map(ToString::to_string)
                .collect()
        })
        .unwrap_or_default();
    let text = val["text"]
        .as_str()
        .map(ToString::to_string)
        .unwrap_or_else(|| lines.join("\n"));
    let blocks = parse_normalized_blocks(&val["blocks"]);
    Ok((text, lines, blocks))
}

#[cfg(target_os = "macos")]
fn run_macos_vision_ocr(
    img_path: &Path,
    languages: &[String],
) -> Result<(String, Vec<String>, Vec<OcrBlock>, String), String> {
    use std::ffi::{CStr, CString};

    let path_str = img_path
        .to_str()
        .ok_or_else(|| "图片路径包含无效 UTF-8 字符".to_string())?;
    let c_path = CString::new(path_str).map_err(|_| "图片路径包含空字符".to_string())?;
    let c_langs = CString::new(languages.join(",")).map_err(|_| "语言参数无效".to_string())?;

    // Safety: valid NUL-terminated UTF-8 pointers; returned buffer freed by OwnedCStr.
    let raw_ptr = unsafe { doraemon_macos_vision_ocr(c_path.as_ptr(), c_langs.as_ptr()) };
    if raw_ptr.is_null() {
        return Err("Apple Vision OCR 内存分配失败".to_string());
    }
    let guard = OwnedCStr(raw_ptr);
    let bytes = unsafe { CStr::from_ptr(guard.0) }.to_bytes();
    let (text, lines, blocks) = parse_vision_json(bytes)?;
    Ok((text, lines, blocks, "Apple Vision".to_string()))
}

const OCR_SUBPROCESS_TIMEOUT: std::time::Duration = std::time::Duration::from_secs(30);
const MAX_OCR_SUBPROCESS_OUTPUT: usize = 8 * 1024 * 1024;

fn run_ocr_cmd_with_timeout(
    cmd: &mut std::process::Command,
    timeout: std::time::Duration,
    label: &str,
) -> Result<std::process::Output, String> {
    use std::io::Read;
    use std::process::Stdio;

    cmd.stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped());
    let mut child = cmd.spawn().map_err(|e| format!("调用 {label} 失败: {e}"))?;
    let stdout_pipe = child.stdout.take();
    let stderr_pipe = child.stderr.take();

    let out_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stdout_pipe {
            let _ = pipe.take(MAX_OCR_SUBPROCESS_OUTPUT as u64).read_to_end(&mut buf);
        }
        buf
    });
    let err_handle = std::thread::spawn(move || {
        let mut buf = Vec::new();
        if let Some(pipe) = stderr_pipe {
            let _ = pipe.take(1024 * 1024).read_to_end(&mut buf);
        }
        buf
    });

    let deadline = Instant::now() + timeout;
    let status = loop {
        match child.try_wait() {
            Ok(Some(s)) => break s,
            Ok(None) => {
                if Instant::now() >= deadline {
                    let _ = child.kill();
                    let _ = child.wait();
                    let _ = out_handle.join();
                    let _ = err_handle.join();
                    return Err(format!("{label} 执行超时（超过 {} 秒）", timeout.as_secs()));
                }
                std::thread::sleep(std::time::Duration::from_millis(25));
            }
            Err(e) => {
                let _ = child.kill();
                let _ = child.wait();
                let _ = out_handle.join();
                let _ = err_handle.join();
                return Err(format!("等待 {label} 失败: {e}"));
            }
        }
    };

    let stdout = out_handle.join().unwrap_or_default();
    let stderr = err_handle.join().unwrap_or_default();
    Ok(std::process::Output {
        status,
        stdout,
        stderr,
    })
}

fn run_tesseract_ocr(
    tesseract_bin: &Path,
    img_path: &Path,
    languages: &[String],
    allow_eng_fallback: bool,
) -> Result<(String, Vec<String>, Vec<OcrBlock>, String), String> {
    if img_path.as_os_str().to_string_lossy().starts_with('-') {
        return Err("图片路径不能以 `-` 开头".to_string());
    }
    let tess_langs = map_tesseract_languages(languages);
    let mut cmd = hidden_command(tesseract_bin);
    cmd.arg(img_path).args(["stdout", "-l", &tess_langs]);
    let mut out = run_ocr_cmd_with_timeout(&mut cmd, OCR_SUBPROCESS_TIMEOUT, "tesseract")?;

    if !out.status.success() && allow_eng_fallback && tess_langs != "eng" {
        let mut fb_cmd = hidden_command(tesseract_bin);
        fb_cmd.arg(img_path).args(["stdout", "-l", "eng"]);
        out = run_ocr_cmd_with_timeout(&mut fb_cmd, OCR_SUBPROCESS_TIMEOUT, "tesseract")?;
    }

    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(format!("Tesseract OCR 识别失败: {stderr}"));
    }

    let raw = String::from_utf8_lossy(&out.stdout);
    let lines: Vec<String> = raw
        .replace("\r\n", "\n")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(ToString::to_string)
        .collect();
    let text = lines.join("\n");
    // shortcut: tesseract plain stdout omits bounding boxes; overlay falls back to text list, switch to tesseract TSV if needed
    Ok((text, lines, Vec::new(), "Tesseract".to_string()))
}

#[cfg(any(target_os = "windows", test))]
fn parse_windows_ocr_output(stdout: &[u8]) -> (Vec<String>, Vec<OcrBlock>) {
    let raw = String::from_utf8_lossy(stdout).replace("\r\n", "\n");
    if let Some(last) = raw.lines().rev().find(|l| !l.trim().is_empty()) {
        if let Ok(val) = serde_json::from_str::<serde_json::Value>(last) {
            let mut blocks = parse_normalized_blocks(&val["blocks"]);
            for blk in &mut blocks {
                blk.text = compact_cjk_spaces(&blk.text);
            }
            let lines: Vec<String> = match val.get("lines") {
                Some(serde_json::Value::Array(arr)) => arr
                    .iter()
                    .filter_map(|v| v.as_str())
                    .map(|l| compact_cjk_spaces(l.trim()))
                    .filter(|l| !l.is_empty())
                    .collect(),
                Some(serde_json::Value::String(s)) => {
                    let t = compact_cjk_spaces(s.trim());
                    if t.is_empty() { Vec::new() } else { vec![t] }
                }
                _ => blocks.iter().map(|b| b.text.clone()).collect(),
            };
            return (lines, blocks);
        }
    }
    let lines = raw
        .lines()
        .map(|l| compact_cjk_spaces(l.trim()))
        .filter(|l| !l.is_empty())
        .collect();
    (lines, Vec::new())
}

#[cfg(any(target_os = "windows", test))]
fn strip_win_extended_prefix(s: &str) -> String {
    if let Some(unc) = s.strip_prefix(r"\\?\UNC\") {
        format!(r"\\{unc}")
    } else {
        s.strip_prefix(r"\\?\").unwrap_or(s).to_string()
    }
}

#[cfg(target_os = "windows")]
fn winrt_friendly_path(path: &Path) -> String {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = abs.to_string_lossy();
    // WinRT StorageFile::GetFileFromPathAsync rejects extended-length `\\?\` paths.
    strip_win_extended_prefix(&s)
}

#[cfg(target_os = "windows")]
fn run_windows_media_ocr(
    img_path: &Path,
    languages: &[String],
) -> Result<(String, Vec<String>, Vec<OcrBlock>, String), String> {
    // shortcut: uses Windows PowerShell 5.1 WinRT Windows.Media.Ocr to avoid pulling the full `windows` crate
    let script = r#"
$ErrorActionPreference = 'Stop'
[Console]::OutputEncoding = [System.Text.Encoding]::UTF8
$OutputEncoding = [System.Text.Encoding]::UTF8
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.FileAccessMode, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Storage.Streams.IRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapPixelFormat, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Media.Ocr, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrResult, Windows.Media.Ocr, ContentType = WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1'
})[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$engine = $null
$avail = [Windows.Media.Ocr.OcrEngine]::AvailableRecognizerLanguages
$reqLangs = @()
if ($env:DORAEMON_OCR_LANGS) {
  $reqLangs = $env:DORAEMON_OCR_LANGS.Split(',') | ForEach-Object { $_.Trim() } | Where-Object { $_ }
}
foreach ($req in $reqLangs) {
  $reqLow = $req.ToLowerInvariant()
  $match = $avail | Where-Object {
    $t = $_.LanguageTag.ToLowerInvariant()
    $t -eq $reqLow -or $t.StartsWith($reqLow + '-') -or ($reqLow -eq 'zh-hans' -and ($t -like 'zh-cn*' -or $t -like 'zh-hans*')) -or ($reqLow -eq 'zh-hant' -and ($t -like 'zh-tw*' -or $t -like 'zh-hk*' -or $t -like 'zh-hant*'))
  } | Select-Object -First 1
  if ($match) {
    $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($match)
    if ($engine) { break }
  }
}
if (-not $engine) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
}
if (-not $engine -and $avail.Count -gt 0) {
  $engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($avail[0])
}
if (-not $engine) {
  throw 'Windows.Media.Ocr 未找到可用语言包（请在 Windows 设置 -> 时间和语言 -> 语言 中安装对应 OCR 语言）'
}
$stream = $null
$bitmap = $null
try {
  $file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:DORAEMON_OCR_IMG)) ([Windows.Storage.StorageFile])
  $stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
  $decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
  $bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
  if ($bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8 -and $bitmap.BitmapPixelFormat -ne [Windows.Graphics.Imaging.BitmapPixelFormat]::Gray8) {
    $conv = [Windows.Graphics.Imaging.SoftwareBitmap]::Convert($bitmap, [Windows.Graphics.Imaging.BitmapPixelFormat]::Bgra8)
    $bitmap.Dispose()
    $bitmap = $conv
  }
  $res = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
  $pw = [double][Math]::Max(1, $bitmap.PixelWidth)
  $ph = [double][Math]::Max(1, $bitmap.PixelHeight)
  $outLines = New-Object System.Collections.ArrayList
  $outBlocks = New-Object System.Collections.ArrayList
  foreach ($ln in $res.Lines) {
    $t = $ln.Text.Trim()
    if (-not $t) { continue }
    [void]$outLines.Add($t)
    if ($ln.Words.Count -gt 0) {
      $minX = [double]::PositiveInfinity; $minY = [double]::PositiveInfinity
      $maxX = 0.0; $maxY = 0.0
      foreach ($w in $ln.Words) {
        $r = $w.BoundingRect
        if ($r.X -lt $minX) { $minX = $r.X }
        if ($r.Y -lt $minY) { $minY = $r.Y }
        if (($r.X + $r.Width) -gt $maxX) { $maxX = $r.X + $r.Width }
        if (($r.Y + $r.Height) -gt $maxY) { $maxY = $r.Y + $r.Height }
      }
      if ($maxX -gt $minX -and $maxY -gt $minY) {
        [void]$outBlocks.Add(@{
          text = $t
          x = $minX / $pw
          y = $minY / $ph
          width = ($maxX - $minX) / $pw
          height = ($maxY - $minY) / $ph
        })
      }
    }
  }
  @{ lines = @($outLines); blocks = @($outBlocks) } | ConvertTo-Json -Compress -Depth 4
} finally {
  if ($bitmap) { $bitmap.Dispose() }
  if ($stream) { $stream.Dispose() }
}
"#;
    let mut cmd = hidden_command("powershell");
    cmd.args([
        "-NoProfile",
        "-NonInteractive",
        "-ExecutionPolicy",
        "Bypass",
        "-Command",
        script,
    ])
    .env("DORAEMON_OCR_IMG", winrt_friendly_path(img_path))
    .env("DORAEMON_OCR_LANGS", languages.join(","));
    let out = run_ocr_cmd_with_timeout(&mut cmd, OCR_SUBPROCESS_TIMEOUT, "Windows.Media.Ocr")?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Windows.Media.Ocr 执行失败".to_string()
        } else {
            stderr
        });
    }
    let (lines, blocks) = parse_windows_ocr_output(&out.stdout);
    Ok((lines.join("\n"), lines, blocks, "Windows.Media.Ocr".to_string()))
}

fn run_ocr_sync(
    data_dir: &Path,
    mut image_data_url: Option<String>,
    image_path: Option<String>,
    languages: Vec<String>,
) -> Result<OcrResult, String> {
    let started = Instant::now();
    let mut _temp_guard = TempFileGuard(None);

    let resolved_path = if let Some(url) = image_data_url
        .take()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
    {
        let bytes = decode_data_url(&url)?;
        let ext = data_url_extension(&url);
        drop(url);
        let tmp_dir = data_dir.join("tmp");
        std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时 OCR 目录失败: {e}"))?;
        let tmp_path = tmp_dir.join(format!("ocr-{}.{ext}", Uuid::new_v4()));
        _temp_guard = TempFileGuard(Some(tmp_path.clone()));
        std::fs::write(&tmp_path, &bytes).map_err(|e| format!("写入临时 OCR 图片失败: {e}"))?;
        drop(bytes);
        tmp_path
    } else if let Some(p) = image_path
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        if p.contains('\0') {
            return Err("图片路径无效".to_string());
        }
        let path = PathBuf::from(p);
        if !path.is_file() {
            return Err(format!("图片文件不存在: {p}"));
        }
        path
    } else {
        return Err("请提供要识别的图片（imageDataUrl 或 imagePath）".to_string());
    };

    #[cfg(target_os = "macos")]
    let outcome = match run_macos_vision_ocr(&resolved_path, &languages) {
        Ok(res) => Ok(res),
        Err(vision_err) => {
            if let Some(tess_bin) = resolve_command_path("tesseract") {
                run_tesseract_ocr(&tess_bin, &resolved_path, &languages, true)
            } else {
                Err(format!(
                    "{vision_err}；也可通过 `brew install tesseract tesseract-lang` 安装 Tesseract 作为备用引擎"
                ))
            }
        }
    };

    #[cfg(target_os = "windows")]
    let outcome = if let Some(tess_bin) = resolve_command_path("tesseract") {
        // Try exact requested Tesseract languages first; before falling back to English-only,
        // prefer built-in Windows.Media.Ocr so CJK images don't degrade into garbled Latin.
        match run_tesseract_ocr(&tess_bin, &resolved_path, &languages, false) {
            Ok(res) => Ok(res),
            Err(tess_err) => match run_windows_media_ocr(&resolved_path, &languages) {
                Ok(res) => Ok(res),
                Err(_) => run_tesseract_ocr(&tess_bin, &resolved_path, &languages, true)
                    .map_err(|_| tess_err),
            },
        }
    } else {
        run_windows_media_ocr(&resolved_path, &languages).map_err(|e| {
            format!("OCR 不可用（{e}），也可安装 Tesseract: winget install UB-Mannheim.TesseractOCR")
        })
    };

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let outcome = match resolve_command_path("tesseract") {
        Some(tess_bin) => run_tesseract_ocr(&tess_bin, &resolved_path, &languages, true).map_err(
            |e| {
                format!("{e}。请安装 Tesseract（例如 `sudo apt install tesseract-ocr tesseract-ocr-chi-sim`）")
            },
        ),
        None => Err(
            "未安装 tesseract。请安装 Tesseract（例如 `sudo apt install tesseract-ocr tesseract-ocr-chi-sim`）"
                .to_string(),
        ),
    };

    let (text, lines, blocks, engine) = outcome?;
    Ok(OcrResult {
        text,
        lines,
        blocks,
        engine,
        duration_ms: started.elapsed().as_millis() as u64,
    })
}

#[tauri::command]
pub async fn run_ocr(
    state: State<'_, AppState>,
    image_data_url: Option<String>,
    image_path: Option<String>,
    languages: Option<Vec<String>>,
) -> Result<OcrResult, String> {
    let data_dir = state.db.data_dir.clone();
    let langs = sanitize_languages(languages);
    tokio::task::spawn_blocking(move || run_ocr_sync(&data_dir, image_data_url, image_path, langs))
        .await
        .map_err(|e| format!("OCR 任务异常中断: {e}"))?
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sanitizes_and_maps_ocr_languages() {
        let langs = sanitize_languages(Some(vec![
            " zh-Hans ".into(),
            "en-US".into(),
            "bad;lang".into(),
            "ja-JP".into(),
        ]));
        assert_eq!(langs, vec!["zh-Hans", "en-US", "ja-JP"]);
        assert_eq!(map_tesseract_languages(&langs), "chi_sim+eng+jpn");

        let defaults = sanitize_languages(None);
        assert_eq!(defaults, vec!["zh-Hans", "zh-Hant", "en-US"]);
        assert_eq!(map_tesseract_languages(&defaults), "chi_sim+chi_tra+eng");
    }

    #[test]
    fn extracts_data_url_extension_and_compacts_cjk_spaces() {
        assert_eq!(data_url_extension("data:image/jpeg;base64,abc"), "jpg");
        assert_eq!(data_url_extension("data:image/webp;base64,abc"), "webp");
        assert_eq!(data_url_extension("data:image/png;base64,abc"), "png");
        assert_eq!(compact_cjk_spaces("你 好 世 界 Hello World 测 试"), "你好世界 Hello World 测试");
    }

    #[test]
    fn parses_vision_json_payload() {
        let ok = br#"{"ok":true,"text":"Hello\nWorld","lines":["Hello","World"],"blocks":[{"text":"Hello","x":0.1,"y":0.2,"width":0.3,"height":0.05},{"text":"bad","x":0.5,"y":0.5,"width":0,"height":0.1}]}"#;
        let (text, lines, blocks) = parse_vision_json(ok).unwrap();
        assert_eq!(text, "Hello\nWorld");
        assert_eq!(lines, vec!["Hello", "World"]);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].text, "Hello");
        assert!((blocks[0].x - 0.1).abs() < 1e-9);

        let legacy = br#"{"ok":true,"text":"Only","lines":["Only"]}"#;
        let (_, _, legacy_blocks) = parse_vision_json(legacy).unwrap();
        assert!(legacy_blocks.is_empty());

        let err = br#"{"ok":false,"error":"failed-to-decode-image","lines":[]}"#;
        assert!(parse_vision_json(err).unwrap_err().contains("failed-to-decode-image"));
    }

    #[test]
    fn parses_windows_ocr_json_with_single_and_array_entries() {
        let single = r#"{"lines":"你 好","blocks":{"text":"你 好","x":0.1,"y":0.2,"width":0.4,"height":0.1}}"#.as_bytes();
        let (lines, blocks) = parse_windows_ocr_output(single);
        assert_eq!(lines, vec!["你好"]);
        assert_eq!(blocks.len(), 1);
        assert_eq!(blocks[0].text, "你好");
    }

    #[test]
    fn strips_windows_extended_and_unc_prefixes_and_rejects_dash_path() {
        assert_eq!(
            strip_win_extended_prefix(r"\\?\UNC\server\share\shot.png"),
            r"\\server\share\shot.png"
        );
        assert_eq!(
            strip_win_extended_prefix(r"\\?\C:\Users\demo\shot.png"),
            r"C:\Users\demo\shot.png"
        );
        assert_eq!(strip_win_extended_prefix(r"C:\shot.png"), r"C:\shot.png");
        assert!(run_tesseract_ocr(Path::new("tesseract"), Path::new("-evil.png"), &[], false).is_err());
    }
}
