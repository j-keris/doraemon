use crate::db::Database;
use crate::models::SyncTrashItem;
use crate::sync::diff::resolve_safe_path;
use rusqlite::params;
#[cfg(unix)]
use std::collections::HashMap;
use std::fs;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;
#[cfg(unix)]
use std::process::Command;
#[cfg(unix)]
use std::sync::{Mutex, OnceLock};
#[cfg(unix)]
use std::time::{Duration, Instant};

#[cfg(unix)]
const DISK_FREE_CACHE_TTL: Duration = Duration::from_secs(5);
#[cfg(unix)]
static DISK_FREE_CACHE: OnceLock<Mutex<HashMap<PathBuf, (Instant, Option<u64>)>>> =
    OnceLock::new();

/// Move an existing local file into `$APPDATA/sync_trash/<folder_id>/<YYYY-MM-DD>/` before delete/overwrite.
pub fn move_to_trash(
    db: &Database,
    folder_id: &str,
    folder_name: &str,
    rel_path: &str,
    source_abs: &Path,
    reason: &str,
) -> Result<Option<SyncTrashItem>, String> {
    let meta = match fs::symlink_metadata(source_abs) {
        Ok(m) => m,
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => return Ok(None),
        Err(e) => return Err(format!("读取待备份文件失败: {e}")),
    };
    if !meta.is_file() {
        return Ok(None);
    }

    let now_ms = chrono::Utc::now().timestamp_millis();
    let day = chrono::Local::now().format("%Y-%m-%d").to_string();
    let safe_folder: String = folder_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let dest_dir = db.sync_trash_dir.join(safe_folder).join(day);
    fs::create_dir_all(&dest_dir).map_err(|e| format!("创建同步回收站目录失败: {e}"))?;

    let id = uuid::Uuid::new_v4().to_string();
    let base_name = source_abs
        .file_name()
        .and_then(|s| s.to_str())
        .unwrap_or("file");
    let dest_abs = dest_dir.join(format!("{}-{base_name}", &id[..8]));
    let size = meta.len();

    if fs::rename(source_abs, &dest_abs).is_err() {
        // Cross-volume EXDEV fallback: copy then remove.
        fs::copy(source_abs, &dest_abs).map_err(|e| format!("备份文件到回收站失败: {e}"))?;
        fs::remove_file(source_abs).map_err(|e| format!("移除原文件失败: {e}"))?;
    }

    let trash_path = dest_abs.to_string_lossy().to_string();
    let insert_res: Result<(), String> = (|| {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        conn.execute(
            "INSERT INTO sync_trash (id, folder_id, folder_name, rel_path, trash_path, size, deleted_at, reason)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![
                id,
                folder_id,
                folder_name,
                rel_path,
                trash_path,
                size as i64,
                now_ms,
                reason
            ],
        )
        .map_err(|e| format!("写入回收站记录失败: {e}"))?;
        Ok(())
    })();
    if let Err(err) = insert_res {
        if fs::rename(&dest_abs, source_abs).is_err() && fs::copy(&dest_abs, source_abs).is_ok() {
            let _ = fs::remove_file(&dest_abs);
        }
        return Err(err);
    }

    Ok(Some(SyncTrashItem {
        id,
        folder_id: folder_id.to_string(),
        folder_name: folder_name.to_string(),
        rel_path: rel_path.to_string(),
        trash_path,
        size,
        deleted_at: now_ms,
        reason: reason.to_string(),
    }))
}

pub fn restore_trash_item(db: &Database, trash_id: &str) -> Result<String, String> {
    let (item, local_root): (SyncTrashItem, String) = {
        let conn = db.read_conn()?;
        let item = conn
            .query_row(
                "SELECT id, folder_id, folder_name, rel_path, trash_path, size, deleted_at, reason
                 FROM sync_trash WHERE id = ?1",
                params![trash_id],
                |r| {
                    Ok(SyncTrashItem {
                        id: r.get(0)?,
                        folder_id: r.get(1)?,
                        folder_name: r.get(2)?,
                        rel_path: r.get(3)?,
                        trash_path: r.get(4)?,
                        size: r.get::<_, i64>(5)?.max(0) as u64,
                        deleted_at: r.get(6)?,
                        reason: r.get(7)?,
                    })
                },
            )
            .map_err(|_| "未找到对应的回收站文件记录".to_string())?;

        let root: String = conn
            .query_row(
                "SELECT local_path FROM sync_folders WHERE id = ?1",
                params![item.folder_id],
                |r| r.get(0),
            )
            .map_err(|_| "原同步目录配置已删除，请在访达中手动取出备份文件".to_string())?;
        (item, root)
    };

    let src = Path::new(&item.trash_path);
    if !src.exists() {
        return Err("回收站备份文件已不存在".to_string());
    }
    let dst = resolve_safe_path(Path::new(&local_root), &item.rel_path)?;
    if let Some(parent) = dst.parent() {
        fs::create_dir_all(parent).map_err(|e| format!("创建目标父目录失败: {e}"))?;
    }
    if dst.exists() {
        let _ = move_to_trash(
            db,
            &item.folder_id,
            &item.folder_name,
            &item.rel_path,
            &dst,
            "restore_backup",
        )?;
    }
    if fs::rename(src, &dst).is_err() {
        fs::copy(src, &dst).map_err(|e| format!("恢复文件失败: {e}"))?;
        let _ = fs::remove_file(src);
    }

    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute("DELETE FROM sync_trash WHERE id = ?1", params![trash_id]);
    }
    Ok(dst.to_string_lossy().to_string())
}

pub fn prune_trash(db: &Database, retention_days: u32, max_mb: u32) -> u32 {
    let cutoff = chrono::Utc::now().timestamp_millis()
        - (retention_days.max(1) as i64) * 86_400_000;
    let max_bytes = (max_mb.max(1) as u64) * 1024 * 1024;

    // 1. Read candidate rows using the WAL reader pool and immediately release the DB lock.
    let rows: Vec<(String, String, u64, i64)> = {
        let Ok(conn) = db.read_conn() else {
            return 0;
        };
        let Ok(mut stmt) = conn.prepare(
            "SELECT id, trash_path, size, deleted_at FROM sync_trash ORDER BY deleted_at DESC",
        ) else {
            return 0;
        };
        stmt.query_map([], |r| {
            Ok((
                r.get(0)?,
                r.get(1)?,
                r.get::<_, i64>(2)?.max(0) as u64,
                r.get(3)?,
            ))
        })
        .ok()
        .map(|it| it.filter_map(Result::ok).collect())
        .unwrap_or_default()
    };

    // 2. Perform all filesystem stat (`exists()`) and unlink (`remove_file()`) I/O lock-free.
    let mut to_remove: Vec<String> = Vec::new();
    let mut acc_bytes = 0u64;
    for (id, path, size, deleted_at) in rows {
        let expired = deleted_at < cutoff;
        let missing = !Path::new(&path).exists();
        let over_quota = !expired && !missing && acc_bytes.saturating_add(size) > max_bytes;
        if expired || missing || over_quota {
            if !missing {
                let _ = fs::remove_file(&path);
            }
            to_remove.push(id);
        } else {
            acc_bytes = acc_bytes.saturating_add(size);
        }
    }

    if to_remove.is_empty() {
        return 0;
    }

    // 3. Batch-delete removed rows in a single short SQLite transaction.
    if let Ok(mut conn) = db.conn.lock() {
        if let Ok(tx) = conn.transaction() {
            if let Ok(mut del_stmt) = tx.prepare("DELETE FROM sync_trash WHERE id = ?1") {
                for id in &to_remove {
                    let _ = del_stmt.execute(params![id]);
                }
            }
            let _ = tx.commit();
        }
    }
    to_remove.len() as u32
}

pub fn purge_trash(db: &Database, folder_id: Option<&str>) -> Result<u32, String> {
    let rows: Vec<(String, String)> = {
        let conn = db.read_conn()?;
        match folder_id {
            Some(fid) => {
                let mut stmt = conn
                    .prepare("SELECT id, trash_path FROM sync_trash WHERE folder_id = ?1")
                    .map_err(|e| e.to_string())?;
                let collected = stmt
                    .query_map(params![fid], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(|e| e.to_string())?
                    .filter_map(Result::ok)
                    .collect();
                collected
            }
            None => {
                let mut stmt = conn
                    .prepare("SELECT id, trash_path FROM sync_trash")
                    .map_err(|e| e.to_string())?;
                let collected = stmt
                    .query_map([], |r| Ok((r.get(0)?, r.get(1)?)))
                    .map_err(|e| e.to_string())?
                    .filter_map(Result::ok)
                    .collect();
                collected
            }
        }
    };
    let count = rows.len() as u32;
    for (_, path) in &rows {
        let _ = fs::remove_file(path);
    }
    if !rows.is_empty() {
        let mut conn = db.conn.lock().map_err(|e| e.to_string())?;
        let tx = conn.transaction().map_err(|e| e.to_string())?;
        {
            let mut del_stmt = tx
                .prepare("DELETE FROM sync_trash WHERE id = ?1")
                .map_err(|e| e.to_string())?;
            for (id, _) in &rows {
                let _ = del_stmt.execute(params![id]);
            }
        }
        tx.commit().map_err(|e| e.to_string())?;
    }
    Ok(count)
}

#[cfg(unix)]
fn probe_disk_free_bytes_uncached(dir: &Path) -> Option<u64> {
    let out = Command::new("/bin/df").args(["-Pk"]).arg(dir).output().ok()?;
    if !out.status.success() {
        return None;
    }
    let stdout = String::from_utf8_lossy(&out.stdout);
    let line = stdout.lines().nth(1)?;
    let cols: Vec<&str> = line.split_whitespace().collect();
    // macOS & POSIX `df -k`: Filesystem 1024-blocks Used Available Capacity ...
    let avail_kb: u64 = cols.get(3)?.parse().ok()?;
    Some(avail_kb.saturating_mul(1024))
}

/// Best-effort free disk space probe via `df -Pk` with a 5-second per-path TTL cache
/// to avoid spawning `/bin/df` on every chunk or small file upload.
pub fn check_disk_free_bytes(dir: &Path) -> Option<u64> {
    #[cfg(unix)]
    {
        let key = dir.to_path_buf();
        let cache = DISK_FREE_CACHE.get_or_init(|| Mutex::new(HashMap::new()));
        if let Ok(guard) = cache.lock() {
            if let Some((checked_at, val)) = guard.get(&key) {
                if checked_at.elapsed() < DISK_FREE_CACHE_TTL {
                    return *val;
                }
            }
        }
        let fresh = probe_disk_free_bytes_uncached(dir);
        if let Ok(mut guard) = cache.lock() {
            let now = Instant::now();
            guard.retain(|_, (ts, _)| now.saturating_duration_since(*ts) < DISK_FREE_CACHE_TTL);
            if guard.len() >= 64 {
                guard.clear();
            }
            guard.insert(key, (now, fresh));
        }
        fresh
    }
    #[cfg(not(unix))]
    {
        let _ = dir;
        None
    }
}

pub fn ensure_disk_space(dir: &Path, required_bytes: u64) -> Result<(), String> {
    const HEADROOM_BYTES: u64 = 100 * 1024 * 1024; // 100 MiB safety margin
    const FRESH_PROBE_THRESHOLD: u64 = 64 * 1024 * 1024;
    let need = required_bytes.saturating_add(HEADROOM_BYTES);
    let avail = if required_bytes >= FRESH_PROBE_THRESHOLD {
        #[cfg(unix)]
        {
            probe_disk_free_bytes_uncached(dir)
        }
        #[cfg(not(unix))]
        {
            check_disk_free_bytes(dir)
        }
    } else {
        check_disk_free_bytes(dir)
    };
    if let Some(avail) = avail {
        if avail < need {
            return Err(format!(
                "磁盘剩余空间不足（可用 {:.1} MB，需要至少 {:.1} MB）",
                avail as f64 / 1_048_576.0,
                need as f64 / 1_048_576.0
            ));
        }
    }
    Ok(())
}
