use crate::commands::capture::decode_data_url;
use crate::db::{command_exists, AppState};
use crate::models::OcrResult;
#[cfg(any(target_os = "macos", test))]
use sha2::{Digest, Sha256};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::OnceLock;
use std::time::Instant;
use tauri::State;
use uuid::Uuid;

#[cfg(target_os = "macos")]
use std::sync::Mutex;

const DEFAULT_OCR_LANGUAGES: &[&str] = &["zh-Hans", "zh-Hant", "en-US"];

#[cfg(any(target_os = "macos", test))]
fn short_sha256_prefix(input: &str) -> String {
    let digest = Sha256::digest(input.as_bytes());
    hex::encode(&digest[..6])
}

#[cfg(target_os = "macos")]
fn resolved_macos_swiftc() -> Option<&'static PathBuf> {
    static SWIFTC_PATH: OnceLock<Option<PathBuf>> = OnceLock::new();
    SWIFTC_PATH
        .get_or_init(|| {
            let out = Command::new("/usr/bin/xcrun")
                .args(["--find", "swiftc"])
                .output()
                .ok()?;
            if !out.status.success() {
                return None;
            }
            let raw = String::from_utf8_lossy(&out.stdout).trim().to_string();
            if raw.is_empty() {
                return None;
            }
            let p = PathBuf::from(raw);
            p.is_file().then_some(p)
        })
        .as_ref()
}

/// Check whether a real Swift toolchain is installed (avoids macOS `/usr/bin/swiftc` xcrun shim false positives).
pub(crate) fn has_real_swift_toolchain() -> bool {
    #[cfg(target_os = "macos")]
    {
        resolved_macos_swiftc().is_some()
    }
    #[cfg(not(target_os = "macos"))]
    {
        static HAS_SWIFT: OnceLock<bool> = OnceLock::new();
        *HAS_SWIFT.get_or_init(|| command_exists("swiftc") || command_exists("swift"))
    }
}

/// Offline Apple Vision OCR helper inspired by devoo/public/services/region-screenshot/macos-snapshot.swift.
/// Includes EXIF orientation detection, VNRecognizeTextRequestRevision3 (macOS 13+), and reading-order line grouping.
#[cfg(target_os = "macos")]
const SWIFT_OCR_SOURCE: &str = r#"
import Foundation
import ImageIO
import Vision

struct OcrBlock {
  let text: String
  let x: Double
  let y: Double
  let width: Double
  let height: Double
  var bottom: Double { y + height }
  var centerY: Double { y + height * 0.5 }
}

final class OcrLineGroup {
  var blocks: [OcrBlock]
  var top: Double
  var bottom: Double
  var centerYSum: Double
  var heightSum: Double

  init(_ first: OcrBlock) {
    self.blocks = [first]
    self.top = first.y
    self.bottom = first.bottom
    self.centerYSum = first.centerY
    self.heightSum = first.height
  }

  var avgCenterY: Double { centerYSum / Double(blocks.count) }
  var avgHeight: Double { heightSum / Double(blocks.count) }
  var minX: Double { blocks.map(\.x).min() ?? 0 }

  func add(_ block: OcrBlock) {
    blocks.append(block)
    top = min(top, block.y)
    bottom = max(bottom, block.bottom)
    centerYSum += block.centerY
    heightSum += block.height
  }
}

func layoutReadingOrder(_ rawBlocks: [OcrBlock]) -> [String] {
  if rawBlocks.isEmpty { return [] }
  let byVertical = rawBlocks.sorted { a, b in
    if abs(a.centerY - b.centerY) > 1e-6 { return a.centerY < b.centerY }
    if abs(a.y - b.y) > 1e-6 { return a.y < b.y }
    return a.x < b.x
  }

  var lines: [OcrLineGroup] = []
  for block in byVertical {
    var bestIndex: Int?
    var bestDist = Double.greatestFiniteMagnitude
    for (idx, line) in lines.enumerated() {
      let overlap = min(line.bottom, block.bottom) - max(line.top, block.y)
      let minH = max(1e-6, min(line.avgHeight, block.height))
      let maxH = max(1e-6, max(line.avgHeight, block.height))
      let dist = abs(line.avgCenterY - block.centerY)
      if overlap >= 0.45 * minH && dist <= 0.65 * maxH && dist < bestDist {
        bestDist = dist
        bestIndex = idx
      }
    }
    if let idx = bestIndex {
      lines[idx].add(block)
    } else {
      lines.append(OcrLineGroup(block))
    }
  }

  lines.sort { a, b in
    if abs(a.avgCenterY - b.avgCenterY) > 1e-6 { return a.avgCenterY < b.avgCenterY }
    if abs(a.top - b.top) > 1e-6 { return a.top < b.top }
    return a.minX < b.minX
  }

  return lines.map { line in
    line.blocks
      .sorted { a, b in
        if abs(a.x - b.x) > 1e-6 { return a.x < b.x }
        return a.y < b.y
      }
      .map(\.text)
      .joined(separator: " ")
  }
}

func emit(_ obj: [String: Any]) {
  if let data = try? JSONSerialization.data(withJSONObject: obj),
     let text = String(data: data, encoding: .utf8) {
    FileHandle.standardOutput.write((text + "\n").data(using: .utf8)!)
  }
}

var imagePath: String?
var languages = ["zh-Hans", "zh-Hant", "en-US"]
let args = Array(CommandLine.arguments.dropFirst())
var i = 0
while i < args.count {
  if args[i] == "--languages", i + 1 < args.count {
    let parsed = args[i + 1]
      .split(separator: ",")
      .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
      .filter { !$0.isEmpty }
    if !parsed.isEmpty { languages = parsed }
    i += 2
  } else if imagePath == nil {
    imagePath = args[i]
    i += 1
  } else {
    i += 1
  }
}

guard let path = imagePath, !path.isEmpty else {
  emit(["ok": false, "error": "missing-image-path", "lines": []])
  exit(1)
}

let url = URL(fileURLWithPath: path)
guard FileManager.default.isReadableFile(atPath: url.path),
      let source = CGImageSourceCreateWithURL(url as CFURL, nil),
      let cgImage = CGImageSourceCreateImageAtIndex(source, 0, nil),
      cgImage.width > 0, cgImage.height > 0
else {
  emit(["ok": false, "error": "failed-to-decode-image", "lines": []])
  exit(1)
}

var orientation: CGImagePropertyOrientation = .up
if let props = CGImageSourceCopyPropertiesAtIndex(source, 0, nil) as? [CFString: Any],
   let rawOrient = props[kCGImagePropertyOrientation] as? UInt32,
   let parsedOrient = CGImagePropertyOrientation(rawValue: rawOrient) {
  orientation = parsedOrient
}

var captured: [OcrBlock] = []
var recError: Error?
let request = VNRecognizeTextRequest { req, err in
  if let err = err {
    recError = err
    return
  }
  guard let obs = req.results as? [VNRecognizedTextObservation] else { return }
  for item in obs {
    guard let top = item.topCandidates(1).first else { continue }
    let text = top.string.trimmingCharacters(in: .whitespacesAndNewlines)
    if text.isEmpty { continue }
    let bb = item.boundingBox
    let x = max(0.0, min(1.0, Double(bb.origin.x)))
    let y = max(0.0, min(1.0, Double(1.0 - bb.origin.y - bb.size.height)))
    let w = max(0.0, min(1.0 - x, Double(bb.size.width)))
    let h = max(0.0, min(1.0 - y, Double(bb.size.height)))
    captured.append(OcrBlock(text: text, x: x, y: y, width: w, height: h))
  }
}

request.recognitionLevel = .accurate
request.usesLanguageCorrection = true
if #available(macOS 13.0, *) {
  request.revision = VNRecognizeTextRequestRevision3
}
request.recognitionLanguages = languages

let handler = VNImageRequestHandler(cgImage: cgImage, orientation: orientation, options: [:])
do {
  try handler.perform([request])
} catch {
  emit(["ok": false, "error": error.localizedDescription, "lines": []])
  exit(1)
}

if let err = recError {
  emit(["ok": false, "error": err.localizedDescription, "lines": []])
  exit(1)
}

let orderedLines = layoutReadingOrder(captured)
emit([
  "ok": true,
  "text": orderedLines.joined(separator: "\n"),
  "lines": orderedLines,
])
"#;

struct TempFileGuard(Option<PathBuf>);

impl Drop for TempFileGuard {
    fn drop(&mut self) {
        if let Some(path) = self.0.take() {
            let _ = std::fs::remove_file(path);
        }
    }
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

#[cfg(target_os = "macos")]
fn ensure_swift_ocr_files(
    data_dir: &Path,
    swiftc_path: &Path,
) -> Result<(PathBuf, Option<PathBuf>), String> {
    static COMPILE_LOCK: OnceLock<Mutex<()>> = OnceLock::new();
    let _guard = COMPILE_LOCK
        .get_or_init(|| Mutex::new(()))
        .lock()
        .map_err(|e| e.to_string())?;

    let bin_dir = data_dir.join("bin");
    std::fs::create_dir_all(&bin_dir).map_err(|e| format!("创建 OCR 缓存目录失败: {e}"))?;

    let src_hash = short_sha256_prefix(SWIFT_OCR_SOURCE);
    let src_path = bin_dir.join(format!("doraemon-ocr-{src_hash}.swift"));
    let bin_path = bin_dir.join(format!("doraemon-ocr-{src_hash}"));

    if !src_path.exists() {
        std::fs::write(&src_path, SWIFT_OCR_SOURCE)
            .map_err(|e| format!("写入 Swift OCR 脚本失败: {e}"))?;
    }

    if bin_path.is_file() {
        return Ok((src_path, Some(bin_path)));
    }

    // Remove outdated cached helper binaries/sources when SWIFT_OCR_SOURCE changes.
    if let Ok(entries) = std::fs::read_dir(&bin_dir) {
        let keep_src = src_path.file_name();
        let keep_bin = bin_path.file_name();
        for entry in entries.flatten() {
            let name = entry.file_name();
            let text = name.to_string_lossy();
            if text.starts_with("doraemon-ocr")
                && Some(name.as_os_str()) != keep_src
                && Some(name.as_os_str()) != keep_bin
            {
                let _ = std::fs::remove_file(entry.path());
            }
        }
    }

    let tmp_bin = bin_dir.join(format!(
        "doraemon-ocr-{src_hash}.tmp.{}",
        std::process::id()
    ));
    let compile = Command::new(swiftc_path)
        .args([
            "-O",
            "-framework",
            "Foundation",
            "-framework",
            "ImageIO",
            "-framework",
            "Vision",
        ])
        .arg(&src_path)
        .arg("-o")
        .arg(&tmp_bin)
        .output();
    if let Ok(out) = compile {
        if out.status.success() && tmp_bin.is_file() && std::fs::rename(&tmp_bin, &bin_path).is_ok()
        {
            return Ok((src_path, Some(bin_path)));
        }
    }
    let _ = std::fs::remove_file(&tmp_bin);

    Ok((src_path, None))
}

#[cfg(target_os = "macos")]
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
    data_dir: &Path,
    img_path: &Path,
    languages: &[String],
) -> Result<(String, Vec<String>, String), String> {
    let Some(swiftc_path) = resolved_macos_swiftc() else {
        return Err(
            "未检测到 macOS Swift 工具链（请安装 Command Line Tools: xcode-select --install）"
                .to_string(),
        );
    };

    let (src_path, compiled_bin) = ensure_swift_ocr_files(data_dir, swiftc_path)?;
    let lang_csv = languages.join(",");

    if let Some(bin) = compiled_bin {
        let out = Command::new(&bin)
            .arg(img_path)
            .args(["--languages", &lang_csv])
            .output()
            .map_err(|e| format!("执行 Apple Vision helper 失败: {e}"))?;
        if out.status.success() {
            let (text, lines) = parse_vision_json(&out.stdout)?;
            return Ok((text, lines, "Apple Vision".to_string()));
        }
    }

    let swift_bin = swiftc_path
        .parent()
        .map(|d| d.join("swift"))
        .filter(|p| p.is_file());
    if let Some(swift_path) = swift_bin {
        let out = Command::new(&swift_path)
            .arg(&src_path)
            .arg(img_path)
            .args(["--languages", &lang_csv])
            .output()
            .map_err(|e| format!("调用 swift 运行 OCR 失败: {e}"))?;
        if out.status.success() {
            let (text, lines) = parse_vision_json(&out.stdout)?;
            return Ok((text, lines, "Apple Vision (swift)".to_string()));
        }
        let stderr = String::from_utf8_lossy(&out.stderr).trim().to_string();
        return Err(if stderr.is_empty() {
            "Apple Vision OCR 执行失败".to_string()
        } else {
            format!("Apple Vision OCR 执行失败: {stderr}")
        });
    }

    Err("未找到 macOS Swift 工具链（请安装 Command Line Tools: xcode-select --install）".to_string())
}

fn run_tesseract_ocr(
    img_path: &Path,
    languages: &[String],
) -> Result<(String, Vec<String>, String), String> {
    if !command_exists("tesseract") {
        return Err("未安装 tesseract".to_string());
    }
    let tess_langs = map_tesseract_languages(languages);
    let mut out = Command::new("tesseract")
        .arg(img_path)
        .args(["stdout", "-l", &tess_langs])
        .output()
        .map_err(|e| format!("调用 tesseract 失败: {e}"))?;

    // Retry with English-only pack if requested language data (e.g. chi_sim) is missing.
    if !out.status.success() && tess_langs != "eng" {
        out = Command::new("tesseract")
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
fn run_windows_media_ocr(img_path: &Path) -> Result<(String, Vec<String>, String), String> {
    // shortcut: uses PowerShell WinRT Windows.Media.Ocr with system user profile languages when tesseract is absent
    let script = r#"
Add-Type -AssemblyName System.Runtime.WindowsRuntime
$null = [Windows.Storage.StorageFile, Windows.Storage, ContentType = WindowsRuntime]
$null = [Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
$null = [Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object { $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation`1' })[0]
function Await($WinRtTask, $ResultType) {
  $asTask = $asTaskGeneric.MakeGenericMethod($ResultType)
  $netTask = $asTask.Invoke($null, @($WinRtTask))
  $netTask.Wait(-1) | Out-Null
  $netTask.Result
}
$file = Await ([Windows.Storage.StorageFile]::GetFileFromPathAsync($env:DORAEMON_OCR_IMG)) ([Windows.Storage.StorageFile])
$stream = Await ($file.OpenAsync([Windows.Storage.FileAccessMode]::Read)) ([Windows.Storage.Streams.IRandomAccessStream])
$decoder = Await ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($stream)) ([Windows.Graphics.Imaging.BitmapDecoder])
$bitmap = Await ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
$engine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
if (-not $engine) { throw 'Windows.Media.Ocr engine unavailable' }
$res = Await ($engine.RecognizeAsync($bitmap)) ([Windows.Media.Ocr.OcrResult])
$res.Lines | ForEach-Object { $_.Text }
"#;
    let out = Command::new("powershell")
        .args(["-NoProfile", "-NonInteractive", "-Command", script])
        .env("DORAEMON_OCR_IMG", img_path)
        .output()
        .map_err(|e| format!("调用 Windows.Media.Ocr 失败: {e}"))?;
    if !out.status.success() {
        return Err(String::from_utf8_lossy(&out.stderr).trim().to_string());
    }
    let lines: Vec<String> = String::from_utf8_lossy(&out.stdout)
        .replace("\r\n", "\n")
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty())
        .map(ToString::to_string)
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
        let tmp_dir = data_dir.join("tmp");
        std::fs::create_dir_all(&tmp_dir).map_err(|e| format!("创建临时 OCR 目录失败: {e}"))?;
        let tmp_path = tmp_dir.join(format!("ocr-{}.png", Uuid::new_v4()));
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
    let outcome = match run_macos_vision_ocr(data_dir, &resolved_path, &languages) {
        Ok(res) => Ok(res),
        Err(vision_err) => {
            if command_exists("tesseract") {
                run_tesseract_ocr(&resolved_path, &languages)
            } else {
                Err(format!(
                    "{vision_err}；也可通过 `brew install tesseract tesseract-lang` 安装 Tesseract 作为备用引擎"
                ))
            }
        }
    };

    #[cfg(target_os = "windows")]
    let outcome = if command_exists("tesseract") {
        run_tesseract_ocr(&resolved_path, &languages)
    } else {
        run_windows_media_ocr(&resolved_path).map_err(|e| {
            format!("OCR 不可用（{e}），请安装 Tesseract: winget install UB-Mannheim.TesseractOCR")
        })
    };

    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    let outcome = run_tesseract_ocr(&resolved_path, &languages).map_err(|e| {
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
    fn short_sha256_prefix_is_stable_and_12_hex_chars() {
        let h1 = short_sha256_prefix("swift-source-a");
        let h2 = short_sha256_prefix("swift-source-a");
        let h3 = short_sha256_prefix("swift-source-b");
        assert_eq!(h1.len(), 12);
        assert!(h1.bytes().all(|b| b.is_ascii_hexdigit()));
        assert_eq!(h1, h2);
        assert_ne!(h1, h3);
    }
}
