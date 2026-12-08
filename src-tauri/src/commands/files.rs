use crate::db::AppState;
use crate::models::{BatchRenameResult, FileEntryInfo, FileHashResult, RenamePair};
use md5::Digest as _;
use std::collections::HashSet;
use std::fs::{self, File};
use std::io::Read;
use std::path::{Component, Path, PathBuf};
use std::time::Instant;
use tauri::State;

const MAX_LIST_FILES: usize = 5000;
const MAX_LIST_DEPTH: usize = 32;
const MAX_FILENAME_BYTES: usize = 255;
const HASH_BUFFER_SIZE: usize = 256 * 1024;

// ── Folder Listing (#11) ────────────────────────────────────────────────────

#[tauri::command]
pub async fn list_folder_files(
    folder: String,
    recursive: bool,
) -> Result<Vec<FileEntryInfo>, String> {
    tokio::task::spawn_blocking(move || list_folder_files_blocking(&folder, recursive))
        .await
        .map_err(|e| format!("目录扫描任务异常: {e}"))?
}

fn list_folder_files_blocking(folder: &str, recursive: bool) -> Result<Vec<FileEntryInfo>, String> {
    let root = Path::new(folder.trim());
    if folder.trim().is_empty() || !root.exists() {
        return Err(format!("目录不存在: {folder}"));
    }
    if !root.is_dir() {
        return Err(format!("路径不是目录: {folder}"));
    }

    // shortcut: caps traversal at 5000 regular files (depth 32) and skips hidden dotfiles/directories to avoid runaway scans; add pagination/include_hidden if needed
    let mut entries = Vec::new();
    let mut stack: Vec<(PathBuf, usize)> = vec![(root.to_path_buf(), 0)];

    while let Some((dir, depth)) = stack.pop() {
        if entries.len() >= MAX_LIST_FILES {
            break;
        }
        let Ok(read_dir) = fs::read_dir(&dir) else {
            continue;
        };
        for item in read_dir.flatten() {
            if entries.len() >= MAX_LIST_FILES {
                break;
            }
            let name = item.file_name().to_string_lossy().to_string();
            if should_skip_entry(&name) {
                continue;
            }
            let Ok(ft) = item.file_type() else {
                continue;
            };
            let path = item.path();
            if ft.is_dir() {
                if recursive && depth < MAX_LIST_DEPTH {
                    stack.push((path, depth + 1));
                }
                continue;
            }
            if !ft.is_file() {
                continue;
            }

            let size = item.metadata().map(|m| m.len()).unwrap_or(0);
            let dir_str = path
                .parent()
                .map(|p| p.to_string_lossy().to_string())
                .unwrap_or_default();
            let stem = path
                .file_stem()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();
            let ext = path
                .extension()
                .map(|s| s.to_string_lossy().to_string())
                .unwrap_or_default();

            entries.push(FileEntryInfo {
                path: path.to_string_lossy().to_string(),
                dir: dir_str,
                name,
                stem,
                ext,
                size,
            });
        }
    }

    entries.sort_by_cached_key(|e| (e.path.to_lowercase(), e.path.clone()));

    Ok(entries)
}

fn should_skip_entry(name: &str) -> bool {
    name.starts_with('.') || name == "Thumbs.db" || name == "desktop.ini"
}

// ── Safe Two-Phase Batch Rename (#11) ───────────────────────────────────────

#[tauri::command]
pub async fn execute_batch_rename(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
    items: Vec<RenamePair>,
) -> Result<BatchRenameResult, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let mut outcome = tokio::task::spawn_blocking(move || perform_two_phase_rename(&items))
        .await
        .map_err(|e| format!("批量重命名任务异常: {e}"))?;

    let mut undo_guard = state
        .last_rename_undo
        .lock()
        .map_err(|e| format!("撤销记录锁异常: {e}"))?;
    if !outcome.undo_pairs.is_empty() {
        *undo_guard = outcome.undo_pairs;
    }
    outcome.result.can_undo = !undo_guard.is_empty();
    Ok(outcome.result)
}

#[tauri::command]
pub async fn undo_last_batch_rename(
    window: tauri::WebviewWindow,
    state: State<'_, AppState>,
) -> Result<BatchRenameResult, String> {
    crate::commands::system::ensure_main_window(&window)?;
    let undo_items = {
        let mut undo_guard = state
            .last_rename_undo
            .lock()
            .map_err(|e| format!("撤销记录锁异常: {e}"))?;
        if undo_guard.is_empty() {
            return Err("没有可撤销的批量重命名记录".into());
        }
        std::mem::take(&mut *undo_guard)
    };

    let mut outcome = tokio::task::spawn_blocking(move || perform_two_phase_rename(&undo_items))
        .await
        .map_err(|e| format!("撤销重命名任务异常: {e}"))?;

    let mut undo_guard = state
        .last_rename_undo
        .lock()
        .map_err(|e| format!("撤销记录锁异常: {e}"))?;
    if !outcome.failed_pairs.is_empty() {
        *undo_guard = outcome.failed_pairs;
    }
    outcome.result.can_undo = !undo_guard.is_empty();
    Ok(outcome.result)
}

#[tauri::command]
pub fn has_undo_batch_rename(state: State<'_, AppState>) -> bool {
    state
        .last_rename_undo
        .lock()
        .map(|g| !g.is_empty())
        .unwrap_or(false)
}

fn has_unsafe_path_components(path_str: &str) -> bool {
    if path_str.trim().is_empty() || path_str.contains('\0') {
        return true;
    }
    let path = Path::new(path_str);
    if path.components().any(|c| matches!(c, Component::ParentDir)) {
        return true;
    }
    match path.file_name().and_then(|n| n.to_str()) {
        None | Some("") | Some(".") | Some("..") => true,
        Some(name) => name.trim().is_empty(),
    }
}

fn normalized_fs_key(path: &Path) -> String {
    let s = path.to_string_lossy().to_string();
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        s.to_lowercase()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        s
    }
}

struct RenameOutcome {
    result: BatchRenameResult,
    undo_pairs: Vec<RenamePair>,
    failed_pairs: Vec<RenamePair>,
}

fn target_filename_too_long(path: &Path) -> Option<usize> {
    let len = path.file_name()?.as_encoded_bytes().len();
    if len > MAX_FILENAME_BYTES {
        Some(len)
    } else {
        None
    }
}

fn execute_phase2_staged(
    staged: Vec<(PathBuf, PathBuf, PathBuf)>,
    errors: &mut Vec<String>,
) -> (u32, Vec<RenamePair>, Vec<RenamePair>) {
    let mut renamed = 0u32;
    let mut undo_pairs = Vec::with_capacity(staged.len());
    let mut failed_pairs = Vec::new();

    for (from_path, tmp_path, to_path) in staged {
        match fs::rename(&tmp_path, &to_path) {
            Ok(()) => {
                renamed += 1;
                undo_pairs.push(RenamePair {
                    from: to_path.to_string_lossy().to_string(),
                    to: from_path.to_string_lossy().to_string(),
                });
            }
            Err(e) => {
                errors.push(format!(
                    "重命名失败 ({} -> {}): {e}",
                    from_path.display(),
                    to_path.display()
                ));
                if fs::symlink_metadata(&from_path).is_err() {
                    if let Err(rb_err) = fs::rename(&tmp_path, &from_path) {
                        errors.push(format!(
                            "回滚临时文件失败，文件保留于 {}: {rb_err}",
                            tmp_path.display()
                        ));
                        failed_pairs.push(RenamePair {
                            from: tmp_path.to_string_lossy().to_string(),
                            to: to_path.to_string_lossy().to_string(),
                        });
                    } else {
                        failed_pairs.push(RenamePair {
                            from: from_path.to_string_lossy().to_string(),
                            to: to_path.to_string_lossy().to_string(),
                        });
                    }
                } else {
                    errors.push(format!(
                        "原路径 {} 已被占用，跳过回滚以避免覆盖；暂存文件保留于 {}",
                        from_path.display(),
                        tmp_path.display()
                    ));
                    failed_pairs.push(RenamePair {
                        from: tmp_path.to_string_lossy().to_string(),
                        to: to_path.to_string_lossy().to_string(),
                    });
                }
            }
        }
    }

    (renamed, undo_pairs, failed_pairs)
}

fn perform_two_phase_rename(items: &[RenamePair]) -> RenameOutcome {
    let mut errors = Vec::new();
    let mut skipped = 0u32;
    let mut failed_pairs: Vec<RenamePair> = Vec::new();

    let mut seen_from: HashSet<String> = HashSet::new();
    let mut seen_to: HashSet<String> = HashSet::new();
    let mut candidates: Vec<(PathBuf, PathBuf, String, String)> = Vec::new();

    for pair in items {
        if has_unsafe_path_components(&pair.from) {
            errors.push(format!("非法源路径: {}", pair.from));
            failed_pairs.push(pair.clone());
            continue;
        }
        if has_unsafe_path_components(&pair.to) {
            errors.push(format!("非法目标文件名或路径: {}", pair.to));
            failed_pairs.push(pair.clone());
            continue;
        }
        if pair.from == pair.to {
            skipped += 1;
            continue;
        }

        let from_path = PathBuf::from(&pair.from);
        let to_path = PathBuf::from(&pair.to);

        if let Some(byte_len) = target_filename_too_long(&to_path) {
            errors.push(format!(
                "目标文件名超过 {MAX_FILENAME_BYTES} 字节限制（当前 {byte_len} 字节）: {}",
                to_path.display()
            ));
            failed_pairs.push(pair.clone());
            continue;
        }

        if fs::symlink_metadata(&from_path).is_err() {
            errors.push(format!("源文件不存在: {}", pair.from));
            failed_pairs.push(pair.clone());
            continue;
        }
        let Some(from_parent) = from_path.parent() else {
            errors.push(format!("源路径缺少父目录: {}", pair.from));
            failed_pairs.push(pair.clone());
            continue;
        };
        let Some(to_parent) = to_path.parent() else {
            errors.push(format!("目标路径缺少父目录: {}", pair.to));
            failed_pairs.push(pair.clone());
            continue;
        };
        if from_parent != to_parent {
            errors.push(format!(
                "批量重命名不允许跨目录移动文件: {} -> {}",
                pair.from, pair.to
            ));
            failed_pairs.push(pair.clone());
            continue;
        }
        if !to_parent.is_dir() {
            errors.push(format!("目标目录不存在: {}", to_parent.display()));
            failed_pairs.push(pair.clone());
            continue;
        }

        let from_key = normalized_fs_key(&from_path);
        let to_key = normalized_fs_key(&to_path);

        if !seen_from.insert(from_key.clone()) {
            errors.push(format!("重复的源文件: {}", pair.from));
            failed_pairs.push(pair.clone());
            continue;
        }
        if !seen_to.insert(to_key.clone()) {
            errors.push(format!("目标文件名冲突: {}", pair.to));
            failed_pairs.push(pair.clone());
            continue;
        }

        candidates.push((from_path, to_path, from_key, to_key));
    }

    // Pre-compute disk existence for each target once and prune colliding entries with O(N) retain
    // instead of repeating stat() syscalls and O(N^2) Vec::remove.
    let mut candidates: Vec<(PathBuf, PathBuf, String, String, bool)> = candidates
        .into_iter()
        .map(|(from_path, to_path, from_key, to_key)| {
            let exists_on_disk = fs::symlink_metadata(&to_path).is_ok();
            (from_path, to_path, from_key, to_key, exists_on_disk)
        })
        .collect();
    let mut active_sources: HashSet<String> = candidates
        .iter()
        .map(|(_, _, fk, _, _)| fk.clone())
        .collect();

    loop {
        let mut removed_keys: Vec<String> = Vec::new();
        candidates.retain(|(from_path, to_path, from_key, to_key, exists_on_disk)| {
            if *exists_on_disk && !active_sources.contains(to_key) {
                removed_keys.push(from_key.clone());
                errors.push(format!("目标文件已存在: {}", to_path.display()));
                failed_pairs.push(RenamePair {
                    from: from_path.to_string_lossy().to_string(),
                    to: to_path.to_string_lossy().to_string(),
                });
                false
            } else {
                true
            }
        });
        if removed_keys.is_empty() {
            break;
        }
        for key in removed_keys {
            active_sources.remove(&key);
        }
    }

    if candidates.is_empty() {
        return RenameOutcome {
            result: BatchRenameResult {
                renamed: 0,
                skipped,
                errors,
                can_undo: false,
            },
            undo_pairs: Vec::new(),
            failed_pairs,
        };
    }

    // Phase 1: move each source file to a unique temporary file in its own parent dir.
    let batch_token = uuid::Uuid::new_v4().simple().to_string();
    let mut staged: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::with_capacity(candidates.len());
    let mut remaining_after_fail: Vec<(PathBuf, PathBuf)> = Vec::new();
    let mut phase1_failed = false;

    for (idx, (from_path, to_path, _, _, _)) in candidates.into_iter().enumerate() {
        if phase1_failed {
            remaining_after_fail.push((from_path, to_path));
            continue;
        }
        let parent = from_path.parent().unwrap_or_else(|| Path::new("."));
        let mut attempt = 0u32;
        let tmp_path = loop {
            let name = format!(".doraemon_rename_tmp_{batch_token}_{idx}_{attempt}");
            let candidate = parent.join(name);
            if fs::symlink_metadata(&candidate).is_err() {
                break candidate;
            }
            attempt += 1;
        };

        if let Err(e) = fs::rename(&from_path, &tmp_path) {
            errors.push(format!(
                "暂存重命名失败 ({} -> 临时文件): {e}",
                from_path.display()
            ));
            remaining_after_fail.push((from_path, to_path));
            phase1_failed = true;
            continue;
        }
        staged.push((from_path, tmp_path, to_path));
    }

    if phase1_failed {
        // Roll back Phase 1 cleanly so no temporary files are left behind.
        for (from_path, tmp_path, to_path) in staged.into_iter().rev() {
            if let Err(e) = fs::rename(&tmp_path, &from_path) {
                errors.push(format!(
                    "回滚临时文件失败 ({} -> {}): {e}",
                    tmp_path.display(),
                    from_path.display()
                ));
                failed_pairs.push(RenamePair {
                    from: tmp_path.to_string_lossy().to_string(),
                    to: to_path.to_string_lossy().to_string(),
                });
            } else {
                failed_pairs.push(RenamePair {
                    from: from_path.to_string_lossy().to_string(),
                    to: to_path.to_string_lossy().to_string(),
                });
            }
        }
        for (from_path, to_path) in remaining_after_fail {
            failed_pairs.push(RenamePair {
                from: from_path.to_string_lossy().to_string(),
                to: to_path.to_string_lossy().to_string(),
            });
        }
        return RenameOutcome {
            result: BatchRenameResult {
                renamed: 0,
                skipped,
                errors,
                can_undo: false,
            },
            undo_pairs: Vec::new(),
            failed_pairs,
        };
    }

    // Phase 2: move each staged temp file to its final destination without clobbering occupied origins.
    let (renamed, undo_pairs, phase2_failed) = execute_phase2_staged(staged, &mut errors);
    failed_pairs.extend(phase2_failed);

    let can_undo = !undo_pairs.is_empty();
    RenameOutcome {
        result: BatchRenameResult {
            renamed,
            skipped,
            errors,
            can_undo,
        },
        undo_pairs,
        failed_pairs,
    }
}

// ── Single-Pass Hashing (#12) ───────────────────────────────────────────────

struct MultiHasher {
    md5: md5::Md5,
    sha1: sha1::Sha1,
    sha256: sha2::Sha256,
    sha512: sha2::Sha512,
    crc32: crc32fast::Hasher,
}

impl MultiHasher {
    fn new() -> Self {
        Self {
            md5: md5::Md5::new(),
            sha1: sha1::Sha1::new(),
            sha256: sha2::Sha256::new(),
            sha512: sha2::Sha512::new(),
            crc32: crc32fast::Hasher::new(),
        }
    }

    fn update(&mut self, chunk: &[u8]) {
        self.md5.update(chunk);
        self.sha1.update(chunk);
        self.sha256.update(chunk);
        self.sha512.update(chunk);
        self.crc32.update(chunk);
    }

    fn finalize(self, label: String, size: u64, duration_ms: u64) -> FileHashResult {
        FileHashResult {
            label,
            size,
            md5: hex::encode(self.md5.finalize()),
            sha1: hex::encode(self.sha1.finalize()),
            sha256: hex::encode(self.sha256.finalize()),
            sha512: hex::encode(self.sha512.finalize()),
            crc32: format!("{:08x}", self.crc32.finalize()),
            duration_ms,
            error: None,
        }
    }
}

fn hash_single_file(path: &str, buf: &mut [u8]) -> FileHashResult {
    let start = Instant::now();
    let fail = |msg: String| FileHashResult {
        label: path.to_string(),
        size: 0,
        md5: String::new(),
        sha1: String::new(),
        sha256: String::new(),
        sha512: String::new(),
        crc32: String::new(),
        duration_ms: start.elapsed().as_millis() as u64,
        error: Some(msg),
    };

    // Check before opening so FIFOs/devices don't block on open, and re-check the open fd to close TOCTOU.
    match fs::metadata(path) {
        Ok(m) if m.is_file() => {}
        Ok(_) => return fail("仅支持对普通文件计算哈希".to_string()),
        Err(e) => return fail(format!("无法读取文件信息: {e}")),
    }
    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) => return fail(format!("无法打开文件: {e}")),
    };
    match file.metadata() {
        Ok(m) if m.is_file() => {}
        Ok(_) => return fail("仅支持对普通文件计算哈希".to_string()),
        Err(e) => return fail(format!("无法读取文件信息: {e}")),
    }

    let mut hasher = MultiHasher::new();
    let mut total = 0u64;
    loop {
        match file.read(buf) {
            Ok(0) => break,
            Ok(n) => {
                hasher.update(&buf[..n]);
                total += n as u64;
            }
            Err(e) => return fail(format!("读取文件失败: {e}")),
        }
    }

    hasher.finalize(path.to_string(), total, start.elapsed().as_millis() as u64)
}

#[tauri::command]
pub async fn compute_file_hashes(paths: Vec<String>) -> Result<Vec<FileHashResult>, String> {
    tokio::task::spawn_blocking(move || {
        let mut buf = vec![0u8; HASH_BUFFER_SIZE];
        paths
            .iter()
            .map(|p| hash_single_file(p, &mut buf))
            .collect::<Vec<_>>()
    })
    .await
    .map_err(|e| format!("哈希计算任务异常: {e}"))
}

fn compute_text_hashes_blocking(text: String) -> FileHashResult {
    let start = Instant::now();
    let bytes = text.as_bytes();
    let mut hasher = MultiHasher::new();
    hasher.update(bytes);
    hasher.finalize(
        "Text".to_string(),
        bytes.len() as u64,
        start.elapsed().as_millis() as u64,
    )
}

#[tauri::command]
pub async fn compute_text_hashes(text: String) -> Result<FileHashResult, String> {
    tokio::task::spawn_blocking(move || compute_text_hashes_blocking(text))
        .await
        .map_err(|e| format!("文本哈希计算任务异常: {e}"))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_text_hashes_hello() {
        let res = compute_text_hashes_blocking("hello".to_string());
        assert_eq!(res.size, 5);
        assert_eq!(res.md5, "5d41402abc4b2a76b9719d911017c592");
        assert_eq!(res.sha1, "aaf4c61ddcc5e8a2dabede0f3b482cd9aea9434d");
        assert_eq!(
            res.sha256,
            "2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"
        );
        assert_eq!(
            res.sha512,
            "9b71d224bd62f3785d96d46ad3ea3d73319bfbc2890caadae2dff72519673ca72323c3d99ba5c11d7c7acc6e14b8c5da0c4663475c2e5c3adef46f73bcdec043"
        );
        assert_eq!(res.crc32, "3610a686");
        assert!(res.error.is_none());
    }

    #[test]
    fn test_two_phase_rename_swap_and_undo() {
        let dir = std::env::temp_dir().join(format!("doraemon-rename-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let a = dir.join("a.txt");
        let b = dir.join("b.txt");
        let existing = dir.join("existing.txt");
        fs::write(&a, "content-A").unwrap();
        fs::write(&b, "content-B").unwrap();
        fs::write(&existing, "keep-me").unwrap();

        // Swap a.txt <-> b.txt cleanly
        let pairs = vec![
            RenamePair {
                from: a.to_string_lossy().to_string(),
                to: b.to_string_lossy().to_string(),
            },
            RenamePair {
                from: b.to_string_lossy().to_string(),
                to: a.to_string_lossy().to_string(),
            },
        ];
        let out = perform_two_phase_rename(&pairs);
        assert_eq!(out.result.renamed, 2);
        assert!(out.result.errors.is_empty());
        assert!(out.result.can_undo);
        assert!(out.failed_pairs.is_empty());
        assert_eq!(fs::read_to_string(&a).unwrap(), "content-B");
        assert_eq!(fs::read_to_string(&b).unwrap(), "content-A");

        // Undo restores original contents
        let undo_out = perform_two_phase_rename(&out.undo_pairs);
        assert_eq!(undo_out.result.renamed, 2);
        assert!(undo_out.result.errors.is_empty());
        assert_eq!(fs::read_to_string(&a).unwrap(), "content-A");
        assert_eq!(fs::read_to_string(&b).unwrap(), "content-B");

        // Reject collision against non-participating file and path traversal
        let bad = vec![
            RenamePair {
                from: a.to_string_lossy().to_string(),
                to: existing.to_string_lossy().to_string(),
            },
            RenamePair {
                from: b.to_string_lossy().to_string(),
                to: format!("{}/../escape.txt", dir.display()),
            },
        ];
        let bad_out = perform_two_phase_rename(&bad);
        assert_eq!(bad_out.result.renamed, 0);
        assert_eq!(bad_out.result.errors.len(), 2);
        assert!(bad_out.undo_pairs.is_empty());
        assert_eq!(bad_out.failed_pairs.len(), 2);
        assert_eq!(fs::read_to_string(&existing).unwrap(), "keep-me");

        // Case-only rename works on both case-insensitive (APFS) and case-sensitive FS
        let upper_a = dir.join("A.txt");
        let case_out = perform_two_phase_rename(&[RenamePair {
            from: a.to_string_lossy().to_string(),
            to: upper_a.to_string_lossy().to_string(),
        }]);
        assert_eq!(case_out.result.renamed, 1);
        assert!(case_out.result.errors.is_empty());
        let case_undo_out = perform_two_phase_rename(&case_out.undo_pairs);
        assert_eq!(case_undo_out.result.renamed, 1);
        assert_eq!(fs::read_to_string(&a).unwrap(), "content-A");

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_chain_rename_overlong_filename_rejected_and_phase2_preserves_occupied_origin() {
        let dir = std::env::temp_dir().join(format!("doraemon-rename-safe-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // 1) Chain rename where 2nd target exceeds 255 bytes must be rejected upfront cleanly.
        let f1 = dir.join("1.jpg");
        let f2 = dir.join("2.jpg");
        let too_long_name = format!("{}.jpg", "x".repeat(256));
        let f_long = dir.join(&too_long_name);
        fs::write(&f1, "one").unwrap();
        fs::write(&f2, "two").unwrap();

        let chain_out = perform_two_phase_rename(&[
            RenamePair {
                from: f1.to_string_lossy().to_string(),
                to: f2.to_string_lossy().to_string(),
            },
            RenamePair {
                from: f2.to_string_lossy().to_string(),
                to: f_long.to_string_lossy().to_string(),
            },
        ]);
        assert_eq!(chain_out.result.renamed, 0);
        assert_eq!(chain_out.result.errors.len(), 2);
        assert!(chain_out.result.errors.iter().any(|e| e.contains("255")));
        assert_eq!(chain_out.failed_pairs.len(), 2);
        assert_eq!(fs::read_to_string(&f1).unwrap(), "one");
        assert_eq!(fs::read_to_string(&f2).unwrap(), "two");

        // 2) Phase-2 rollback when from_path is already occupied by an earlier rename in the chain:
        //    must NOT overwrite occupied origin and must preserve temp file + record its path.
        let tmp1 = dir.join(".tmp_one");
        let tmp2 = dir.join(".tmp_two");
        fs::rename(&f1, &tmp1).unwrap();
        fs::rename(&f2, &tmp2).unwrap();
        let bad_dest = dir.join("nonexistent_subdir").join("final.jpg");

        let mut errors = Vec::new();
        let (renamed, undo_pairs, failed_pairs) = execute_phase2_staged(
            vec![
                (f1.clone(), tmp1.clone(), f2.clone()),
                (f2.clone(), tmp2.clone(), bad_dest.clone()),
            ],
            &mut errors,
        );
        assert_eq!(renamed, 1);
        assert_eq!(undo_pairs.len(), 1);
        assert_eq!(failed_pairs.len(), 1);
        assert_eq!(failed_pairs[0].from, tmp2.to_string_lossy());
        assert_eq!(fs::read_to_string(&f2).unwrap(), "one");
        assert_eq!(fs::read_to_string(&tmp2).unwrap(), "two");
        assert!(errors
            .iter()
            .any(|e| e.contains(&tmp2.display().to_string())));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn test_compute_file_hashes_single_pass() {
        let path = std::env::temp_dir().join(format!("doraemon-hash-test-{}.txt", uuid::Uuid::new_v4()));
        fs::write(&path, b"hello").unwrap();
        let mut buf = vec![0u8; 4096];
        let res = hash_single_file(&path.to_string_lossy(), &mut buf);
        assert_eq!(res.md5, "5d41402abc4b2a76b9719d911017c592");
        assert_eq!(res.crc32, "3610a686");
        assert!(res.error.is_none());
        let _ = fs::remove_file(&path);
    }

    #[test]
    fn test_batch_rename_rejects_cross_directory_move_and_hash_rejects_dir() {
        let base = std::env::temp_dir().join(format!("doraemon-xdir-test-{}", uuid::Uuid::new_v4()));
        let dir_a = base.join("a");
        let dir_b = base.join("b");
        fs::create_dir_all(&dir_a).unwrap();
        fs::create_dir_all(&dir_b).unwrap();

        let src = dir_a.join("file.txt");
        let dst = dir_b.join("file.txt");
        fs::write(&src, "stay").unwrap();

        let out = perform_two_phase_rename(&[RenamePair {
            from: src.to_string_lossy().to_string(),
            to: dst.to_string_lossy().to_string(),
        }]);
        assert_eq!(out.result.renamed, 0);
        assert_eq!(out.result.errors.len(), 1);
        assert!(src.exists());
        assert!(!dst.exists());

        let mut buf = vec![0u8; 64];
        let dir_hash = hash_single_file(&dir_a.to_string_lossy(), &mut buf);
        assert!(dir_hash.error.is_some());

        let _ = fs::remove_dir_all(&base);
    }
}
