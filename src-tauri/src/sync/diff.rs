use crate::models::{SyncActionItem, SyncPlanPreview};
use globset::{Glob, GlobSet, GlobSetBuilder};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::{BTreeSet, HashMap, HashSet};
use std::fs::{self, File};
use std::io::Read;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::UNIX_EPOCH;
use unicode_normalization::UnicodeNormalization;
use walkdir::WalkDir;

pub const MAX_PREVIEW_ACTIONS: usize = 1_000;

pub const DEFAULT_IGNORE_PATTERNS: &[&str] = &[
    ".DS_Store",
    "._*",
    ".Spotlight-V100",
    ".Trashes",
    ".fseventsd",
    "Thumbs.db",
    "desktop.ini",
    ".doraemonignore",
    ".doraemon-tmp-*",
    "*.sync-conflict-*",
    "~$*",
    "*.swp",
    "*.swo",
    "*.part",
    "*.crdownload",
];

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct FileEntry {
    pub rel_path: String,   // UTF-8 NFC POSIX relative path
    pub entry_type: String, // "file" | "dir"
    pub size: u64,
    pub mtime_ms: i64,
    pub sha256: String,
    pub executable: bool,
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SyncOp {
    Upload {
        rel_path: String,
        local: FileEntry,
        remote_base_sha: Option<String>,
        reason: String,
    },
    Download {
        rel_path: String,
        remote: FileEntry,
        local_base_sha: Option<String>,
        reason: String,
    },
    DeleteRemote {
        rel_path: String,
        expected_sha: String,
        reason: String,
    },
    DeleteLocal {
        rel_path: String,
        expected_sha: String,
        reason: String,
    },
    MoveRemote {
        from_path: String,
        to_path: String,
        local: FileEntry,
        reason: String,
    },
    MoveLocal {
        from_path: String,
        to_path: String,
        remote: FileEntry,
        reason: String,
    },
    MkdirRemote {
        rel_path: String,
    },
    MkdirLocal {
        rel_path: String,
    },
    RmdirRemote {
        rel_path: String,
    },
    RmdirLocal {
        rel_path: String,
    },
    Conflict {
        rel_path: String,
        local: FileEntry,
        remote: FileEntry,
        reason: String,
    },
    Converge {
        rel_path: String,
        entry: Option<FileEntry>, // None => both sides deleted
    },
}

#[derive(Debug, Clone)]
pub struct ComputedSyncPlan {
    pub ops: Vec<SyncOp>,
    pub preview: SyncPlanPreview,
}

/// Normalize a relative POSIX path to UTF-8 NFC and reject traversal, absolute paths, backslashes, and control chars.
pub fn normalize_and_validate_rel_path(raw: &str) -> Result<String, String> {
    if raw.is_empty() {
        return Err("相对路径不能为空".to_string());
    }
    if raw.contains('\0') || raw.contains('\\') {
        return Err(format!("非法路径字符: {raw}"));
    }
    if raw.starts_with('/') {
        return Err(format!("拒绝绝对路径: {raw}"));
    }
    if raw.chars().any(|c| c.is_control()) {
        return Err("路径包含非法控制字符".to_string());
    }

    let trimmed = raw.trim_end_matches('/');
    if trimmed.is_empty() {
        return Err("相对路径不能为空".to_string());
    }

    let mut parts: Vec<String> = Vec::new();
    for seg in trimmed.split('/') {
        if seg.is_empty() || seg == "." || seg == ".." {
            return Err(format!("拒绝非法路径段: {raw}"));
        }
        // Guard against Windows drive prefix segments like `C:`
        if parts.is_empty() && seg.len() >= 2 && seg.as_bytes()[1] == b':' {
            return Err(format!("拒绝盘符路径: {raw}"));
        }
        parts.push(seg.nfc().collect::<String>());
    }
    Ok(parts.join("/"))
}

/// Resolve `rel_path` strictly inside `root`, rejecting symlinks along the path and canonical escapes.
pub fn resolve_safe_path(root: &Path, rel_path: &str) -> Result<PathBuf, String> {
    let norm = normalize_and_validate_rel_path(rel_path)?;
    let canonical_root = fs::canonicalize(root)
        .map_err(|e| format!("同步根目录不可访问 ({}): {e}", root.display()))?;

    let mut cur = canonical_root.clone();
    for seg in norm.split('/') {
        cur.push(seg);
        match fs::symlink_metadata(&cur) {
            Ok(meta) => {
                if meta.file_type().is_symlink() {
                    return Err(format!("拒绝访问符号链接: {norm}"));
                }
            }
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => {
                // Non-existent suffix is safe once verified above components are non-symlink under root.
                // Continue validating remaining segments don't already exist as symlinks.
            }
            Err(e) => {
                return Err(format!("读取路径元数据失败 ({norm}): {e}"));
            }
        }
    }

    // Verify deepest existing ancestor canonicalizes inside root.
    let mut check = cur.as_path();
    while !check.exists() {
        match check.parent() {
            Some(p) => check = p,
            None => break,
        }
    }
    let canonical_ancestor =
        fs::canonicalize(check).map_err(|e| format!("校验路径边界失败 ({norm}): {e}"))?;
    if !canonical_ancestor.starts_with(&canonical_root) {
        return Err(format!("路径越界被拒绝: {norm}"));
    }

    Ok(cur)
}

#[cfg(target_os = "macos")]
fn exact_case_via_f_getpath(candidate: &Path, norm: &str) -> Option<bool> {
    use std::ffi::CStr;
    use std::os::unix::io::AsRawFd;
    const F_GETPATH: i32 = 50;
    extern "C" {
        fn fcntl(fd: i32, cmd: i32, ...) -> i32;
    }
    let file = File::open(candidate).ok()?;
    let mut buf = [0u8; 4096];
    let rc = unsafe { fcntl(file.as_raw_fd(), F_GETPATH, buf.as_mut_ptr()) };
    if rc == -1 {
        return None;
    }
    let cstr = CStr::from_bytes_until_nul(&buf).ok()?;
    let actual_str = cstr.to_str().ok()?;
    let segs: Vec<&str> = norm.split('/').collect();
    let actual_segs: Vec<&str> = actual_str.split('/').filter(|s| !s.is_empty()).collect();
    if actual_segs.len() < segs.len() {
        return Some(false);
    }
    let tail = &actual_segs[actual_segs.len() - segs.len()..];
    Some(
        tail.iter()
            .zip(segs.iter())
            .all(|(a, b)| a.nfc().collect::<String>() == *b),
    )
}

/// Returns true iff every component of `rel_path` exists under `root` with the exact NFC casing.
/// Distinguishes true entries from case-folded aliases on APFS/NTFS while avoiding O(N) `read_dir`
/// scans when the entry does not exist or on macOS where `F_GETPATH` resolves exact casing in O(1).
pub fn has_exact_case_entry(root: &Path, rel_path: &str) -> bool {
    let Ok(norm) = normalize_and_validate_rel_path(rel_path) else {
        return false;
    };
    let Ok(canon_root) = fs::canonicalize(root) else {
        return false;
    };
    let candidate = canon_root.join(&norm);
    let Ok(meta) = fs::symlink_metadata(&candidate) else {
        return false;
    };
    #[cfg(target_os = "macos")]
    if !meta.file_type().is_symlink() {
        if let Some(exact) = exact_case_via_f_getpath(&candidate, &norm) {
            return exact;
        }
    }
    let _ = meta;

    let mut cur = canon_root;
    for seg in norm.split('/') {
        let Ok(entries) = fs::read_dir(&cur) else {
            return false;
        };
        let Some(next) = entries.flatten().find_map(|entry| {
            let name = entry.file_name();
            (name.to_string_lossy().nfc().collect::<String>() == seg).then(|| entry.path())
        }) else {
            return false;
        };
        cur = next;
    }
    true
}

/// Returns true iff `a` and `b` both exist and resolve to the same physical file on disk.
/// Used to distinguish case-only renames on APFS/NTFS from distinct colliding files.
pub fn is_same_file_identity(a: &Path, b: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        match (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            (Ok(ma), Ok(mb)) => ma.dev() == mb.dev() && ma.ino() == mb.ino(),
            _ => false,
        }
    }
    #[cfg(not(unix))]
    {
        match (fs::symlink_metadata(a), fs::symlink_metadata(b)) {
            (Ok(_), Ok(_)) => match (fs::canonicalize(a), fs::canonicalize(b)) {
                (Ok(ca), Ok(cb)) => ca == cb,
                _ => false,
            },
            _ => false,
        }
    }
}

/// Two-stage temporary rename (`src -> .doraemon-tmp-case-<uuid> -> dst`) for case-only
/// renames on case-insensitive filesystems (APFS/NTFS) and same-inode links.
/// Uses `.doraemon-tmp-*` prefix so watchers and scanners automatically ignore it.
pub fn two_stage_case_rename(src: &Path, dst: &Path) -> Result<(), String> {
    if src == dst {
        return Ok(());
    }
    let parent = dst
        .parent()
        .or_else(|| src.parent())
        .ok_or_else(|| "目标路径缺少父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目标父目录失败: {e}"))?;
    let tmp = parent.join(format!(".doraemon-tmp-case-{}", uuid::Uuid::new_v4()));
    fs::rename(src, &tmp).map_err(|e| format!("大小写改名暂存失败: {e}"))?;
    if let Err(e) = fs::rename(&tmp, dst) {
        let _ = fs::rename(&tmp, src);
        return Err(format!("大小写改名提交失败: {e}"));
    }
    Ok(())
}

/// Move `src` to `dst` when they are verified NOT to refer to the same physical file.
/// Falls back to staged copy + atomic rename on cross-volume EXDEV errors.
pub fn move_distinct_file(src: &Path, dst: &Path) -> Result<(), String> {
    let parent = dst
        .parent()
        .ok_or_else(|| "目标路径缺少父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目标父目录失败: {e}"))?;
    if fs::rename(src, dst).is_ok() {
        return Ok(());
    }
    let staged = parent.join(format!(".doraemon-tmp-{}", uuid::Uuid::new_v4()));
    fs::copy(src, &staged).map_err(|e| format!("跨卷复制文件失败: {e}"))?;
    if let Err(e) = fs::rename(&staged, dst) {
        let _ = fs::remove_file(&staged);
        return Err(format!("跨卷替换目标文件失败: {e}"));
    }
    fs::remove_file(src).map_err(|e| format!("移除源文件失败: {e}"))?;
    Ok(())
}

/// If `rel_path` carries a `.sync-conflict-<stamp>-<tag>` suffix generated by
/// `make_conflict_rel_path`, returns the reconstructed underlying relative path.
pub fn strip_sync_conflict_suffix(rel_path: &str) -> Option<String> {
    let (dir, filename) = match rel_path.rsplit_once('/') {
        Some((d, f)) => (Some(d), f),
        None => (None, rel_path),
    };
    let (stem, rest) = filename.split_once(".sync-conflict-")?;
    if stem.is_empty() || rest.is_empty() {
        return None;
    }
    let (marker, ext) = match rest.rsplit_once('.') {
        Some((m, e)) if !m.is_empty() && !e.is_empty() => (m, Some(e)),
        _ => (rest, None),
    };
    if !marker
        .chars()
        .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_')
    {
        return None;
    }
    let b = marker.as_bytes();
    let valid_stamp = (b.len() >= 17
        && b[0..8].iter().all(u8::is_ascii_digit)
        && b[8] == b'-'
        && b[9..15].iter().all(u8::is_ascii_digit)
        && b[15] == b'-')
        || marker
            .split_once('-')
            .is_some_and(|(ts, tag)| {
                !ts.is_empty() && ts.bytes().all(|c| c.is_ascii_digit()) && !tag.is_empty()
            });
    if !valid_stamp {
        return None;
    }
    let base_name = match ext {
        Some(e) => format!("{stem}.{e}"),
        None => stem.to_string(),
    };
    Some(match dir {
        Some(d) => format!("{d}/{base_name}"),
        None => base_name,
    })
}

const MAX_IGNORE_FILE_BYTES: u64 = 64 * 1024;
const MAX_IGNORE_FILE_LINES: usize = 2_000;

/// Returns true if any path component matches `.doraemonignore` (case-insensitively).
pub fn is_protected_ignore_file(rel: &str) -> bool {
    rel.split('/')
        .any(|seg| seg.eq_ignore_ascii_case(".doraemonignore"))
}

fn read_ignore_file(dir: &Path) -> Option<String> {
    let ignore_file = dir.join(".doraemonignore");
    let meta = fs::symlink_metadata(&ignore_file).ok()?;
    if meta.file_type().is_symlink()
        || !meta.file_type().is_file()
        || meta.len() > MAX_IGNORE_FILE_BYTES
    {
        return None;
    }
    let file = File::open(&ignore_file).ok()?;
    let mut buf = Vec::with_capacity(meta.len() as usize);
    file.take(MAX_IGNORE_FILE_BYTES + 1)
        .read_to_end(&mut buf)
        .ok()?;
    if (buf.len() as u64) > MAX_IGNORE_FILE_BYTES {
        return None;
    }
    String::from_utf8(buf).ok()
}

/// Compile ignore globset merging built-in ignores, user patterns, and optional `<root>/.doraemonignore`.
pub fn compile_ignore_matcher(root: Option<&Path>, extra_patterns: &[String]) -> GlobSet {
    let mut builder = GlobSetBuilder::new();
    let mut all: Vec<String> = DEFAULT_IGNORE_PATTERNS
        .iter()
        .map(|s| s.to_string())
        .collect();
    all.extend(extra_patterns.iter().cloned());

    if let Some(content) = root.and_then(read_ignore_file) {
        for line in content.lines().take(MAX_IGNORE_FILE_LINES) {
            let t = line.trim();
            if !t.is_empty() && !t.starts_with('#') {
                all.push(t.to_string());
            }
        }
    }

    for raw in all {
        let trimmed = raw.trim().trim_start_matches("./");
        if trimmed.is_empty() || trimmed.starts_with('#') {
            continue;
        }
        let pat = trimmed.trim_end_matches('/').trim_start_matches('/');
        if pat.is_empty() {
            continue;
        }
        let variants = if pat.contains('/') {
            vec![pat.to_string(), format!("{pat}/**")]
        } else {
            vec![
                pat.to_string(),
                format!("**/{pat}"),
                format!("{pat}/**"),
                format!("**/{pat}/**"),
            ]
        };
        for v in variants {
            if let Ok(g) = Glob::new(&v) {
                builder.add(g);
            }
        }
    }

    builder
        .build()
        .unwrap_or_else(|_| GlobSetBuilder::new().build().expect("empty globset"))
}

pub fn compute_file_sha256(path: &Path) -> Result<String, String> {
    let mut file =
        File::open(path).map_err(|e| format!("打开文件计算校验失败 ({}): {e}", path.display()))?;
    let mut hasher = Sha256::new();
    let mut buf = [0u8; 131_072];
    loop {
        let n = file
            .read(&mut buf)
            .map_err(|e| format!("读取文件失败 ({}): {e}", path.display()))?;
        if n == 0 {
            break;
        }
        hasher.update(&buf[..n]);
    }
    Ok(hex::encode(hasher.finalize()))
}

pub fn metadata_mtime_ms(meta: &fs::Metadata) -> i64 {
    meta.modified()
        .ok()
        .and_then(|t| t.duration_since(UNIX_EPOCH).ok())
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

pub fn metadata_is_executable(meta: &fs::Metadata) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        (meta.permissions().mode() & 0o111) != 0
    }
    #[cfg(not(unix))]
    {
        let _ = meta;
        false
    }
}

pub fn set_file_mtime_and_exec(path: &Path, mtime_ms: i64, executable: bool) {
    if mtime_ms > 0 {
        if let Ok(file) = fs::OpenOptions::new().write(true).open(path) {
            let st = UNIX_EPOCH + std::time::Duration::from_millis(mtime_ms as u64);
            let _ = file.set_modified(st);
        }
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if let Ok(meta) = fs::metadata(path) {
            let mut mode = meta.permissions().mode();
            if executable {
                mode |= 0o111;
            } else {
                mode &= !0o111;
            }
            let _ = fs::set_permissions(path, fs::Permissions::from_mode(mode));
        }
    }
    #[cfg(not(unix))]
    let _ = executable;
}

/// Scan `root` skipping symlinks and ignored paths. Reuses `cached_manifest` SHA-256 when `(size, mtime_ms)` matches.
pub fn scan_local_folder(
    root: &Path,
    ignore_patterns: &[String],
    cached_manifest: &HashMap<String, FileEntry>,
) -> Result<HashMap<String, FileEntry>, String> {
    scan_local_folder_cancellable(root, ignore_patterns, cached_manifest, None)
}

/// Cancellable variant of `scan_local_folder` that checks `cancel` periodically and before hashing files.
pub fn scan_local_folder_cancellable(
    root: &Path,
    ignore_patterns: &[String],
    cached_manifest: &HashMap<String, FileEntry>,
    cancel: Option<&AtomicBool>,
) -> Result<HashMap<String, FileEntry>, String> {
    if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
        return Err("CANCELLED".to_string());
    }
    if !root.exists() {
        return Err(format!("同步目录不存在: {}", root.display()));
    }
    let root_meta =
        fs::metadata(root).map_err(|e| format!("无法访问同步目录 ({}): {e}", root.display()))?;
    if !root_meta.is_dir() {
        return Err(format!("同步路径不是目录: {}", root.display()));
    }

    let matcher = compile_ignore_matcher(Some(root), ignore_patterns);
    let mut result: HashMap<String, FileEntry> = HashMap::new();
    let mut non_empty_dirs: HashSet<String> = HashSet::new();
    let mut all_dirs: Vec<String> = Vec::new();
    let mut visited: usize = 0;

    let mut it = WalkDir::new(root).follow_links(false).into_iter();
    while let Some(next) = it.next() {
        visited += 1;
        if (visited & 63) == 0 && cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
            return Err("CANCELLED".to_string());
        }
        let entry = match next {
            Ok(e) => e,
            Err(_) => continue,
        };
        if entry.depth() == 0 {
            continue;
        }
        let ft = entry.file_type();
        if ft.is_symlink() {
            if ft.is_dir() {
                it.skip_current_dir();
            }
            continue;
        }
        let Ok(rel) = entry.path().strip_prefix(root) else {
            continue;
        };
        let Some(parts) = rel
            .components()
            .map(|c| c.as_os_str().to_str())
            .collect::<Option<Vec<_>>>()
        else {
            if ft.is_dir() {
                it.skip_current_dir();
            }
            continue;
        };
        let raw_rel = parts.join("/");
        let Ok(norm_rel) = normalize_and_validate_rel_path(&raw_rel) else {
            if ft.is_dir() {
                it.skip_current_dir();
            }
            continue;
        };

        if is_protected_ignore_file(&norm_rel) || matcher.is_match(&norm_rel) {
            if ft.is_dir() {
                it.skip_current_dir();
            }
            continue;
        }

        if let Some(parent) = parent_rel_path(&norm_rel) {
            mark_ancestors(&parent, &mut non_empty_dirs);
        }

        if ft.is_dir() {
            all_dirs.push(norm_rel);
            continue;
        }
        if !ft.is_file() {
            continue;
        }

        let Ok(meta) = fs::symlink_metadata(entry.path()) else {
            continue;
        };
        let size = meta.len();
        let mtime_ms = metadata_mtime_ms(&meta);
        let executable = metadata_is_executable(&meta);

        let sha256 = match cached_manifest.get(&norm_rel) {
            Some(c) if c.entry_type == "file" && c.size == size && c.mtime_ms == mtime_ms && !c.sha256.is_empty() => {
                c.sha256.clone()
            }
            _ => {
                if cancel.is_some_and(|c| c.load(Ordering::Relaxed)) {
                    return Err("CANCELLED".to_string());
                }
                compute_file_sha256(entry.path())?
            }
        };

        result.insert(
            norm_rel.clone(),
            FileEntry {
                rel_path: norm_rel,
                entry_type: "file".to_string(),
                size,
                mtime_ms,
                sha256,
                executable,
            },
        );
    }

    // Track leaf empty directories so intentionally empty folders stay synced without bloating manifest.
    for dir in all_dirs {
        if !non_empty_dirs.contains(&dir) {
            result.insert(
                dir.clone(),
                FileEntry {
                    rel_path: dir,
                    entry_type: "dir".to_string(),
                    size: 0,
                    mtime_ms: 0,
                    sha256: String::new(),
                    executable: false,
                },
            );
        }
    }

    Ok(result)
}

fn parent_rel_path(rel: &str) -> Option<String> {
    rel.rsplit_once('/').map(|(p, _)| p.to_string())
}

fn mark_ancestors(dir: &str, set: &mut HashSet<String>) {
    let mut cur = dir;
    loop {
        if !set.insert(cur.to_string()) {
            break;
        }
        match cur.rsplit_once('/') {
            Some((p, _)) => cur = p,
            None => break,
        }
    }
}

pub fn make_conflict_rel_path(rel_path: &str, device_name: &str, ts_ms: i64) -> String {
    let safe_dev: String = device_name
        .chars()
        .map(|c| {
            if c.is_ascii_alphanumeric() || c == '-' || c == '_' {
                c
            } else {
                '-'
            }
        })
        .collect::<String>()
        .trim_matches('-')
        .chars()
        .take(20)
        .collect();
    let tag = if safe_dev.is_empty() {
        "peer".to_string()
    } else {
        safe_dev
    };
    let stamp = chrono::DateTime::from_timestamp_millis(ts_ms)
        .map(|dt| dt.with_timezone(&chrono::Local).format("%Y%m%d-%H%M%S").to_string())
        .unwrap_or_else(|| ts_ms.to_string());

    let (dir, filename) = match rel_path.rsplit_once('/') {
        Some((d, f)) => (Some(d), f),
        None => (None, rel_path),
    };
    let conflict_name = match filename.rsplit_once('.') {
        Some((stem, ext)) if !stem.is_empty() && !ext.is_empty() => {
            format!("{stem}.sync-conflict-{stamp}-{tag}.{ext}")
        }
        _ => format!("{filename}.sync-conflict-{stamp}-{tag}"),
    };
    match dir {
        Some(d) => format!("{d}/{conflict_name}"),
        None => conflict_name,
    }
}

fn same_content(a: &FileEntry, b: &FileEntry) -> bool {
    if a.entry_type != b.entry_type {
        return false;
    }
    if a.entry_type == "dir" {
        return true;
    }
    a.sha256 == b.sha256 && a.size == b.size
}

/// Complete three-way snapshot diff with rename/move optimization and mass-delete guard.
#[allow(clippy::too_many_arguments)]
pub fn compute_sync_plan(
    folder_id: &str,
    folder_name: &str,
    mode: &str,
    base: &HashMap<String, FileEntry>,
    local: &HashMap<String, FileEntry>,
    remote: &HashMap<String, FileEntry>,
    guard_count: u32,
    guard_ratio: f32,
) -> ComputedSyncPlan {
    let is_initial_sync = base.is_empty();
    let mut keys: BTreeSet<&str> = BTreeSet::new();
    for k in base.keys() {
        keys.insert(k.as_str());
    }
    for k in local.keys() {
        keys.insert(k.as_str());
    }
    for k in remote.keys() {
        keys.insert(k.as_str());
    }

    let mut raw_ops: Vec<SyncOp> = Vec::new();

    for key in keys {
        let b = base.get(key);
        let l = local.get(key);
        let r = remote.get(key);

        match mode {
            "send_only" => match (l, r) {
                (Some(le), Some(re)) if same_content(le, re) => {
                    if b.is_none_or(|be| !same_content(be, le)) {
                        raw_ops.push(SyncOp::Converge {
                            rel_path: key.to_string(),
                            entry: Some(le.clone()),
                        });
                    }
                }
                (Some(le), re_opt) => {
                    if le.entry_type == "dir" {
                        raw_ops.push(SyncOp::MkdirRemote {
                            rel_path: key.to_string(),
                        });
                    } else {
                        raw_ops.push(SyncOp::Upload {
                            rel_path: key.to_string(),
                            local: le.clone(),
                            remote_base_sha: re_opt.filter(|e| e.entry_type == "file").map(|e| e.sha256.clone()),
                            reason: if re_opt.is_none() { "仅发送：新增" } else { "仅发送：覆盖" }.to_string(),
                        });
                    }
                }
                (None, Some(re)) => {
                    if re.entry_type == "dir" {
                        raw_ops.push(SyncOp::RmdirRemote {
                            rel_path: key.to_string(),
                        });
                    } else {
                        raw_ops.push(SyncOp::DeleteRemote {
                            rel_path: key.to_string(),
                            expected_sha: re.sha256.clone(),
                            reason: "仅发送：同步删除".to_string(),
                        });
                    }
                }
                (None, None) => {
                    if b.is_some() {
                        raw_ops.push(SyncOp::Converge {
                            rel_path: key.to_string(),
                            entry: None,
                        });
                    }
                }
            },
            "receive_only" => match (l, r) {
                (Some(le), Some(re)) if same_content(le, re) => {
                    if b.is_none_or(|be| !same_content(be, re)) {
                        raw_ops.push(SyncOp::Converge {
                            rel_path: key.to_string(),
                            entry: Some(re.clone()),
                        });
                    }
                }
                (le_opt, Some(re)) => {
                    if re.entry_type == "dir" {
                        raw_ops.push(SyncOp::MkdirLocal {
                            rel_path: key.to_string(),
                        });
                    } else {
                        raw_ops.push(SyncOp::Download {
                            rel_path: key.to_string(),
                            remote: re.clone(),
                            local_base_sha: le_opt.filter(|e| e.entry_type == "file").map(|e| e.sha256.clone()),
                            reason: if le_opt.is_none() { "仅接收：新增" } else { "仅接收：覆盖" }.to_string(),
                        });
                    }
                }
                (Some(le), None) => {
                    if le.entry_type == "dir" {
                        raw_ops.push(SyncOp::RmdirLocal {
                            rel_path: key.to_string(),
                        });
                    } else {
                        raw_ops.push(SyncOp::DeleteLocal {
                            rel_path: key.to_string(),
                            expected_sha: le.sha256.clone(),
                            reason: "仅接收：同步删除".to_string(),
                        });
                    }
                }
                (None, None) => {
                    if b.is_some() {
                        raw_ops.push(SyncOp::Converge {
                            rel_path: key.to_string(),
                            entry: None,
                        });
                    }
                }
            },
            _ => {
                // Full 11-case bidirectional 3-way decision matrix.
                let l_eq_b = match (l, b) {
                    (Some(le), Some(be)) => same_content(le, be),
                    (None, None) => true,
                    _ => false,
                };
                let r_eq_b = match (r, b) {
                    (Some(re), Some(be)) => same_content(re, be),
                    (None, None) => true,
                    _ => false,
                };
                let l_eq_r = match (l, r) {
                    (Some(le), Some(re)) => same_content(le, re),
                    (None, None) => true,
                    _ => false,
                };

                if l_eq_b && r_eq_b {
                    // Case 1: untouched on both sides.
                    continue;
                }
                if l_eq_r {
                    // Case 2: both sides converged to same content (or both deleted).
                    raw_ops.push(SyncOp::Converge {
                        rel_path: key.to_string(),
                        entry: l.cloned(),
                    });
                    continue;
                }

                match (l_eq_b, r_eq_b, l, r) {
                    // Cases 3 & 5: local added or modified, remote unchanged.
                    (false, true, Some(le), re_opt) => {
                        if le.entry_type == "dir" {
                            raw_ops.push(SyncOp::MkdirRemote {
                                rel_path: key.to_string(),
                            });
                        } else {
                            raw_ops.push(SyncOp::Upload {
                                rel_path: key.to_string(),
                                local: le.clone(),
                                remote_base_sha: re_opt.filter(|e| e.entry_type == "file").map(|e| e.sha256.clone()),
                                reason: if b.is_none() { "本地新增" } else { "本地修改" }.to_string(),
                            });
                        }
                    }
                    // Cases 4 & 6: remote added or modified, local unchanged.
                    (true, false, le_opt, Some(re)) => {
                        if re.entry_type == "dir" {
                            raw_ops.push(SyncOp::MkdirLocal {
                                rel_path: key.to_string(),
                            });
                        } else {
                            raw_ops.push(SyncOp::Download {
                                rel_path: key.to_string(),
                                remote: re.clone(),
                                local_base_sha: le_opt.filter(|e| e.entry_type == "file").map(|e| e.sha256.clone()),
                                reason: if b.is_none() { "远端新增" } else { "远端修改" }.to_string(),
                            });
                        }
                    }
                    // Case 7: local deleted, remote unchanged.
                    (false, true, None, Some(re)) => {
                        if re.entry_type == "dir" {
                            raw_ops.push(SyncOp::RmdirRemote {
                                rel_path: key.to_string(),
                            });
                        } else {
                            raw_ops.push(SyncOp::DeleteRemote {
                                rel_path: key.to_string(),
                                expected_sha: re.sha256.clone(),
                                reason: "本地已删除".to_string(),
                            });
                        }
                    }
                    // Case 8: remote deleted, local unchanged.
                    (true, false, Some(le), None) => {
                        if le.entry_type == "dir" {
                            raw_ops.push(SyncOp::RmdirLocal {
                                rel_path: key.to_string(),
                            });
                        } else {
                            raw_ops.push(SyncOp::DeleteLocal {
                                rel_path: key.to_string(),
                                expected_sha: le.sha256.clone(),
                                reason: "远端已删除".to_string(),
                            });
                        }
                    }
                    // Case 9: both sides added/modified differently -> conflict!
                    (false, false, Some(le), Some(re)) => {
                        if le.entry_type == "file" && re.entry_type == "file" {
                            raw_ops.push(SyncOp::Conflict {
                                rel_path: key.to_string(),
                                local: le.clone(),
                                remote: re.clone(),
                                reason: if is_initial_sync {
                                    "首次同步：双端内容不同"
                                } else {
                                    "双端同时修改"
                                }
                                .to_string(),
                            });
                        } else {
                            // Directory vs file mismatch: prefer keeping the file safely via conflict log.
                            raw_ops.push(SyncOp::Conflict {
                                rel_path: key.to_string(),
                                local: le.clone(),
                                remote: re.clone(),
                                reason: "文件与目录类型冲突".to_string(),
                            });
                        }
                    }
                    // Case 10: local deleted, remote modified -> preserve modified side.
                    (false, false, None, Some(re)) => {
                        if re.entry_type == "dir" {
                            raw_ops.push(SyncOp::MkdirLocal {
                                rel_path: key.to_string(),
                            });
                        } else {
                            raw_ops.push(SyncOp::Download {
                                rel_path: key.to_string(),
                                remote: re.clone(),
                                local_base_sha: None,
                                reason: "删改冲突：保留远端修改".to_string(),
                            });
                        }
                    }
                    // Case 11: local modified, remote deleted -> preserve modified side.
                    (false, false, Some(le), None) => {
                        if le.entry_type == "dir" {
                            raw_ops.push(SyncOp::MkdirRemote {
                                rel_path: key.to_string(),
                            });
                        } else {
                            raw_ops.push(SyncOp::Upload {
                                rel_path: key.to_string(),
                                local: le.clone(),
                                remote_base_sha: None,
                                reason: "改删冲突：保留本地修改".to_string(),
                            });
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    // Detect case-folded path collisions (e.g. local `B.txt` vs remote `b.txt`) in bidirectional mode
    // before rename folding so case-insensitive filesystems (APFS/NTFS) never silently unlink a peer file.
    let raw_ops = if mode != "send_only" && mode != "receive_only" {
        resolve_case_fold_collisions(raw_ops, local, remote)
    } else {
        raw_ops
    };

    // Rename / move optimization: pair `DeleteRemote(sha)` with `Upload(new, sha)` and vice versa,
    // then run writes before deletes so failed case-rename uploads never leave the target empty.
    let ops = order_ops_for_safe_writes(fold_renames(raw_ops));

    let mut uploads = 0u32;
    let mut downloads = 0u32;
    let mut deletes_remote = 0u32;
    let mut deletes_local = 0u32;
    let mut moves = 0u32;
    let mut conflicts = 0u32;
    let mut converged = 0u32;
    let mut transfer_bytes = 0u64;
    let mut actions: Vec<SyncActionItem> = Vec::with_capacity(ops.len().min(MAX_PREVIEW_ACTIONS));

    for op in &ops {
        match op {
            SyncOp::Upload {
                rel_path,
                local,
                reason,
                ..
            } => {
                uploads += 1;
                transfer_bytes = transfer_bytes.saturating_add(local.size);
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "upload".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: local.size,
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::Download {
                rel_path,
                remote,
                reason,
                ..
            } => {
                downloads += 1;
                transfer_bytes = transfer_bytes.saturating_add(remote.size);
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "download".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: remote.size,
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::DeleteRemote {
                rel_path, reason, ..
            } => {
                deletes_remote += 1;
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "delete_remote".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: 0,
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::DeleteLocal {
                rel_path, reason, ..
            } => {
                deletes_local += 1;
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "delete_local".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: 0,
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::MoveRemote {
                from_path,
                to_path,
                reason,
                ..
            } => {
                moves += 1;
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "move_remote".to_string(),
                        rel_path: to_path.clone(),
                        from_path: Some(from_path.clone()),
                        bytes: 0,
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::MoveLocal {
                from_path,
                to_path,
                reason,
                ..
            } => {
                moves += 1;
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "move_local".to_string(),
                        rel_path: to_path.clone(),
                        from_path: Some(from_path.clone()),
                        bytes: 0,
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::MkdirRemote { rel_path } => {
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "mkdir_remote".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: 0,
                        reason: "创建空目录".to_string(),
                    });
                }
            }
            SyncOp::MkdirLocal { rel_path } => {
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "mkdir_local".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: 0,
                        reason: "创建空目录".to_string(),
                    });
                }
            }
            SyncOp::RmdirRemote { rel_path } => {
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "rmdir_remote".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: 0,
                        reason: "移除空目录".to_string(),
                    });
                }
            }
            SyncOp::RmdirLocal { rel_path } => {
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "rmdir_local".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: 0,
                        reason: "移除空目录".to_string(),
                    });
                }
            }
            SyncOp::Conflict {
                rel_path,
                local,
                remote,
                reason,
            } => {
                conflicts += 1;
                transfer_bytes = transfer_bytes.saturating_add(local.size.max(remote.size));
                if actions.len() < MAX_PREVIEW_ACTIONS {
                    actions.push(SyncActionItem {
                        action: "conflict".to_string(),
                        rel_path: rel_path.clone(),
                        from_path: None,
                        bytes: local.size.max(remote.size),
                        reason: reason.clone(),
                    });
                }
            }
            SyncOp::Converge { .. } => {
                converged += 1;
            }
        }
    }

    // Mass-delete circuit breaker (checked independently per side against file counts).
    let local_files = local.values().filter(|e| e.entry_type == "file").count() as u32;
    let remote_files = remote.values().filter(|e| e.entry_type == "file").count() as u32;
    let local_guard = deletes_local >= guard_count
        && local_files > 0
        && (deletes_local as f32 / local_files as f32) >= guard_ratio;
    let remote_guard = deletes_remote >= guard_count
        && remote_files > 0
        && (deletes_remote as f32 / remote_files as f32) >= guard_ratio;

    let (mass_delete_triggered, mass_delete_reason) = if local_guard || remote_guard {
        let mut msgs = Vec::new();
        if local_guard {
            msgs.push(format!(
                "将删除本机 {deletes_local}/{local_files} 个文件 ({:.0}%)",
                deletes_local as f32 * 100.0 / local_files as f32
            ));
        }
        if remote_guard {
            msgs.push(format!(
                "将删除对端 {deletes_remote}/{remote_files} 个文件 ({:.0}%)",
                deletes_remote as f32 * 100.0 / remote_files as f32
            ));
        }
        (
            true,
            Some(format!(
                "触发大规模删除保护：{}。请确认目录未掉盘或误清空后再手动放行。",
                msgs.join("；")
            )),
        )
    } else {
        (false, None)
    };

    ComputedSyncPlan {
        ops,
        preview: SyncPlanPreview {
            folder_id: folder_id.to_string(),
            folder_name: folder_name.to_string(),
            is_initial_sync,
            uploads,
            downloads,
            deletes_remote,
            deletes_local,
            moves,
            conflicts,
            converged,
            transfer_bytes,
            mass_delete_triggered,
            mass_delete_reason,
            actions,
        },
    }
}

fn resolve_case_fold_collisions(
    raw_ops: Vec<SyncOp>,
    local: &HashMap<String, FileEntry>,
    remote: &HashMap<String, FileEntry>,
) -> Vec<SyncOp> {
    let mut deleted_remote: HashSet<&str> = HashSet::new();
    let mut deleted_local: HashSet<&str> = HashSet::new();
    let mut active_folds: HashSet<String> = HashSet::new();

    for op in &raw_ops {
        match op {
            SyncOp::DeleteRemote { rel_path, .. } | SyncOp::RmdirRemote { rel_path } => {
                deleted_remote.insert(rel_path.as_str());
            }
            SyncOp::DeleteLocal { rel_path, .. } | SyncOp::RmdirLocal { rel_path } => {
                deleted_local.insert(rel_path.as_str());
            }
            SyncOp::Upload { rel_path, .. }
            | SyncOp::Download { rel_path, .. }
            | SyncOp::MkdirRemote { rel_path }
            | SyncOp::MkdirLocal { rel_path } => {
                active_folds.insert(rel_path.to_lowercase());
            }
            _ => {}
        }
    }

    if active_folds.is_empty() {
        return raw_ops;
    }

    let mut surv_local: HashMap<String, Vec<&FileEntry>> = HashMap::new();
    for entry in local.values() {
        if !deleted_local.contains(entry.rel_path.as_str()) {
            let fold = entry.rel_path.to_lowercase();
            if active_folds.contains(&fold) {
                surv_local.entry(fold).or_default().push(entry);
            }
        }
    }
    let mut surv_remote: HashMap<String, Vec<&FileEntry>> = HashMap::new();
    for entry in remote.values() {
        if !deleted_remote.contains(entry.rel_path.as_str()) {
            let fold = entry.rel_path.to_lowercase();
            if active_folds.contains(&fold) {
                surv_remote.entry(fold).or_default().push(entry);
            }
        }
    }

    let mut colliding_folds: BTreeSet<String> = BTreeSet::new();
    let mut conflict_ops: Vec<SyncOp> = Vec::new();
    let mut sorted_folds: Vec<String> = active_folds.into_iter().collect();
    sorted_folds.sort();

    for fold in sorted_folds {
        let (Some(ls), Some(rs)) = (surv_local.get_mut(&fold), surv_remote.get_mut(&fold)) else {
            continue;
        };
        ls.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));
        rs.sort_by(|a, b| a.rel_path.cmp(&b.rel_path));

        let mut pair: Option<(&FileEntry, &FileEntry)> = None;
        for le in ls.iter() {
            if let Some(re) = rs.iter().find(|r| r.rel_path != le.rel_path) {
                pair = Some((*le, *re));
                break;
            }
        }
        if let Some((le, re)) = pair {
            colliding_folds.insert(fold);
            conflict_ops.push(SyncOp::Conflict {
                rel_path: le.rel_path.clone(),
                local: le.clone(),
                remote: re.clone(),
                reason: format!("大小写路径冲突（本地 {} 与对端 {}）", le.rel_path, re.rel_path),
            });
        }
    }

    if colliding_folds.is_empty() {
        return raw_ops;
    }

    let mut out: Vec<SyncOp> = Vec::with_capacity(raw_ops.len() + conflict_ops.len());
    for op in raw_ops {
        let drop_op = match &op {
            SyncOp::Upload { rel_path, .. }
            | SyncOp::Download { rel_path, .. }
            | SyncOp::MkdirRemote { rel_path }
            | SyncOp::MkdirLocal { rel_path } => colliding_folds.contains(&rel_path.to_lowercase()),
            _ => false,
        };
        if !drop_op {
            out.push(op);
        }
    }
    out.extend(conflict_ops);
    out
}

fn fold_renames(raw_ops: Vec<SyncOp>) -> Vec<SyncOp> {
    let mut del_remote_by_sha: HashMap<String, Vec<usize>> = HashMap::new();
    let mut del_local_by_sha: HashMap<String, Vec<usize>> = HashMap::new();

    for (idx, op) in raw_ops.iter().enumerate() {
        match op {
            SyncOp::DeleteRemote { expected_sha, .. } if !expected_sha.is_empty() => {
                del_remote_by_sha
                    .entry(expected_sha.clone())
                    .or_default()
                    .push(idx);
            }
            SyncOp::DeleteLocal { expected_sha, .. } if !expected_sha.is_empty() => {
                del_local_by_sha
                    .entry(expected_sha.clone())
                    .or_default()
                    .push(idx);
            }
            _ => {}
        }
    }

    let mut consumed: HashSet<usize> = HashSet::new();
    let mut result: Vec<SyncOp> = Vec::with_capacity(raw_ops.len());

    // Pass 1: Fold pure case-only renames (e.g. `foo.txt` -> `FOO.txt`), including 0-byte files,
    // so case-insensitive filesystems never run `Upload(FOO)` + `Delete(foo)` and destroy the file.
    for (idx, op) in raw_ops.iter().enumerate() {
        if consumed.contains(&idx) {
            continue;
        }
        match op {
            SyncOp::Upload {
                rel_path,
                local,
                remote_base_sha: None,
                ..
            } if !local.sha256.is_empty() => {
                let target_fold = rel_path.to_lowercase();
                if let Some(list) = del_remote_by_sha.get_mut(&local.sha256) {
                    if let Some(pos) = list.iter().position(|&del_idx| {
                        !consumed.contains(&del_idx)
                            && matches!(
                                &raw_ops[del_idx],
                                SyncOp::DeleteRemote { rel_path: from_path, .. }
                                    if from_path != rel_path && from_path.to_lowercase() == target_fold
                            )
                    }) {
                        let del_idx = list.remove(pos);
                        if let SyncOp::DeleteRemote {
                            rel_path: from_path,
                            ..
                        } = &raw_ops[del_idx]
                        {
                            consumed.insert(del_idx);
                            consumed.insert(idx);
                            result.push(SyncOp::MoveRemote {
                                from_path: from_path.clone(),
                                to_path: rel_path.clone(),
                                local: local.clone(),
                                reason: "大小写重命名（零流量复用）".to_string(),
                            });
                        }
                    }
                }
            }
            SyncOp::Download {
                rel_path,
                remote,
                local_base_sha: None,
                ..
            } if !remote.sha256.is_empty() => {
                let target_fold = rel_path.to_lowercase();
                if let Some(list) = del_local_by_sha.get_mut(&remote.sha256) {
                    if let Some(pos) = list.iter().position(|&del_idx| {
                        !consumed.contains(&del_idx)
                            && matches!(
                                &raw_ops[del_idx],
                                SyncOp::DeleteLocal { rel_path: from_path, .. }
                                    if from_path != rel_path && from_path.to_lowercase() == target_fold
                            )
                    }) {
                        let del_idx = list.remove(pos);
                        if let SyncOp::DeleteLocal {
                            rel_path: from_path,
                            ..
                        } = &raw_ops[del_idx]
                        {
                            consumed.insert(del_idx);
                            consumed.insert(idx);
                            result.push(SyncOp::MoveLocal {
                                from_path: from_path.clone(),
                                to_path: rel_path.clone(),
                                remote: remote.clone(),
                                reason: "大小写重命名（零流量复用）".to_string(),
                            });
                        }
                    }
                }
            }
            _ => {}
        }
    }

    // Pass 2: Fold general non-empty renames / moves across directories by matching SHA-256.
    for (idx, op) in raw_ops.iter().enumerate() {
        if consumed.contains(&idx) {
            continue;
        }
        match op {
            SyncOp::Upload {
                rel_path,
                local,
                remote_base_sha: None,
                ..
            } if local.size > 0 && !local.sha256.is_empty() => {
                if let Some(list) = del_remote_by_sha.get_mut(&local.sha256) {
                    while let Some(del_idx) = list.pop() {
                        if consumed.contains(&del_idx) {
                            continue;
                        }
                        if let SyncOp::DeleteRemote {
                            rel_path: from_path,
                            ..
                        } = &raw_ops[del_idx]
                        {
                            consumed.insert(del_idx);
                            consumed.insert(idx);
                            result.push(SyncOp::MoveRemote {
                                from_path: from_path.clone(),
                                to_path: rel_path.clone(),
                                local: local.clone(),
                                reason: "重命名 / 移动（零流量复用）".to_string(),
                            });
                            break;
                        }
                    }
                }
            }
            SyncOp::Download {
                rel_path,
                remote,
                local_base_sha: None,
                ..
            } if remote.size > 0 && !remote.sha256.is_empty() => {
                if let Some(list) = del_local_by_sha.get_mut(&remote.sha256) {
                    while let Some(del_idx) = list.pop() {
                        if consumed.contains(&del_idx) {
                            continue;
                        }
                        if let SyncOp::DeleteLocal {
                            rel_path: from_path,
                            ..
                        } = &raw_ops[del_idx]
                        {
                            consumed.insert(del_idx);
                            consumed.insert(idx);
                            result.push(SyncOp::MoveLocal {
                                from_path: from_path.clone(),
                                to_path: rel_path.clone(),
                                remote: remote.clone(),
                                reason: "重命名 / 移动（零流量复用）".to_string(),
                            });
                            break;
                        }
                    }
                }
            }
            _ => {}
        }
    }

    for (idx, op) in raw_ops.into_iter().enumerate() {
        if !consumed.contains(&idx) {
            result.push(op);
        }
    }
    result
}

fn order_ops_for_safe_writes(mut ops: Vec<SyncOp>) -> Vec<SyncOp> {
    let mut del_remote_by_fold: HashMap<String, Vec<(String, String)>> = HashMap::new();
    let mut del_local_by_fold: HashMap<String, Vec<(String, String)>> = HashMap::new();
    for op in &ops {
        match op {
            SyncOp::DeleteRemote {
                rel_path,
                expected_sha,
                ..
            } if !expected_sha.is_empty() => {
                del_remote_by_fold
                    .entry(rel_path.to_lowercase())
                    .or_default()
                    .push((rel_path.clone(), expected_sha.clone()));
            }
            SyncOp::DeleteLocal {
                rel_path,
                expected_sha,
                ..
            } if !expected_sha.is_empty() => {
                del_local_by_fold
                    .entry(rel_path.to_lowercase())
                    .or_default()
                    .push((rel_path.clone(), expected_sha.clone()));
            }
            _ => {}
        }
    }

    // Carry the replaced case-alias SHA into optimistic-concurrency checks on APFS/NTFS.
    for op in &mut ops {
        match op {
            SyncOp::Upload {
                rel_path,
                remote_base_sha,
                ..
            } if remote_base_sha.is_none() => {
                if let Some(list) = del_remote_by_fold.get(&rel_path.to_lowercase()) {
                    if list.len() == 1 && list[0].0 != *rel_path {
                        *remote_base_sha = Some(list[0].1.clone());
                    }
                }
            }
            SyncOp::Download {
                rel_path,
                local_base_sha,
                ..
            } if local_base_sha.is_none() => {
                if let Some(list) = del_local_by_fold.get(&rel_path.to_lowercase()) {
                    if list.len() == 1 && list[0].0 != *rel_path {
                        *local_base_sha = Some(list[0].1.clone());
                    }
                }
            }
            _ => {}
        }
    }

    ops.sort_by_key(|op| match op {
        SyncOp::DeleteRemote { .. } | SyncOp::DeleteLocal { .. } => 1u8,
        SyncOp::RmdirRemote { .. } | SyncOp::RmdirLocal { .. } => 2u8,
        _ => 0u8,
    });
    ops
}

#[cfg(test)]
mod tests {
    use super::*;

    fn f(path: &str, sha: &str, size: u64, mtime: i64) -> (String, FileEntry) {
        (
            path.to_string(),
            FileEntry {
                rel_path: path.to_string(),
                entry_type: "file".to_string(),
                size,
                mtime_ms: mtime,
                sha256: sha.to_string(),
                executable: false,
            },
        )
    }

    #[test]
    fn normalizes_nfd_and_rejects_traversal() {
        // macOS NFD decomposed "café" (e + combining acute U+0301) -> NFC "café" (U+00E9)
        let nfd = "docs/cafe\u{0301}.md";
        let norm = normalize_and_validate_rel_path(nfd).unwrap();
        assert_eq!(norm, "docs/caf\u{00e9}.md");

        assert!(normalize_and_validate_rel_path("").is_err());
        assert!(normalize_and_validate_rel_path("/etc/passwd").is_err());
        assert!(normalize_and_validate_rel_path("../secret").is_err());
        assert!(normalize_and_validate_rel_path("a/../../b").is_err());
        assert!(normalize_and_validate_rel_path("a\\b").is_err());
        assert!(normalize_and_validate_rel_path("a\0b").is_err());
        assert!(normalize_and_validate_rel_path("C:/Windows").is_err());
    }

    #[test]
    fn covers_all_eleven_bidirectional_diff_cases() {
        let base: HashMap<_, _> = [
            f("1-same.txt", "h1", 10, 100),
            f("2-conv-edit.txt", "old", 10, 100),
            f("2-conv-del.txt", "old", 10, 100),
            f("5-local-mod.txt", "h5", 10, 100),
            f("6-remote-mod.txt", "h6", 10, 100),
            f("7-local-del.txt", "h7", 10, 100),
            f("8-remote-del.txt", "h8", 10, 100),
            f("9-conflict.txt", "h9", 10, 100),
            f("10-del-mod.txt", "h10", 10, 100),
            f("11-mod-del.txt", "h11", 10, 100),
        ]
        .into();

        let local: HashMap<_, _> = [
            f("1-same.txt", "h1", 10, 100),
            f("2-conv-edit.txt", "same-new", 12, 200),
            f("3-local-add.txt", "h3", 15, 200),
            f("5-local-mod.txt", "h5-new", 11, 200),
            f("6-remote-mod.txt", "h6", 10, 100),
            f("8-remote-del.txt", "h8", 10, 100),
            f("9-conflict.txt", "h9-L", 13, 200),
            f("11-mod-del.txt", "h11-L", 14, 200),
        ]
        .into();

        let remote: HashMap<_, _> = [
            f("1-same.txt", "h1", 10, 100),
            f("2-conv-edit.txt", "same-new", 12, 205),
            f("4-remote-add.txt", "h4", 20, 200),
            f("5-local-mod.txt", "h5", 10, 100),
            f("6-remote-mod.txt", "h6-new", 16, 200),
            f("7-local-del.txt", "h7", 10, 100),
            f("9-conflict.txt", "h9-R", 17, 210),
            f("10-del-mod.txt", "h10-R", 18, 220),
        ]
        .into();

        let plan = compute_sync_plan("f1", "Notes", "bidirectional", &base, &local, &remote, 20, 0.5);
        assert!(!plan.preview.is_initial_sync);
        assert_eq!(plan.preview.uploads, 3); // 3, 5, 11
        assert_eq!(plan.preview.downloads, 3); // 4, 6, 10
        assert_eq!(plan.preview.deletes_remote, 1); // 7
        assert_eq!(plan.preview.deletes_local, 1); // 8
        assert_eq!(plan.preview.conflicts, 1); // 9
        assert_eq!(plan.preview.converged, 2); // 2-conv-edit, 2-conv-del
        assert!(!plan.preview.mass_delete_triggered);
    }

    #[test]
    fn folds_renames_into_zero_transfer_moves() {
        let base: HashMap<_, _> = [f("old.bin", "same-sha", 5000, 100)].into();
        let local: HashMap<_, _> = [f("sub/renamed.bin", "same-sha", 5000, 100)].into();
        let remote: HashMap<_, _> = [f("old.bin", "same-sha", 5000, 100)].into();

        let plan = compute_sync_plan("f1", "Docs", "bidirectional", &base, &local, &remote, 20, 0.5);
        assert_eq!(plan.preview.moves, 1);
        assert_eq!(plan.preview.uploads, 0);
        assert_eq!(plan.preview.deletes_remote, 0);
        assert_eq!(plan.preview.transfer_bytes, 0);
    }

    #[test]
    fn triggers_mass_delete_guard() {
        let mut base = HashMap::new();
        let mut remote = HashMap::new();
        for i in 0..25 {
            let (k, v) = f(&format!("f{i}.txt"), &format!("sha{i}"), 10, 100);
            base.insert(k.clone(), v.clone());
            remote.insert(k, v);
        }
        let local = HashMap::new(); // e.g. empty unmounted folder
        let plan = compute_sync_plan("f1", "Work", "bidirectional", &base, &local, &remote, 20, 0.5);
        assert!(plan.preview.mass_delete_triggered);
        assert_eq!(plan.preview.deletes_remote, 25);
    }

    #[test]
    fn ignore_matcher_matches_defaults_and_dev_dirs() {
        let m = compile_ignore_matcher(None, &["node_modules/".to_string(), "*.log".to_string()]);
        assert!(m.is_match(".DS_Store"));
        assert!(m.is_match("sub/.DS_Store"));
        assert!(m.is_match("doc.sync-conflict-20261205-201500-mac.md"));
        assert!(m.is_match("node_modules"));
        assert!(m.is_match("web/node_modules/pkg/index.js"));
        assert!(m.is_match("debug.log"));
        assert!(m.is_match(".doraemonignore"));
        assert!(m.is_match("sub/.doraemonignore"));
        assert!(is_protected_ignore_file(".DoraemonIgnore"));
        assert!(is_protected_ignore_file("nested/.DORAEMONIGNORE"));
        assert!(!is_protected_ignore_file("notes/readme.md"));
        assert!(!m.is_match("notes/readme.md"));
    }

    #[test]
    fn ignore_file_rejects_symlink_oversize_and_caps_lines() {
        let dir = std::env::temp_dir().join(format!("doraemon-ign-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        // > 64 KiB file is ignored safely.
        let big = format!("*.big\n{}", "#".repeat(65 * 1024));
        fs::write(dir.join(".doraemonignore"), big).unwrap();
        assert!(!compile_ignore_matcher(Some(&dir), &[]).is_match("a.big"));

        // > 2,000 lines only applies the first 2,000 lines.
        let mut many = String::new();
        for i in 0..2_005 {
            many.push_str(&format!("p{i}.ign\n"));
        }
        fs::write(dir.join(".doraemonignore"), many).unwrap();
        let m_many = compile_ignore_matcher(Some(&dir), &[]);
        assert!(m_many.is_match("p0.ign"));
        assert!(m_many.is_match("p1999.ign"));
        assert!(!m_many.is_match("p2004.ign"));

        #[cfg(unix)]
        {
            let target = dir.join("real_ignore");
            fs::write(&target, "*.sym\n").unwrap();
            let _ = fs::remove_file(dir.join(".doraemonignore"));
            std::os::unix::fs::symlink(&target, dir.join(".doraemonignore")).unwrap();
            assert!(!compile_ignore_matcher(Some(&dir), &[]).is_match("x.sym"));
        }

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn conflict_filename_inserts_before_extension() {
        let p = make_conflict_rel_path("notes/plan.md", "MacBook Pro!", 1_700_000_000_000);
        assert!(p.starts_with("notes/plan.sync-conflict-"));
        assert!(p.ends_with("-MacBook-Pro.md"));
    }

    #[cfg(unix)]
    #[test]
    fn resolve_safe_path_rejects_symlink_escape() {
        let tmp = std::env::temp_dir().join(format!("doraemon-symtest-{}", uuid::Uuid::new_v4()));
        let outside = std::env::temp_dir().join(format!("doraemon-outside-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&tmp).unwrap();
        fs::create_dir_all(&outside).unwrap();
        fs::write(outside.join("secret.txt"), "nope").unwrap();
        std::os::unix::fs::symlink(&outside, tmp.join("link")).unwrap();

        assert!(resolve_safe_path(&tmp, "link/secret.txt").is_err());
        assert!(resolve_safe_path(&tmp, "safe/new.txt").is_ok());

        let _ = fs::remove_dir_all(&tmp);
        let _ = fs::remove_dir_all(&outside);
    }

    #[test]
    fn case_fold_collision_produces_conflict_instead_of_destructive_move() {
        // Offline rename `a.txt -> B.txt` on local while remote creates distinct `b.txt`.
        let base: HashMap<_, _> = [f("a.txt", "sha-a", 12, 100)].into();
        let local: HashMap<_, _> = [f("B.txt", "sha-a", 12, 100)].into();
        let remote: HashMap<_, _> = [
            f("a.txt", "sha-a", 12, 100),
            f("b.txt", "sha-b", 20, 200),
        ]
        .into();

        let plan = compute_sync_plan("f1", "Docs", "bidirectional", &base, &local, &remote, 20, 0.5);
        assert_eq!(plan.preview.moves, 0);
        assert_eq!(plan.preview.uploads, 0);
        assert_eq!(plan.preview.downloads, 0);
        assert_eq!(plan.preview.conflicts, 1);
        assert!(plan.ops.iter().any(|op| matches!(
            op,
            SyncOp::Conflict { local, remote, .. }
                if local.rel_path == "B.txt" && remote.rel_path == "b.txt"
        )));
    }

    #[test]
    fn pure_case_only_rename_folds_including_zero_byte_files() {
        let empty_sha = "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
        let base: HashMap<_, _> = [
            f("foo.txt", "sha-foo", 10, 100),
            f("zero.txt", empty_sha, 0, 100),
            f("remote.txt", empty_sha, 0, 100),
        ]
        .into();
        let local: HashMap<_, _> = [
            f("FOO.txt", "sha-foo", 10, 100),
            f("ZERO.txt", empty_sha, 0, 100),
            f("remote.txt", empty_sha, 0, 100),
        ]
        .into();
        let remote: HashMap<_, _> = [
            f("foo.txt", "sha-foo", 10, 100),
            f("zero.txt", empty_sha, 0, 100),
            f("REMOTE.txt", empty_sha, 0, 100),
        ]
        .into();

        let plan = compute_sync_plan("f1", "Docs", "bidirectional", &base, &local, &remote, 20, 0.5);
        assert_eq!(plan.preview.conflicts, 0);
        assert_eq!(plan.preview.moves, 3);
        assert_eq!(plan.preview.uploads, 0);
        assert_eq!(plan.preview.downloads, 0);
        assert_eq!(plan.preview.deletes_remote, 0);
        assert_eq!(plan.preview.deletes_local, 0);
    }

    #[test]
    fn two_stage_case_rename_preserves_non_empty_and_zero_byte_files() {
        let dir = std::env::temp_dir().join(format!("doraemon-case-test-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(&dir).unwrap();

        let src1 = dir.join("foo.txt");
        let dst1 = dir.join("FOO.txt");
        fs::write(&src1, b"important payload").unwrap();
        two_stage_case_rename(&src1, &dst1).unwrap();
        assert_eq!(fs::read(&dst1).unwrap(), b"important payload");

        let src0 = dir.join("empty.txt");
        let dst0 = dir.join("EMPTY.txt");
        fs::write(&src0, b"").unwrap();
        two_stage_case_rename(&src0, &dst0).unwrap();
        assert_eq!(fs::read(&dst0).unwrap(), b"");

        let names: HashSet<String> = fs::read_dir(&dir)
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        assert!(names.contains("FOO.txt"));
        assert!(names.contains("EMPTY.txt"));
        assert!(!names.contains("foo.txt"));
        assert!(!names.contains("empty.txt"));

        let _ = fs::remove_dir_all(&dir);
    }

    #[test]
    fn strip_sync_conflict_suffix_parses_valid_and_rejects_malformed() {
        assert_eq!(
            strip_sync_conflict_suffix("notes/plan.sync-conflict-20261205-201500-MacBook.md")
                .as_deref(),
            Some("notes/plan.md")
        );
        assert_eq!(
            strip_sync_conflict_suffix("README.sync-conflict-20261205-201500-peer").as_deref(),
            Some("README")
        );
        assert!(strip_sync_conflict_suffix(".sync-conflict-20261205-201500-peer.txt").is_none());
        assert!(
            strip_sync_conflict_suffix(
                "a.sync-conflict-20261205-201500-m.sync-conflict-20261205-201500-m.txt"
            )
            .is_none()
        );
    }

    #[test]
    fn case_rename_with_edit_orders_write_before_delete_with_base_sha() {
        let base: HashMap<_, _> = [
            f("Report.txt", "sha-old-r", 10, 100),
            f("Notes.txt", "sha-old-n", 10, 100),
        ]
        .into();
        let local: HashMap<_, _> = [
            f("report.txt", "sha-new-r", 12, 200),
            f("Notes.txt", "sha-old-n", 10, 100),
        ]
        .into();
        let remote: HashMap<_, _> = [
            f("Report.txt", "sha-old-r", 10, 100),
            f("notes.txt", "sha-new-n", 14, 200),
        ]
        .into();

        let plan = compute_sync_plan("f1", "Docs", "bidirectional", &base, &local, &remote, 20, 0.5);
        let up_idx = plan
            .ops
            .iter()
            .position(|op| matches!(
                op,
                SyncOp::Upload { rel_path, remote_base_sha, .. }
                    if rel_path == "report.txt" && remote_base_sha.as_deref() == Some("sha-old-r")
            ))
            .expect("upload report.txt should carry Report.txt base sha");
        let del_r_idx = plan
            .ops
            .iter()
            .position(|op| matches!(op, SyncOp::DeleteRemote { rel_path, .. } if rel_path == "Report.txt"))
            .expect("delete remote Report.txt expected");
        assert!(up_idx < del_r_idx, "upload must precede case-alias remote delete");

        let dl_idx = plan
            .ops
            .iter()
            .position(|op| matches!(
                op,
                SyncOp::Download { rel_path, local_base_sha, .. }
                    if rel_path == "notes.txt" && local_base_sha.as_deref() == Some("sha-old-n")
            ))
            .expect("download notes.txt should carry Notes.txt base sha");
        let del_l_idx = plan
            .ops
            .iter()
            .position(|op| matches!(op, SyncOp::DeleteLocal { rel_path, .. } if rel_path == "Notes.txt"))
            .expect("delete local Notes.txt expected");
        assert!(dl_idx < del_l_idx, "download must precede case-alias local delete");
    }

    #[test]
    fn has_exact_case_entry_distinguishes_case_aliases_and_matches_nfd() {
        let dir = std::env::temp_dir().join(format!("doraemon-exact-case-{}", uuid::Uuid::new_v4()));
        fs::create_dir_all(dir.join("sub")).unwrap();
        fs::write(dir.join("sub/report.txt"), b"v2").unwrap();
        fs::write(dir.join("cafe\u{0301}.md"), b"nfd").unwrap();

        assert!(has_exact_case_entry(&dir, "sub/report.txt"));
        assert!(!has_exact_case_entry(&dir, "sub/Report.txt"));
        assert!(!has_exact_case_entry(&dir, "Sub/report.txt"));
        assert!(has_exact_case_entry(&dir, "caf\u{00e9}.md"));

        let _ = fs::remove_dir_all(&dir);
    }
}
