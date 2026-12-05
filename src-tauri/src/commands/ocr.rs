use crate::commands::capture::decode_data_url;
use crate::db::{command_exists, hidden_command, AppState};
use crate::models::OcrResult;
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
        command_exists("powershell")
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

#[cfg(any(target_os = "macos", test))]
fn parse_vision_json(stdout: &[u8]) -> Result<(String, Vec<String>), String> {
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
    Ok((text, lines))
}

#[cfg(target_os = "macos")]
fn run_macos_vision_ocr(
    img_path: &Path,
    languages: &[String],
) -> Result<(String, Vec<String>, String), String> {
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
    let (text, lines) = parse_vision_json(bytes)?;
    Ok((text, lines, "Apple Vision".to_string()))
}

fn run_tesseract_ocr(
    img_path: &Path,
    languages: &[String],
    allow_eng_fallback: bool,
) -> Result<(String, Vec<String>, String), String> {
    if !command_exists("tesseract") {
        return Err("未安装 tesseract".to_string());
    }
    let tess_langs = map_tesseract_languages(languages);
    let mut out = hidden_command("tesseract")
        .arg(img_path)
        .args(["stdout", "-l", &tess_langs])
        .output()
        .map_err(|e| format!("调用 tesseract 失败: {e}"))?;

    if !out.status.success() && allow_eng_fallback && tess_langs != "eng" {
        out = hidden_command("tesseract")
            .arg(img_path)
            .args(["stdout", "-l", "eng"])
            .output()
            .map_err(|e| format!("调用 tesseract 失败: {e}"))?;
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
    Ok((text, lines, "Tesseract".to_string()))
}

#[cfg(target_os = "windows")]
fn winrt_friendly_path(path: &Path) -> String {
    let abs = std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    let s = abs.to_string_lossy().to_string();
    // WinRT StorageFile::GetFileFromPathAsync rejects extended-length `\\?\` paths.
    s.strip_prefix(r"\\?\").unwrap_or(&s).to_string()
}

#[cfg(target_os = "windows")]
fn run_windows_media_ocr(
    img_path: &Path,
    languages: &[String],
) -> Result<(String, Vec<String>, String), String> {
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
  $res.Lines | ForEach-Object { $_.Text }
} finally {
  if ($bitmap) { $bitmap.Dispose() }
  if ($stream) { $stream.Dispose() }
}
"#;
    let out = hidden_command("powershell")
        .args(["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", script])
        .env("DORAEMON_OCR_IMG", winrt_friendly_path(img_path))
        .env("DORAEMON_OCR_LANGS", languages.join(","))
        .output()
        .map_err(|e| format!("调用 Windows.Media.Ocr 失败: {e}"))?;
    if !out.status.success() {
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Windows.Media.Ocr 执行失败".to_string()
        } else {
            stderr
        });
    }
    let lines: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .replace("\r\n", "\n")
        .lines()
        .map(|l| compact_cjk_spaces(l.trim()))
        .filter(|l| !l.is_empty())
        .collect();
    Ok((lines.join("\n"), lines, "Windows.Media.Ocr".to_string()))
}

fn run_ocr_sync(
    data_dir: &Path,
    image_data_url: Option<String>,
    image_path: Option<String>,
    languages: Vec<String>,
) -> Result<OcrResult, String> {
    let started = Instant::now();
    let mut _temp_guard = TempFileGuard(None);

    let resolved_path = if let Some(url) = image_data_url
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        let bytes = decode_data_url(url)?;
        let ext = data_url_extension(url);
        let tmp_dir = data_dir.join("tmp");
        std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时 OCR 目录失败: {e}"))?;
        let tmp_path = tmp_dir.join(format!("ocr-{}.{ext}", Uuid::new_v4()));
        std::fs::write(&tmp_path, &bytes).map_err(|e| format!("写入临时 OCR 图片失败: {e}"))?;
        _temp_guard = TempFileGuard(Some(tmp_path.clone()));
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
            if command_exists("tesseract") {
                run_tesseract_ocr(&resolved_path, &languages, true)
            } else {
                Err(format!(
                    "{vision_err}；也可通过 `brew install tesseract tesseract-lang` 安装 Tesseract 作为备用引擎"
                ))
            }
        }
    };

    #[cfg(target_os = "windows")]
    let outcome = if command_exists("tesseract") {
        // Try exact requested Tesseract languages first; before falling back to English-only,
        // prefer built-in Windows.Media.Ocr so CJK images don't degrade into garbled Latin.
        match run_tesseract_ocr(&resolved_path, &languages, false) {
            Ok(res) => Ok(res),
            Err(tess_err) => match run_windows_media_ocr(&resolved_path, &languages) {
                Ok(res) => Ok(res),
                Err(_) => run_tesseract_ocr(&resolved_path, &languages, true)
                    .map_err(|_| tess_err),
            },
        }
    } else {
        run_windows_media_ocr(&resolved_path, &languages).map_err(|e| {
            format!("OCR 不可用（{e}），也可安装 Tesseract: winget install UB-Mannheim.TesseractOCR")
        })
    };

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let outcome = run_tesseract_ocr(&resolved_path, &languages, true).map_err(|e| {
        format!("{e}。请安装 Tesseract（例如 `sudo apt install tesseract-ocr tesseract-ocr-chi-sim`）")
    });

    let (text, lines, engine) = outcome?;
    Ok(OcrResult {
        text,
        lines,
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
        let ok = br#"{"ok":true,"text":"Hello\nWorld","lines":["Hello","World"]}"#;
        let (text, lines) = parse_vision_json(ok).unwrap();
        assert_eq!(text, "Hello\nWorld");
        assert_eq!(lines, vec!["Hello", "World"]);

        let err = br#"{"ok":false,"error":"failed-to-decode-image","lines":[]}"#;
        assert!(parse_vision_json(err).unwrap_err().contains("failed-to-decode-image"));
    }
}
