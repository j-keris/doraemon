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
const HASH_BUFFER_SIZE: usize = 256 * 1024;

// ── Folder Listing (#11) ────────────────────────────────────────────────────

#[tauri::command]
pub fn list_folder_files(folder: String, recursive: bool) -> Result<Vec<FileEntryInfo>, String> {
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

    entries.sort_by(|a, b| {
        a.path
            .to_lowercase()
            .cmp(&b.path.to_lowercase())
            .then_with(|| a.path.cmp(&b.path))
    });

    Ok(entries)
}

fn should_skip_entry(name: &str) -> bool {
    name.starts_with('.') || name == "Thumbs.db" || name == "desktop.ini"
}

// ── Safe Two-Phase Batch Rename (#11) ───────────────────────────────────────

#[tauri::command]
pub fn execute_batch_rename(
    state: State<'_, AppState>,
    items: Vec<RenamePair>,
) -> Result<BatchRenameResult, String> {
    let (mut result, undo_pairs) = perform_two_phase_rename(&items);
    let mut undo_guard = state
        .last_rename_undo
        .lock()
        .map_err(|e| format!("撤销记录锁异常: {e}"))?;
    if !undo_pairs.is_empty() {
        *undo_guard = undo_pairs;
    }
    result.can_undo = !undo_guard.is_empty();
    Ok(result)
}

#[tauri::command]
pub fn undo_last_batch_rename(state: State<'_, AppState>) -> Result<BatchRenameResult, String> {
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

    let (mut result, _inverse) = perform_two_phase_rename(&undo_items);
    result.can_undo = false;
    Ok(result)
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

fn perform_two_phase_rename(items: &[RenamePair]) -> (BatchRenameResult, Vec<RenamePair>) {
    let mut errors = Vec::new();
    let mut skipped = 0u32;

    let mut seen_from: HashSet<String> = HashSet::new();
    let mut seen_to: HashSet<String> = HashSet::new();
    let mut candidates: Vec<(PathBuf, PathBuf, String, String)> = Vec::new();

    for pair in items {
        if has_unsafe_path_components(&pair.from) {
            errors.push(format!("非法源路径: {}", pair.from));
            continue;
        }
        if has_unsafe_path_components(&pair.to) {
            errors.push(format!("非法目标文件名或路径: {}", pair.to));
            continue;
        }
        if pair.from == pair.to {
            skipped += 1;
            continue;
        }

        let from_path = PathBuf::from(&pair.from);
        let to_path = PathBuf::from(&pair.to);

        if fs::symlink_metadata(&from_path).is_err() {
            errors.push(format!("源文件不存在: {}", pair.from));
            continue;
        }
        let Some(to_parent) = to_path.parent() else {
            errors.push(format!("目标路径缺少父目录: {}", pair.to));
            continue;
        };
        if !to_parent.is_dir() {
            errors.push(format!("目标目录不存在: {}", to_parent.display()));
            continue;
        }

        let from_key = normalized_fs_key(&from_path);
        let to_key = normalized_fs_key(&to_path);

        if !seen_from.insert(from_key.clone()) {
            errors.push(format!("重复的源文件: {}", pair.from));
            continue;
        }
        if !seen_to.insert(to_key.clone()) {
            errors.push(format!("目标文件名冲突: {}", pair.to));
            continue;
        }

        candidates.push((from_path, to_path, from_key, to_key));
    }

    // Iteratively drop any entry whose target already exists on disk and is NOT
    // an active source in the remaining set (protects chains/swaps cleanly).
    loop {
        let active_sources: HashSet<&str> =
            candidates.iter().map(|(_, _, fk, _)| fk.as_str()).collect();
        let mut collided = Vec::new();
        for (idx, (_, to_path, _, to_key)) in candidates.iter().enumerate() {
            let exists_on_disk = fs::symlink_metadata(to_path).is_ok();
            if exists_on_disk && !active_sources.contains(to_key.as_str()) {
                collided.push(idx);
            }
        }
        if collided.is_empty() {
            break;
        }
        for idx in collided.into_iter().rev() {
            let (_, to_path, _, _) = candidates.remove(idx);
            errors.push(format!("目标文件已存在: {}", to_path.display()));
        }
    }

    if candidates.is_empty() {
        return (
            BatchRenameResult {
                renamed: 0,
                skipped,
                errors,
                can_undo: false,
            },
            Vec::new(),
        );
    }

    // Phase 1: move each source file to a unique temporary file in its own parent dir.
    let batch_token = uuid::Uuid::new_v4().simple().to_string();
    let mut staged: Vec<(PathBuf, PathBuf, PathBuf)> = Vec::with_capacity(candidates.len());
    let mut phase1_failed = false;

    for (idx, (from_path, to_path, _, _)) in candidates.into_iter().enumerate() {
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
            phase1_failed = true;
            break;
        }
        staged.push((from_path, tmp_path, to_path));
    }

    if phase1_failed {
        // Roll back Phase 1 cleanly so no temporary files are left behind.
        for (from_path, tmp_path, _) in staged.into_iter().rev() {
            if let Err(e) = fs::rename(&tmp_path, &from_path) {
                errors.push(format!(
                    "回滚临时文件失败 ({} -> {}): {e}",
                    tmp_path.display(),
                    from_path.display()
                ));
            }
        }
        return (
            BatchRenameResult {
                renamed: 0,
                skipped,
                errors,
                can_undo: false,
            },
            Vec::new(),
        );
    }

    // Phase 2: move each staged temp file to its final destination.
    let mut renamed = 0u32;
    let mut undo_pairs = Vec::with_capacity(staged.len());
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
                let _ = fs::rename(&tmp_path, &from_path);
            }
        }
    }

    let can_undo = !undo_pairs.is_empty();
    (
        BatchRenameResult {
            renamed,
            skipped,
            errors,
            can_undo,
        },
        undo_pairs,
    )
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

    let mut file = match File::open(path) {
        Ok(f) => f,
        Err(e) => return fail(format!("无法打开文件: {e}")),
    };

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

#[tauri::command]
pub fn compute_text_hashes(text: String) -> Result<FileHashResult, String> {
    let start = Instant::now();
    let bytes = text.as_bytes();
    let mut hasher = MultiHasher::new();
    hasher.update(bytes);
    Ok(hasher.finalize(
        "Text".to_string(),
        bytes.len() as u64,
        start.elapsed().as_millis() as u64,
    ))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn test_compute_text_hashes_hello() {
        let res = compute_text_hashes("hello".to_string()).unwrap();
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
        let (res, undo) = perform_two_phase_rename(&pairs);
        assert_eq!(res.renamed, 2);
        assert!(res.errors.is_empty());
        assert!(res.can_undo);
        assert_eq!(fs::read_to_string(&a).unwrap(), "content-B");
        assert_eq!(fs::read_to_string(&b).unwrap(), "content-A");

        // Undo restores original contents
        let (undo_res, _) = perform_two_phase_rename(&undo);
        assert_eq!(undo_res.renamed, 2);
        assert!(undo_res.errors.is_empty());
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
        let (bad_res, bad_undo) = perform_two_phase_rename(&bad);
        assert_eq!(bad_res.renamed, 0);
        assert_eq!(bad_res.errors.len(), 2);
        assert!(bad_undo.is_empty());
        assert_eq!(fs::read_to_string(&existing).unwrap(), "keep-me");

        // Case-only rename works on both case-insensitive (APFS) and case-sensitive FS
        let upper_a = dir.join("A.txt");
        let (case_res, case_undo) = perform_two_phase_rename(&[RenamePair {
            from: a.to_string_lossy().to_string(),
            to: upper_a.to_string_lossy().to_string(),
        }]);
        assert_eq!(case_res.renamed, 1);
        assert!(case_res.errors.is_empty());
        let (case_undo_res, _) = perform_two_phase_rename(&case_undo);
        assert_eq!(case_undo_res.renamed, 1);
        assert_eq!(fs::read_to_string(&a).unwrap(), "content-A");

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
}
