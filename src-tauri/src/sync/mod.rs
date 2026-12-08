pub mod diff;
pub mod server;
pub mod tailscale;
pub mod trash;

use crate::db::{AppState, Database};
use crate::models::{
    RemoteFolderOffer, SyncConflictDiffPayload, SyncConflictItem, SyncFolder, SyncFolderInput,
    SyncLogItem, SyncOverviewStatus, SyncPairingCode, SyncPeer, SyncPeerPingResult,
    SyncPlanPreview, SyncProgressEvent, SyncRunResult, SyncTrashItem, TailscaleStatus,
};
use crate::sync::diff::{
    compile_ignore_matcher, compute_file_sha256, compute_sync_plan, has_exact_case_entry,
    is_protected_ignore_file, is_same_file_identity, make_conflict_rel_path, metadata_mtime_ms,
    move_distinct_file, normalize_and_validate_rel_path, resolve_safe_path,
    scan_local_folder_cancellable, set_file_mtime_and_exec, strip_sync_conflict_suffix,
    two_stage_case_rename, FileEntry, SyncOp,
};
use crate::sync::server::{
    atomic_install_file, build_router, generate_pairing_code, install_file_exact_case, AckEntry,
    AckRequest, CopyByHashRequest, InitUploadRequest, InitUploadResponse, LockRequest,
    LockResponse, PairRequest, PairResponse, PingResponse, RemoteFolderDto, ServerContext,
    SnapshotResponse, MAX_HTTP_CHUNK_BYTES, SYNC_SESSION_HEADER,
};
use crate::sync::tailscale::{
    normalize_and_validate_tailnet_address, pick_preferred_tailscale_ip, query_tailscale_status,
};
use crate::sync::trash::{ensure_disk_space, move_to_trash, prune_trash};
use notify::{EventKind, RecommendedWatcher, RecursiveMode, Watcher};
use reqwest::Client;
use rusqlite::params;
use std::collections::hash_map::DefaultHasher;
use std::collections::{HashMap, HashSet};
use std::fs::{self, File, OpenOptions};
use std::hash::{Hash, Hasher};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::{IpAddr, SocketAddr};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant};
use tauri::{AppHandle, Emitter, Manager};

pub const CHUNK_SIZE: usize = 4 * 1024 * 1024; // 4 MiB chunk size
const ECHO_SUPPRESS_TTL_MS: i64 = 3_500;
const PAIR_CODE_TTL_MS: i64 = 5 * 60_000;
const WATCH_DEBOUNCE_MS: u64 = 1_500;
const MAX_DIFF_TEXT_BYTES: usize = 512 * 1024;
const MAX_ERROR_BODY_BYTES: usize = 16 * 1024;
const MAX_JSON_RESPONSE_BYTES: usize = 8 * 1024 * 1024;
const MAX_SNAPSHOT_RESPONSE_BYTES: usize = 64 * 1024 * 1024;
const MAX_CASE_CONFLICTS_CACHE: usize = 2_000;
const HTTP_IO_CONCURRENCY: usize = 12;
const FOLDER_SYNC_CONCURRENCY: usize = 2;
const SYNC_LOG_PRUNE_INTERVAL: usize = 50;

static SYNC_LOG_WRITE_COUNT: AtomicUsize = AtomicUsize::new(0);

type CaseConflictKey = (String, String, String);
type CaseConflictShas = (String, String);
type PeerAuthRow = (String, String, Option<String>, String);
type IgnoreCacheEntry = (i128, u64, Arc<globset::GlobSet>);

#[derive(Debug, Clone)]
pub struct ActivePairing {
    pub code: String,
    pub expires_at: i64,
    pub attempts: u32,
}

#[derive(Debug, Clone)]
pub struct FolderLease {
    pub session_id: String,
    pub device_id: String,
    pub expires_at: i64,
}

#[derive(Debug, Clone)]
pub struct ActiveUpload {
    pub folder_id: String,
    pub peer_id: String,
    pub rel_path: String,
    pub total_size: u64,
    pub expected_sha256: String,
    pub mtime_ms: i64,
    pub executable: bool,
    pub base_sha256: Option<String>,
    pub skip_manifest: bool,
    pub part_path: PathBuf,
    pub updated_at: i64,
}

#[derive(Debug, Clone, Default)]
pub struct CachedTailscaleInfo {
    pub running: bool,
    pub self_node_id: Option<String>,
    pub self_ip: Option<String>,
    pub online_peer_keys: HashSet<String>,
    pub updated_at: i64,
}

#[derive(Debug, Clone)]
pub struct FolderRow {
    pub id: String,
    pub peer_id: String,
    pub name: String,
    pub local_path: String,
    pub mode: String,
    pub conflict_policy: String,
    pub ignore_patterns: Vec<String>,
    pub watch_enabled: bool,
    pub interval_secs: u64,
    pub paused: bool,
    pub last_sync_at: Option<i64>,
    pub last_status: String,
    pub last_error: Option<String>,
    pub created_at: i64,
}

#[derive(Debug, Clone)]
pub struct PeerRow {
    pub id: String,
    pub name: String,
    pub tailscale_node_id: Option<String>,
    pub address: String,
    pub port: u16,
    pub shared_token: String,
    pub last_seen_at: Option<i64>,
    pub created_at: i64,
}

pub struct SyncRuntime {
    pub server_lifecycle_lock: tokio::sync::Mutex<()>,
    pub server_shutdown: Mutex<Option<tokio::sync::oneshot::Sender<()>>>,
    pub server_bind_addr: Mutex<Option<String>>,
    pub server_error: Mutex<Option<String>>,
    pub pairing: Mutex<Option<ActivePairing>>,
    pub locks: Mutex<HashMap<String, FolderLease>>,
    pub uploads: Mutex<HashMap<String, ActiveUpload>>,
    pub active_syncs: Mutex<HashMap<String, Arc<AtomicBool>>>,
    pub echo_suppress: Mutex<HashMap<(String, String), (String, i64)>>,
    pub case_conflicts: Mutex<HashMap<CaseConflictKey, CaseConflictShas>>,
    pub debounce_deadlines: Mutex<HashMap<String, Instant>>,
    pub dirty_while_syncing: Mutex<HashSet<String>>,
    pub folder_sync_sem: Arc<tokio::sync::Semaphore>,
    pub http_io_sem: Arc<tokio::sync::Semaphore>,
    pub peer_auth_cache: Mutex<Option<(Instant, Vec<PeerAuthRow>)>>,
    pub peer_last_seen_flushed: Mutex<HashMap<String, i64>>,
    pub ignore_cache: Mutex<HashMap<String, IgnoreCacheEntry>>,
    pub watchers: Mutex<Vec<RecommendedWatcher>>,
    pub cached_tailscale: Mutex<Option<CachedTailscaleInfo>>,
    pub scheduler_stop: Arc<AtomicBool>,
}

fn ignore_file_mtime_nanos(root: &Path) -> i128 {
    fs::metadata(root.join(".doraemonignore"))
        .ok()
        .and_then(|m| m.modified().ok())
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|d| d.as_nanos() as i128)
        .unwrap_or(-1)
}

fn hash_ignore_key(root: &Path, extra_patterns: &[String]) -> u64 {
    let mut hasher = DefaultHasher::new();
    root.hash(&mut hasher);
    extra_patterns.hash(&mut hasher);
    hasher.finish()
}

impl SyncRuntime {
    pub fn new() -> Self {
        Self {
            server_lifecycle_lock: tokio::sync::Mutex::new(()),
            server_shutdown: Mutex::new(None),
            server_bind_addr: Mutex::new(None),
            server_error: Mutex::new(None),
            pairing: Mutex::new(None),
            locks: Mutex::new(HashMap::new()),
            uploads: Mutex::new(HashMap::new()),
            active_syncs: Mutex::new(HashMap::new()),
            echo_suppress: Mutex::new(HashMap::new()),
            case_conflicts: Mutex::new(HashMap::new()),
            debounce_deadlines: Mutex::new(HashMap::new()),
            dirty_while_syncing: Mutex::new(HashSet::new()),
            folder_sync_sem: Arc::new(tokio::sync::Semaphore::new(FOLDER_SYNC_CONCURRENCY)),
            http_io_sem: Arc::new(tokio::sync::Semaphore::new(HTTP_IO_CONCURRENCY)),
            peer_auth_cache: Mutex::new(None),
            peer_last_seen_flushed: Mutex::new(HashMap::new()),
            ignore_cache: Mutex::new(HashMap::new()),
            watchers: Mutex::new(Vec::new()),
            cached_tailscale: Mutex::new(None),
            scheduler_stop: Arc::new(AtomicBool::new(false)),
        }
    }

    pub fn get_or_compile_ignore_matcher(
        &self,
        folder_id: &str,
        root: &Path,
        extra_patterns: &[String],
    ) -> Arc<globset::GlobSet> {
        let mtime_nanos = ignore_file_mtime_nanos(root);
        let patterns_hash = hash_ignore_key(root, extra_patterns);
        if let Ok(cache) = self.ignore_cache.lock() {
            if let Some((cached_mtime, cached_hash, matcher)) = cache.get(folder_id) {
                if *cached_mtime == mtime_nanos && *cached_hash == patterns_hash {
                    return Arc::clone(matcher);
                }
            }
        }
        let compiled = Arc::new(compile_ignore_matcher(Some(root), extra_patterns));
        if let Ok(mut cache) = self.ignore_cache.lock() {
            cache.insert(
                folder_id.to_string(),
                (mtime_nanos, patterns_hash, Arc::clone(&compiled)),
            );
        }
        compiled
    }

    pub fn invalidate_ignore_cache(&self, folder_id: &str) {
        if let Ok(mut cache) = self.ignore_cache.lock() {
            cache.remove(folder_id);
        }
    }

    pub fn invalidate_peer_auth_cache(&self) {
        if let Ok(mut cache) = self.peer_auth_cache.lock() {
            *cache = None;
        }
    }

    pub fn record_case_conflict(
        &self,
        folder_id: String,
        local_path: String,
        remote_path: String,
        local_sha: String,
        remote_sha: String,
    ) {
        if let Ok(mut seen) = self.case_conflicts.lock() {
            let key = (folder_id, local_path, remote_path);
            if !seen.contains_key(&key) && seen.len() >= MAX_CASE_CONFLICTS_CACHE {
                let to_drop: Vec<CaseConflictKey> = seen.keys().take(256).cloned().collect();
                for k in to_drop {
                    seen.remove(&k);
                }
            }
            seen.insert(key, (local_sha, remote_sha));
        }
    }

    pub fn clear_case_conflicts_for_folder(&self, folder_id: &str) {
        if let Ok(mut seen) = self.case_conflicts.lock() {
            seen.retain(|(fid, _, _), _| fid != folder_id);
        }
    }

    pub fn clear_case_conflicts_for_path(&self, folder_id: &str, rel_path: &str) {
        if let Ok(mut seen) = self.case_conflicts.lock() {
            seen.retain(|(fid, local, remote), _| {
                !(fid == folder_id && (local == rel_path || remote == rel_path))
            });
        }
    }

    pub fn suppress_echo(&self, folder_id: &str, rel_path: &str, sha256: &str) {
        let now = chrono::Utc::now().timestamp_millis();
        if let Ok(mut map) = self.echo_suppress.lock() {
            map.retain(|_, (_, exp)| *exp > now);
            map.insert(
                (folder_id.to_string(), rel_path.to_string()),
                (sha256.to_string(), now + ECHO_SUPPRESS_TTL_MS),
            );
        }
    }

    pub fn is_echo_suppressed(&self, folder_id: &str, rel_path: &str) -> bool {
        let now = chrono::Utc::now().timestamp_millis();
        let Ok(mut map) = self.echo_suppress.lock() else {
            return false;
        };
        if let Some((_, exp)) = map.get(&(folder_id.to_string(), rel_path.to_string())) {
            if *exp > now {
                return true;
            }
        }
        map.remove(&(folder_id.to_string(), rel_path.to_string()));
        false
    }

    pub fn stop_server(&self) {
        if let Ok(mut tx) = self.server_shutdown.lock() {
            if let Some(sender) = tx.take() {
                let _ = sender.send(());
            }
        }
        if let Ok(mut addr) = self.server_bind_addr.lock() {
            *addr = None;
        }
    }

    pub fn cancel_all_syncs(&self) {
        if let Ok(map) = self.active_syncs.lock() {
            for flag in map.values() {
                flag.store(true, Ordering::SeqCst);
            }
        }
    }

    pub fn shutdown(&self) {
        self.scheduler_stop.store(true, Ordering::SeqCst);
        self.cancel_all_syncs();
        if let Ok(mut d) = self.debounce_deadlines.lock() {
            d.clear();
        }
        if let Ok(mut dirty) = self.dirty_while_syncing.lock() {
            dirty.clear();
        }
        if let Ok(mut w) = self.watchers.lock() {
            w.clear();
        }
        self.stop_server();
    }
}

impl Default for SyncRuntime {
    fn default() -> Self {
        Self::new()
    }
}

// ── SQLite helpers ──────────────────────────────────────────────────────────

pub fn load_peer_row(db: &Database, peer_id: &str) -> Result<PeerRow, String> {
    let conn = db.read_conn()?;
    conn.query_row(
        "SELECT id, name, tailscale_node_id, address, port, shared_token, last_seen_at, created_at
         FROM sync_peers WHERE id = ?1",
        params![peer_id],
        |r| {
            Ok(PeerRow {
                id: r.get(0)?,
                name: r.get(1)?,
                tailscale_node_id: r.get(2)?,
                address: r.get(3)?,
                port: r.get::<_, i64>(4)?.clamp(1, 65535) as u16,
                shared_token: r.get(5)?,
                last_seen_at: r.get(6)?,
                created_at: r.get(7)?,
            })
        },
    )
    .map_err(|_| format!("未找到配对设备: {peer_id}"))
}

pub fn load_all_peers(db: &Database) -> Result<Vec<PeerRow>, String> {
    let conn = db.read_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, tailscale_node_id, address, port, shared_token, last_seen_at, created_at
             FROM sync_peers ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], |r| {
            Ok(PeerRow {
                id: r.get(0)?,
                name: r.get(1)?,
                tailscale_node_id: r.get(2)?,
                address: r.get(3)?,
                port: r.get::<_, i64>(4)?.clamp(1, 65535) as u16,
                shared_token: r.get(5)?,
                last_seen_at: r.get(6)?,
                created_at: r.get(7)?,
            })
        })
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

pub fn load_folder_row(db: &Database, folder_id: &str) -> Result<FolderRow, String> {
    let conn = db.read_conn()?;
    conn.query_row(
        "SELECT id, peer_id, name, local_path, mode, conflict_policy, ignore_patterns,
                watch_enabled, interval_secs, paused, last_sync_at, last_status, last_error, created_at
         FROM sync_folders WHERE id = ?1",
        params![folder_id],
        row_to_folder,
    )
    .map_err(|_| format!("未找到同步目录: {folder_id}"))
}

pub fn load_all_folder_rows(db: &Database) -> Result<Vec<FolderRow>, String> {
    let conn = db.read_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT id, peer_id, name, local_path, mode, conflict_policy, ignore_patterns,
                    watch_enabled, interval_secs, paused, last_sync_at, last_status, last_error, created_at
             FROM sync_folders ORDER BY created_at DESC",
        )
        .map_err(|e| e.to_string())?;
    let rows = stmt
        .query_map([], row_to_folder)
        .map_err(|e| e.to_string())?
        .filter_map(Result::ok)
        .collect();
    Ok(rows)
}

fn row_to_folder(r: &rusqlite::Row<'_>) -> rusqlite::Result<FolderRow> {
    let raw_ig: String = r.get(6)?;
    let ignore_patterns: Vec<String> = serde_json::from_str(&raw_ig).unwrap_or_default();
    Ok(FolderRow {
        id: r.get(0)?,
        peer_id: r.get(1)?,
        name: r.get(2)?,
        local_path: r.get(3)?,
        mode: r.get(4)?,
        conflict_policy: r.get(5)?,
        ignore_patterns,
        watch_enabled: r.get::<_, i64>(7)? != 0,
        interval_secs: r.get::<_, i64>(8)?.max(0) as u64,
        paused: r.get::<_, i64>(9)? != 0,
        last_sync_at: r.get(10)?,
        last_status: r.get(11)?,
        last_error: r.get(12)?,
        created_at: r.get(13)?,
    })
}

pub fn load_manifest_map(db: &Database, folder_id: &str) -> Result<HashMap<String, FileEntry>, String> {
    let conn = db.read_conn()?;
    let mut stmt = conn
        .prepare(
            "SELECT rel_path, entry_type, size, mtime_ms, sha256, executable
             FROM sync_manifest WHERE folder_id = ?1",
        )
        .map_err(|e| e.to_string())?;
    let mut map = HashMap::new();
    let rows = stmt
        .query_map(params![folder_id], |r| {
            Ok(FileEntry {
                rel_path: r.get(0)?,
                entry_type: r.get(1)?,
                size: r.get::<_, i64>(2)?.max(0) as u64,
                mtime_ms: r.get(3)?,
                sha256: r.get(4)?,
                executable: r.get::<_, i64>(5)? != 0,
            })
        })
        .map_err(|e| e.to_string())?;
    for entry in rows.flatten() {
        map.insert(entry.rel_path.clone(), entry);
    }
    Ok(map)
}

pub fn upsert_manifest_entry(db: &Database, folder_id: &str, entry: &FileEntry) -> Result<(), String> {
    let now = chrono::Utc::now().timestamp_millis();
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "INSERT INTO sync_manifest (folder_id, rel_path, entry_type, size, mtime_ms, sha256, executable, synced_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
         ON CONFLICT(folder_id, rel_path) DO UPDATE SET
           entry_type = excluded.entry_type,
           size = excluded.size,
           mtime_ms = excluded.mtime_ms,
           sha256 = excluded.sha256,
           executable = excluded.executable,
           synced_at = excluded.synced_at",
        params![
            folder_id,
            entry.rel_path,
            entry.entry_type,
            entry.size as i64,
            entry.mtime_ms,
            entry.sha256,
            if entry.executable { 1 } else { 0 },
            now
        ],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn delete_manifest_entry(db: &Database, folder_id: &str, rel_path: &str) -> Result<(), String> {
    let conn = db.conn.lock().map_err(|e| e.to_string())?;
    conn.execute(
        "DELETE FROM sync_manifest WHERE folder_id = ?1 AND rel_path = ?2",
        params![folder_id, rel_path],
    )
    .map_err(|e| e.to_string())?;
    Ok(())
}

pub fn record_sync_log(
    db: &Database,
    folder_id: &str,
    level: &str,
    action: &str,
    rel_path: Option<&str>,
    bytes: u64,
    detail: Option<&str>,
) {
    let now = chrono::Utc::now().timestamp_millis();
    let id = uuid::Uuid::new_v4().to_string();
    let write_n = SYNC_LOG_WRITE_COUNT.fetch_add(1, Ordering::Relaxed) + 1;
    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute(
            "INSERT INTO sync_logs (id, folder_id, level, action, rel_path, bytes, detail, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
            params![id, folder_id, level, action, rel_path, bytes as i64, detail, now],
        );
        // Amortize pruning to every 50 writes and leverage `idx_sync_logs_created`.
        if write_n % SYNC_LOG_PRUNE_INTERVAL == 0 {
            let _ = conn.execute(
                "DELETE FROM sync_logs WHERE rowid IN (SELECT rowid FROM sync_logs ORDER BY created_at DESC LIMIT -1 OFFSET 1000)",
                [],
            );
        }
    }
}

fn update_folder_status(
    db: &Database,
    folder_id: &str,
    status: &str,
    error: Option<&str>,
    touch_time: bool,
) {
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(conn) = db.conn.lock() {
        if touch_time {
            let _ = conn.execute(
                "UPDATE sync_folders SET last_status = ?1, last_error = ?2, last_sync_at = ?3 WHERE id = ?4",
                params![status, error, now, folder_id],
            );
        } else {
            let _ = conn.execute(
                "UPDATE sync_folders SET last_status = ?1, last_error = ?2 WHERE id = ?3",
                params![status, error, folder_id],
            );
        }
    }
}

/// Reset any stale `last_status = 'syncing'` rows left behind by an unclean exit.
pub fn reset_stale_syncing_folders(db: &Database) -> usize {
    let Ok(conn) = db.conn.lock() else {
        return 0;
    };
    conn.execute(
        "UPDATE sync_folders
         SET last_status = 'interrupted',
             last_error = COALESCE(last_error, '上次同步因应用退出而中断')
         WHERE last_status = 'syncing'",
        [],
    )
    .unwrap_or(0)
}

fn record_conflict_row(db: &Database, folder_id: &str, rel_path: &str, conflict_path: &str) {
    let now = chrono::Utc::now().timestamp_millis();
    let id = uuid::Uuid::new_v4().to_string();
    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute(
            "INSERT OR IGNORE INTO sync_conflicts (id, folder_id, rel_path, conflict_path, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5)",
            params![id, folder_id, rel_path, conflict_path, now],
        );
    }
}

fn has_existing_case_conflict(
    db: &Database,
    runtime: &SyncRuntime,
    root: &Path,
    folder_id: &str,
    local: (&str, &FileEntry),
    remote: (&str, &str),
) -> bool {
    let (local_path, local_entry) = local;
    let (remote_path, remote_sha) = remote;
    let rows: Vec<(String, i64)> = db
        .read_conn()
        .ok()
        .and_then(|conn| {
            let mut stmt = conn
                .prepare(
                    "SELECT conflict_path, created_at FROM sync_conflicts WHERE folder_id = ?1 AND rel_path = ?2",
                )
                .ok()?;
            let list = stmt
                .query_map(params![folder_id, local_path], |r| Ok((r.get(0)?, r.get(1)?)))
                .ok()?
                .filter_map(Result::ok)
                .collect();
            Some(list)
        })
        .unwrap_or_default();
    let key = (
        folder_id.to_string(),
        local_path.to_string(),
        remote_path.to_string(),
    );
    let seen_shas = runtime
        .case_conflicts
        .lock()
        .ok()
        .and_then(|m| m.get(&key).cloned());
    for (conflict_path, created_at) in rows {
        if strip_sync_conflict_suffix(&conflict_path).as_deref() != Some(remote_path) {
            continue;
        }
        let Ok(c_abs) = resolve_safe_path(root, &conflict_path) else {
            continue;
        };
        if compute_file_sha256(&c_abs).ok().as_deref() != Some(remote_sha) {
            continue;
        }
        let local_matches = match seen_shas.as_ref() {
            Some((prev_l, prev_r)) => prev_l == &local_entry.sha256 && prev_r == remote_sha,
            None => local_entry.mtime_ms <= created_at,
        };
        if local_matches {
            return true;
        }
    }
    false
}

// ── Public query & CRUD helpers ─────────────────────────────────────────────

pub fn get_tailscale_status_full(db: &Database, runtime: &SyncRuntime) -> TailscaleStatus {
    let peers = load_all_peers(db).unwrap_or_default();
    let paired_ids: HashSet<String> = peers
        .iter()
        .filter_map(|p| p.tailscale_node_id.clone())
        .collect();
    let paired_addrs: HashSet<String> = peers.iter().map(|p| p.address.clone()).collect();

    let snap = query_tailscale_status(&paired_ids, &paired_addrs);
    let preferred_ip = pick_preferred_tailscale_ip(&snap.self_ips);

    let mut online_keys = HashSet::new();
    for p in &snap.peers {
        if p.online {
            if !p.node_id.is_empty() {
                online_keys.insert(p.node_id.clone());
            }
            for ip in &p.ips {
                online_keys.insert(ip.clone());
            }
            if !p.dns_name.is_empty() {
                online_keys.insert(p.dns_name.clone());
            }
        }
    }
    if let Ok(mut cache) = runtime.cached_tailscale.lock() {
        *cache = Some(CachedTailscaleInfo {
            running: snap.running,
            self_node_id: snap.self_node_id.clone(),
            self_ip: preferred_ip,
            online_peer_keys: online_keys,
            updated_at: chrono::Utc::now().timestamp_millis(),
        });
    }

    let server_bind_addr = runtime.server_bind_addr.lock().ok().and_then(|g| g.clone());
    let server_error = runtime.server_error.lock().ok().and_then(|g| g.clone());
    TailscaleStatus {
        installed: snap.installed,
        cli_path: snap.cli_path,
        running: snap.running,
        backend_state: snap.backend_state,
        self_node_id: snap.self_node_id,
        self_host_name: snap.self_host_name,
        self_dns_name: snap.self_dns_name,
        self_ips: snap.self_ips,
        server_listening: server_bind_addr.is_some(),
        server_bind_addr,
        server_error,
        peers: snap.peers,
        error: snap.error,
    }
}

pub fn count_conflicts_fast(db: &Database, folder_id: Option<&str>) -> u32 {
    let Ok(conn) = db.read_conn() else {
        return 0;
    };
    let count: i64 = match folder_id {
        Some(fid) => conn
            .query_row(
                "SELECT COUNT(*) FROM sync_conflicts WHERE folder_id = ?1",
                params![fid],
                |r| r.get(0),
            )
            .unwrap_or(0),
        None => conn
            .query_row("SELECT COUNT(*) FROM sync_conflicts", [], |r| r.get(0))
            .unwrap_or(0),
    };
    count.max(0) as u32
}

pub fn build_overview_status(state: &AppState) -> SyncOverviewStatus {
    let cfg = state.db.load_settings().sync;
    let peers = load_all_peers(&state.db).unwrap_or_default();
    let folders = load_all_folder_rows(&state.db).unwrap_or_default();
    let cache = state
        .sync_runtime
        .cached_tailscale
        .lock()
        .ok()
        .and_then(|g| g.clone());
    let server_listening = state
        .sync_runtime
        .server_bind_addr
        .lock()
        .map(|g| g.is_some())
        .unwrap_or(false);
    let active_sync_count = state
        .sync_runtime
        .active_syncs
        .lock()
        .map(|m| m.len() as u32)
        .unwrap_or(0);

    let online_peer_count = match &cache {
        Some(c) if c.running => peers
            .iter()
            .filter(|p| {
                p.tailscale_node_id
                    .as_deref()
                    .is_some_and(|id| c.online_peer_keys.contains(id))
                    || c.online_peer_keys.contains(&p.address)
            })
            .count() as u32,
        _ => 0,
    };

    let conflict_count = count_conflicts_fast(&state.db, None);
    let error_count = folders
        .iter()
        .filter(|f| !f.paused && matches!(f.last_status.as_str(), "error" | "guard_blocked"))
        .count() as u32;
    let last_sync_at = folders.iter().filter_map(|f| f.last_sync_at).max();
    let tailscale_running = cache.as_ref().is_some_and(|c| c.running);
    let self_ip = cache.and_then(|c| c.self_ip);

    let badge = if active_sync_count > 0 {
        "syncing"
    } else if error_count > 0 {
        "error"
    } else if conflict_count > 0 {
        "conflict"
    } else if cfg.enabled && !tailscale_running {
        "offline"
    } else {
        "idle"
    };

    SyncOverviewStatus {
        enabled: cfg.enabled,
        server_listening,
        tailscale_running,
        self_ip,
        peer_count: peers.len() as u32,
        online_peer_count,
        folder_count: folders.len() as u32,
        active_sync_count,
        conflict_count,
        error_count,
        last_sync_at,
        badge: badge.to_string(),
    }
}

pub fn refresh_sync_tray_badge(app: &AppHandle) {
    let state = app.state::<AppState>();
    let ov = build_overview_status(&state);
    let detail = match ov.badge.as_str() {
        "syncing" => Some(format!("正在同步 {} 个目录", ov.active_sync_count)),
        "conflict" => Some(format!("{} 个文件同步冲突待处理", ov.conflict_count)),
        "error" => Some(format!("{} 个目录同步异常或触发保护", ov.error_count)),
        "offline" => Some("Tailscale 未连接".to_string()),
        _ if ov.enabled && ov.folder_count > 0 => Some(format!("{} 个目录已同步", ov.folder_count)),
        _ => None,
    };
    crate::tray::set_sync_badge(app, &ov.badge, detail);
    let _ = app.emit("doraemon://sync-overview-changed", &ov);
}

pub fn list_peers(db: &Database) -> Result<Vec<SyncPeer>, String> {
    Ok(load_all_peers(db)?
        .into_iter()
        .map(|p| SyncPeer {
            id: p.id,
            name: p.name,
            tailscale_node_id: p.tailscale_node_id,
            address: p.address,
            port: p.port,
            last_seen_at: p.last_seen_at,
            created_at: p.created_at,
        })
        .collect())
}

pub fn list_folders(db: &Database) -> Result<Vec<SyncFolder>, String> {
    let peer_names: HashMap<String, String> = load_all_peers(db)?
        .into_iter()
        .map(|p| (p.id, p.name))
        .collect();
    let rows = load_all_folder_rows(db)?;
    let conn = db.read_conn()?;
    let mut out = Vec::with_capacity(rows.len());
    for f in rows {
        let (file_count, total_bytes): (i64, i64) = conn
            .query_row(
                "SELECT COUNT(*), COALESCE(SUM(size), 0) FROM sync_manifest WHERE folder_id = ?1 AND entry_type = 'file'",
                params![f.id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .unwrap_or((0, 0));
        let conflict_count: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_conflicts WHERE folder_id = ?1",
                params![f.id],
                |r| r.get(0),
            )
            .unwrap_or(0);
        out.push(SyncFolder {
            peer_name: peer_names
                .get(&f.peer_id)
                .cloned()
                .unwrap_or_else(|| "未知设备".to_string()),
            id: f.id,
            peer_id: f.peer_id,
            name: f.name,
            local_path: f.local_path,
            mode: f.mode,
            conflict_policy: f.conflict_policy,
            ignore_patterns: f.ignore_patterns,
            watch_enabled: f.watch_enabled,
            interval_secs: f.interval_secs,
            paused: f.paused,
            last_sync_at: f.last_sync_at,
            last_status: if f.paused {
                "paused".to_string()
            } else {
                f.last_status
            },
            last_error: f.last_error,
            file_count: file_count.max(0) as u64,
            total_bytes: total_bytes.max(0) as u64,
            conflict_count: conflict_count.max(0) as u32,
            created_at: f.created_at,
        });
    }
    Ok(out)
}

pub fn upsert_folder(db: &Database, input: SyncFolderInput) -> Result<SyncFolder, String> {
    let name = input.name.trim().to_string();
    if name.is_empty() {
        return Err("目录名称不能为空".to_string());
    }
    let local_path = expand_tilde(input.local_path.trim());
    if local_path.is_empty() {
        return Err("请选择本地同步目录".to_string());
    }
    let path_obj = Path::new(&local_path);
    if !path_obj.exists() {
        fs::create_dir_all(path_obj).map_err(|e| format!("无法创建本地目录: {e}"))?;
    }
    if !path_obj.is_dir() {
        return Err("所选本地路径不是文件夹".to_string());
    }
    // Verify peer exists.
    let _ = load_peer_row(db, input.peer_id.trim())?;

    let mode = match input.mode.trim() {
        "send_only" => "send_only",
        "receive_only" => "receive_only",
        _ => "bidirectional",
    };
    let conflict_policy = match input.conflict_policy.trim() {
        "newer_wins" => "newer_wins",
        "manual" => "manual",
        _ => "keep_both",
    };
    let ignore_clean: Vec<String> = input
        .ignore_patterns
        .into_iter()
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty())
        .collect();
    let ignore_json = serde_json::to_string(&ignore_clean).map_err(|e| e.to_string())?;
    let interval_secs = if input.interval_secs == 0 {
        0
    } else {
        input.interval_secs.clamp(30, 86_400)
    };

    let id = input
        .id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(|s| {
            s.chars()
                .filter(|c| c.is_ascii_alphanumeric() || *c == '-' || *c == '_')
                .take(64)
                .collect::<String>()
        })
        .filter(|s| !s.is_empty())
        .unwrap_or_else(|| {
            let slug: String = name
                .chars()
                .filter(|c| c.is_ascii_alphanumeric())
                .take(12)
                .collect::<String>()
                .to_ascii_lowercase();
            let short = &uuid::Uuid::new_v4().to_string()[..8];
            if slug.is_empty() {
                format!("folder-{short}")
            } else {
                format!("{slug}-{short}")
            }
        });

    let now = chrono::Utc::now().timestamp_millis();
    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        // Reset manifest if local_path changed on an existing folder to prevent false deletes.
        let old_path: Option<String> = conn
            .query_row(
                "SELECT local_path FROM sync_folders WHERE id = ?1",
                params![id],
                |r| r.get(0),
            )
            .ok();
        if old_path.as_deref().is_some_and(|p| p != local_path) {
            let _ = conn.execute("DELETE FROM sync_manifest WHERE folder_id = ?1", params![id]);
        }

        conn.execute(
            "INSERT INTO sync_folders (
                id, peer_id, name, local_path, mode, conflict_policy, ignore_patterns,
                watch_enabled, interval_secs, paused, last_status, created_at
             ) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, 'idle', ?11)
             ON CONFLICT(id) DO UPDATE SET
               peer_id = excluded.peer_id,
               name = excluded.name,
               local_path = excluded.local_path,
               mode = excluded.mode,
               conflict_policy = excluded.conflict_policy,
               ignore_patterns = excluded.ignore_patterns,
               watch_enabled = excluded.watch_enabled,
               interval_secs = excluded.interval_secs,
               paused = excluded.paused",
            params![
                id,
                input.peer_id.trim(),
                name,
                local_path,
                mode,
                conflict_policy,
                ignore_json,
                if input.watch_enabled { 1 } else { 0 },
                interval_secs as i64,
                if input.paused { 1 } else { 0 },
                now
            ],
        )
        .map_err(|e| format!("保存同步目录失败: {e}"))?;
    }

    list_folders(db)?
        .into_iter()
        .find(|f| f.id == id)
        .ok_or_else(|| "保存同步目录后读取失败".to_string())
}

fn expand_tilde(raw: &str) -> String {
    if raw == "~" || raw.starts_with("~/") || raw.starts_with(r"~\") {
        let home = std::env::var("HOME")
            .or_else(|_| std::env::var("USERPROFILE"))
            .ok()
            .filter(|s| !s.is_empty());
        if let Some(home) = home {
            return if raw == "~" {
                home
            } else {
                format!("{home}{}", &raw[1..])
            };
        }
    }
    raw.to_string()
}

fn strip_path_prefix_cross_platform(path: &Path, root: &Path) -> Option<PathBuf> {
    if let Ok(rel) = path.strip_prefix(root) {
        return Some(rel.to_path_buf());
    }
    #[cfg(target_os = "windows")]
    {
        let p_str = path.to_string_lossy();
        let r_str = root.to_string_lossy();
        let p_clean = p_str.strip_prefix(r"\\?\").unwrap_or(&p_str).replace('/', "\\");
        let r_clean = r_str
            .strip_prefix(r"\\?\")
            .unwrap_or(&r_str)
            .replace('/', "\\")
            .trim_end_matches('\\')
            .to_string();
        let p_low = p_clean.to_ascii_lowercase();
        let r_low = r_clean.to_ascii_lowercase();
        if let Some(rest_low) = p_low.strip_prefix(&r_low) {
            if rest_low.is_empty() {
                return Some(PathBuf::new());
            }
            if rest_low.starts_with('\\') {
                return Some(PathBuf::from(&p_clean[r_clean.len() + 1..]));
            }
        }
    }
    None
}

pub fn list_conflicts(db: &Database, folder_id: Option<&str>) -> Result<Vec<SyncConflictItem>, String> {
    let folders: HashMap<String, FolderRow> = load_all_folder_rows(db)?
        .into_iter()
        .map(|f| (f.id.clone(), f))
        .collect();
    let rows: Vec<(String, String, String, String, i64)> = {
        let conn = db.read_conn()?;
        if let Some(fid) = folder_id {
            let mut stmt = conn
                .prepare(
                    "SELECT id, folder_id, rel_path, conflict_path, created_at
                     FROM sync_conflicts WHERE folder_id = ?1 ORDER BY created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map(params![fid], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            list
        } else {
            let mut stmt = conn
                .prepare(
                    "SELECT id, folder_id, rel_path, conflict_path, created_at
                     FROM sync_conflicts ORDER BY created_at DESC",
                )
                .map_err(|e| e.to_string())?;
            let list = stmt
                .query_map([], |r| {
                    Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?, r.get(4)?))
                })
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            list
        }
    };

    let mut stale_ids = Vec::new();
    let mut items = Vec::new();
    for (id, fid, rel_path, conflict_path, created_at) in rows {
        let Some(folder) = folders.get(&fid) else {
            stale_ids.push(id);
            continue;
        };
        let root = Path::new(&folder.local_path);
        let Ok(c_abs) = resolve_safe_path(root, &conflict_path) else {
            stale_ids.push(id);
            continue;
        };
        if !c_abs.exists() {
            stale_ids.push(id);
            continue;
        }
        let c_meta = fs::metadata(&c_abs).ok();
        let l_abs = resolve_safe_path(root, &rel_path).ok();
        let l_meta = l_abs.as_ref().and_then(|p| fs::metadata(p).ok());
        let is_text = is_likely_text(&c_abs)
            && l_abs.as_ref().is_none_or(|p| !p.exists() || is_likely_text(p));
        items.push(SyncConflictItem {
            id,
            folder_id: fid,
            folder_name: folder.name.clone(),
            rel_path,
            conflict_path,
            local_size: l_meta.as_ref().map(|m| m.len()).unwrap_or(0),
            local_mtime_ms: l_meta.as_ref().map(metadata_mtime_ms).unwrap_or(0),
            conflict_size: c_meta.as_ref().map(|m| m.len()).unwrap_or(0),
            conflict_mtime_ms: c_meta.as_ref().map(metadata_mtime_ms).unwrap_or(0),
            is_text,
            created_at,
        });
    }

    if !stale_ids.is_empty() {
        if let Ok(mut conn) = db.conn.lock() {
            if let Ok(tx) = conn.transaction() {
                for sid in stale_ids {
                    let _ = tx.execute("DELETE FROM sync_conflicts WHERE id = ?1", params![sid]);
                }
                let _ = tx.commit();
            }
        }
    }
    Ok(items)
}

fn is_likely_text(path: &Path) -> bool {
    let Ok(mut f) = File::open(path) else {
        return false;
    };
    let mut buf = [0u8; 4096];
    let Ok(n) = f.read(&mut buf) else {
        return false;
    };
    let slice = &buf[..n];
    if slice.contains(&0) {
        return false;
    }
    match std::str::from_utf8(slice) {
        Ok(_) => true,
        Err(e) => e.error_len().is_none(), // Allow truncated multi-byte char at 4 KiB boundary.
    }
}

fn read_text_preview(path: &Path) -> (String, bool) {
    let Ok(mut f) = File::open(path) else {
        return (String::new(), false);
    };
    let total = f.metadata().map(|m| m.len()).unwrap_or(0);
    let mut buf = vec![0u8; (total as usize).min(MAX_DIFF_TEXT_BYTES)];
    let n = f.read(&mut buf).unwrap_or(0);
    buf.truncate(n);
    (
        String::from_utf8_lossy(&buf).to_string(),
        total > MAX_DIFF_TEXT_BYTES as u64,
    )
}

pub fn get_conflict_diff(db: &Database, conflict_id: &str) -> Result<SyncConflictDiffPayload, String> {
    let (fid, rel_path, conflict_path): (String, String, String) = {
        let conn = db.read_conn()?;
        conn.query_row(
            "SELECT folder_id, rel_path, conflict_path FROM sync_conflicts WHERE id = ?1",
            params![conflict_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| "未找到该冲突记录".to_string())?
    };
    let folder = load_folder_row(db, &fid)?;
    let root = Path::new(&folder.local_path);
    let l_abs = resolve_safe_path(root, &rel_path)?;
    let c_abs = resolve_safe_path(root, &conflict_path)?;
    let (local_text, t1) = read_text_preview(&l_abs);
    let (conflict_text, t2) = read_text_preview(&c_abs);
    Ok(SyncConflictDiffPayload {
        rel_path,
        conflict_path,
        local_text,
        conflict_text,
        truncated: t1 || t2,
    })
}

pub fn resolve_conflict(db: &Database, conflict_id: &str, choice: &str) -> Result<String, String> {
    resolve_conflict_with_runtime(db, None, conflict_id, choice)
}

pub fn resolve_conflict_with_runtime(
    db: &Database,
    runtime: Option<&SyncRuntime>,
    conflict_id: &str,
    choice: &str,
) -> Result<String, String> {
    let (fid, rel_path, conflict_path): (String, String, String) = {
        let conn = db.read_conn()?;
        conn.query_row(
            "SELECT folder_id, rel_path, conflict_path FROM sync_conflicts WHERE id = ?1",
            params![conflict_id],
            |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)),
        )
        .map_err(|_| "未找到该冲突记录".to_string())?
    };
    let folder = load_folder_row(db, &fid)?;
    let root = Path::new(&folder.local_path);
    let l_abs = resolve_safe_path(root, &rel_path)?;
    let c_abs = resolve_safe_path(root, &conflict_path)?;

    match choice {
        "keep_local" => {
            if c_abs.exists() {
                move_to_trash(db, &folder.id, &folder.name, &conflict_path, &c_abs, "conflict_resolved")?;
            }
        }
        "keep_conflict" => {
            if !c_abs.exists() {
                return Err("冲突副本文件已不存在".to_string());
            }
            if l_abs.exists() {
                move_to_trash(db, &folder.id, &folder.name, &rel_path, &l_abs, "conflict_resolved")?;
            }
            atomic_install_file(&c_abs, &l_abs)?;
        }
        "keep_both" => {
            // Leave both files on disk and dismiss the conflict entry.
        }
        other => return Err(format!("不支持的冲突处理方式: {other}")),
    }

    if let Some(rt) = runtime {
        rt.clear_case_conflicts_for_path(&fid, &rel_path);
        if let Some(stripped) = strip_sync_conflict_suffix(&conflict_path) {
            rt.clear_case_conflicts_for_path(&fid, &stripped);
        }
    }

    if let Ok(conn) = db.conn.lock() {
        let _ = conn.execute("DELETE FROM sync_conflicts WHERE id = ?1", params![conflict_id]);
        let remaining: i64 = conn
            .query_row(
                "SELECT COUNT(*) FROM sync_conflicts WHERE folder_id = ?1",
                params![fid],
                |r| r.get(0),
            )
            .unwrap_or(0);
        if remaining == 0 {
            let _ = conn.execute(
                "UPDATE sync_folders SET last_status = 'ok' WHERE id = ?1 AND last_status = 'conflict'",
                params![fid],
            );
        }
    }
    record_sync_log(
        db,
        &fid,
        "info",
        "conflict",
        Some(&rel_path),
        0,
        Some(&format!("已解决冲突 ({choice})")),
    );
    Ok(fid)
}

pub fn list_trash(db: &Database, folder_id: Option<&str>, limit: u32) -> Result<Vec<SyncTrashItem>, String> {
    let lim = limit.clamp(1, 500) as i64;
    let conn = db.read_conn()?;
    let items: Vec<SyncTrashItem> = if let Some(fid) = folder_id {
        let mut stmt = conn
            .prepare(
                "SELECT id, folder_id, folder_name, rel_path, trash_path, size, deleted_at, reason
                 FROM sync_trash WHERE folder_id = ?1 ORDER BY deleted_at DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let res = stmt
            .query_map(params![fid, lim], |r| {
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
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        res
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, folder_id, folder_name, rel_path, trash_path, size, deleted_at, reason
                 FROM sync_trash ORDER BY deleted_at DESC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let res = stmt
            .query_map(params![lim], |r| {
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
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        res
    };
    Ok(items)
}

pub fn list_logs(db: &Database, folder_id: Option<&str>, limit: u32) -> Result<Vec<SyncLogItem>, String> {
    let lim = limit.clamp(1, 500) as i64;
    let conn = db.read_conn()?;
    let items: Vec<SyncLogItem> = if let Some(fid) = folder_id {
        let mut stmt = conn
            .prepare(
                "SELECT id, folder_id, level, action, rel_path, bytes, detail, created_at
                 FROM sync_logs WHERE folder_id = ?1 ORDER BY created_at DESC LIMIT ?2",
            )
            .map_err(|e| e.to_string())?;
        let res = stmt
            .query_map(params![fid, lim], |r| {
                Ok(SyncLogItem {
                    id: r.get(0)?,
                    folder_id: r.get(1)?,
                    level: r.get(2)?,
                    action: r.get(3)?,
                    rel_path: r.get(4)?,
                    bytes: r.get::<_, i64>(5)?.max(0) as u64,
                    detail: r.get(6)?,
                    created_at: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        res
    } else {
        let mut stmt = conn
            .prepare(
                "SELECT id, folder_id, level, action, rel_path, bytes, detail, created_at
                 FROM sync_logs ORDER BY created_at DESC LIMIT ?1",
            )
            .map_err(|e| e.to_string())?;
        let res = stmt
            .query_map(params![lim], |r| {
                Ok(SyncLogItem {
                    id: r.get(0)?,
                    folder_id: r.get(1)?,
                    level: r.get(2)?,
                    action: r.get(3)?,
                    rel_path: r.get(4)?,
                    bytes: r.get::<_, i64>(5)?.max(0) as u64,
                    detail: r.get(6)?,
                    created_at: r.get(7)?,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        res
    };
    Ok(items)
}

// ── Server lifecycle ────────────────────────────────────────────────────────

pub async fn start_or_reconfigure_server(
    db: Arc<Database>,
    runtime: Arc<SyncRuntime>,
    app: Option<AppHandle>,
) -> Result<Option<String>, String> {
    let _lifecycle_guard = runtime.server_lifecycle_lock.lock().await;
    let cfg = {
        let db_cfg = Arc::clone(&db);
        tokio::task::spawn_blocking(move || db_cfg.load_settings().sync)
            .await
            .map_err(|e| e.to_string())?
    };
    if !cfg.enabled {
        runtime.stop_server();
        if let Ok(mut err) = runtime.server_error.lock() {
            *err = None;
        }
        if let Some(a) = &app {
            refresh_sync_tray_badge(a);
        }
        return Ok(None);
    }

    let db_probe = Arc::clone(&db);
    let rt_probe = Arc::clone(&runtime);
    let ts = tokio::task::spawn_blocking(move || get_tailscale_status_full(&db_probe, &rt_probe))
        .await
        .map_err(|e| e.to_string())?;

    let Some(bind_ip_str) = pick_preferred_tailscale_ip(&ts.self_ips) else {
        runtime.stop_server();
        let msg = ts
            .error
            .unwrap_or_else(|| "未检测到 Tailscale 网卡 IP（请确认 Tailscale 已连接）".to_string());
        if let Ok(mut err) = runtime.server_error.lock() {
            *err = Some(msg.clone());
        }
        if let Some(a) = &app {
            refresh_sync_tray_badge(a);
        }
        return Err(msg);
    };

    let bind_ip: IpAddr = bind_ip_str
        .parse()
        .map_err(|e| format!("无效 Tailscale IP ({bind_ip_str}): {e}"))?;
    let target = SocketAddr::new(bind_ip, cfg.listen_port);
    let target_str = target.to_string();

    if runtime
        .server_bind_addr
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .as_deref()
        == Some(target_str.as_str())
    {
        return Ok(Some(target_str));
    }

    runtime.stop_server();
    // Brief pause so previous TcpListener releases the socket cleanly.
    tokio::time::sleep(Duration::from_millis(60)).await;

    let actual = spawn_http_server(db, Arc::clone(&runtime), app.clone(), target, false).await?;
    if let Some(a) = &app {
        refresh_sync_tray_badge(a);
    }
    Ok(Some(actual.to_string()))
}

pub async fn spawn_http_server(
    db: Arc<Database>,
    runtime: Arc<SyncRuntime>,
    app: Option<AppHandle>,
    bind_addr: SocketAddr,
    allow_loopback: bool,
) -> Result<SocketAddr, String> {
    let listener = tokio::net::TcpListener::bind(bind_addr).await.map_err(|e| {
        let msg = format!("绑定同步端口 {bind_addr} 失败: {e}");
        if let Ok(mut err) = runtime.server_error.lock() {
            *err = Some(msg.clone());
        }
        msg
    })?;
    let actual_addr = listener
        .local_addr()
        .map_err(|e| format!("读取监听地址失败: {e}"))?;

    let (tx, rx) = tokio::sync::oneshot::channel::<()>();
    if let Ok(mut slot) = runtime.server_shutdown.lock() {
        *slot = Some(tx);
    }
    if let Ok(mut addr) = runtime.server_bind_addr.lock() {
        *addr = Some(actual_addr.to_string());
    }
    if let Ok(mut err) = runtime.server_error.lock() {
        *err = None;
    }

    let ctx = ServerContext {
        db,
        runtime: Arc::clone(&runtime),
        app,
        allow_loopback,
    };
    let router = build_router(ctx);
    let rt_exit = Arc::clone(&runtime);
    tokio::spawn(async move {
        let svc = router.into_make_service_with_connect_info::<SocketAddr>();
        let res = axum::serve(listener, svc)
            .with_graceful_shutdown(async move {
                let _ = rx.await;
            })
            .await;
        if let Err(e) = res {
            if let Ok(mut err) = rt_exit.server_error.lock() {
                *err = Some(format!("同步服务异常退出: {e}"));
            }
        }
        if let Ok(mut addr) = rt_exit.server_bind_addr.lock() {
            if addr.as_deref() == Some(&actual_addr.to_string()) {
                *addr = None;
            }
        }
    });

    Ok(actual_addr)
}

pub fn create_pairing_code(db: &Database, runtime: &SyncRuntime) -> Result<SyncPairingCode, String> {
    let cfg = db.load_settings().sync;
    let bind = runtime
        .server_bind_addr
        .lock()
        .ok()
        .and_then(|g| g.clone())
        .ok_or_else(|| "请先开启「Tailscale 文件同步服务」并确认 Tailscale 已在线".to_string())?;
    let address = bind
        .parse::<SocketAddr>()
        .map(|s| s.ip().to_string())
        .unwrap_or(bind);
    let code = generate_pairing_code();
    let expires_at = chrono::Utc::now().timestamp_millis() + PAIR_CODE_TTL_MS;
    if let Ok(mut guard) = runtime.pairing.lock() {
        *guard = Some(ActivePairing {
            code: code.clone(),
            expires_at,
            attempts: 0,
        });
    }
    Ok(SyncPairingCode {
        code,
        expires_at,
        address,
        port: cfg.listen_port,
        device_name: cfg.device_name,
    })
}

// ── HTTP Client & URL helpers ───────────────────────────────────────────────

async fn read_json_capped<T: serde::de::DeserializeOwned>(
    resp: reqwest::Response,
    max_bytes: usize,
    label: &str,
) -> Result<T, String> {
    let bytes = crate::http::read_response_bytes_capped(resp, max_bytes)
        .await
        .map_err(|e| format!("读取 {label} 响应失败: {e}"))?;
    serde_json::from_slice(&bytes).map_err(|e| format!("解析 {label} 失败: {e}"))
}

async fn resolve_safe_path_async(root: &str, rel: &str) -> Result<PathBuf, String> {
    let root_buf = PathBuf::from(root);
    let rel_owned = rel.to_string();
    tokio::task::spawn_blocking(move || resolve_safe_path(&root_buf, &rel_owned))
        .await
        .map_err(|e| e.to_string())?
}

fn format_base_url(address: &str, port: u16) -> String {
    let trimmed = address.trim().trim_matches(|c| c == '[' || c == ']');
    if trimmed.contains(':') {
        format!("http://[{trimmed}]:{port}")
    } else {
        format!("http://{trimmed}:{port}")
    }
}

fn validated_base_url(address: &str, port: u16) -> Result<String, String> {
    if port == 0 {
        return Err("对端同步端口无效".to_string());
    }
    let host = normalize_and_validate_tailnet_address(address, cfg!(test))?;
    Ok(format_base_url(&host, port))
}

async fn read_error_body(mut resp: reqwest::Response) -> String {
    let status = resp.status();
    let mut buf = Vec::new();
    while let Ok(Some(chunk)) = resp.chunk().await {
        let remaining = MAX_ERROR_BODY_BYTES.saturating_sub(buf.len());
        if remaining == 0 {
            break;
        }
        buf.extend_from_slice(&chunk[..chunk.len().min(remaining)]);
        if buf.len() >= MAX_ERROR_BODY_BYTES {
            break;
        }
    }
    let text = String::from_utf8_lossy(&buf);
    if let Ok(v) = serde_json::from_str::<serde_json::Value>(&text) {
        if let Some(msg) = v["error"].as_str() {
            return format!("{msg} (HTTP {})", status.as_u16());
        }
    }
    if text.trim().is_empty() {
        format!("HTTP {}", status.as_u16())
    } else {
        format!("{} (HTTP {})", text.trim(), status.as_u16())
    }
}

pub async fn pair_with_peer(
    db: &Database,
    runtime: &SyncRuntime,
    address: String,
    port: u16,
    code: String,
    tailscale_node_id: Option<String>,
) -> Result<SyncPeer, String> {
    let addr = normalize_and_validate_tailnet_address(&address, cfg!(test))?;
    let clean_code = code.trim().to_string();
    if clean_code.len() != 6 || !clean_code.chars().all(|c| c.is_ascii_digit()) {
        return Err("请输入 6 位数字配对码".to_string());
    }
    let cfg = db.load_settings().sync;
    let self_cache = runtime.cached_tailscale.lock().ok().and_then(|g| g.clone());
    let callback_address = runtime
        .server_bind_addr
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|s| s.parse::<SocketAddr>().ok()).map(|sa| sa.ip().to_string()))
        .or_else(|| self_cache.as_ref().and_then(|c| c.self_ip.clone()))
        .unwrap_or_default();
    let callback_port = runtime
        .server_bind_addr
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|s| s.parse::<SocketAddr>().ok()).map(|sa| sa.port()))
        .unwrap_or(cfg.listen_port);

    let client = crate::http::sync_http_client();
    let url = format!("{}/v1/pair", validated_base_url(&addr, port)?);
    let resp = client
        .post(&url)
        .timeout(Duration::from_secs(15))
        .json(&PairRequest {
            code: clean_code,
            device_id: cfg.device_id,
            device_name: cfg.device_name,
            tailscale_node_id: self_cache.and_then(|c| c.self_node_id),
            callback_address,
            callback_port,
        })
        .send()
        .await
        .map_err(|e| format!("无法连接对端 {addr}:{port}（请确认对端已开启同步服务且 Tailscale 在线）: {e}"))?;

    if !resp.status().is_success() {
        return Err(read_error_body(resp).await);
    }
    let body: PairResponse =
        read_json_capped(resp, MAX_JSON_RESPONSE_BYTES, "配对响应").await?;

    let now = chrono::Utc::now().timestamp_millis();
    let bound_node = body
        .tailscale_node_id
        .or(tailscale_node_id)
        .map(|s| s.trim().to_string())
        .filter(|s| !s.is_empty());

    {
        let conn = db.conn.lock().map_err(|e| e.to_string())?;
        let existing: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT shared_token, tailscale_node_id FROM sync_peers WHERE id = ?1",
                params![&body.device_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        if let Some((existing_token, existing_node)) = existing {
            let node_differs = existing_node.is_some() && existing_node != bound_node;
            if !existing_token.is_empty() || node_differs {
                return Err("对端设备 ID 已存在于配对列表，请先移除旧设备后再重新配对".to_string());
            }
        }
        conn.execute(
            "INSERT INTO sync_peers (id, name, tailscale_node_id, address, port, shared_token, last_seen_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                body.device_id,
                body.device_name,
                bound_node,
                addr,
                port as i64,
                body.shared_token,
                now
            ],
        )
        .map_err(|e| format!("保存配对信息失败: {e}"))?;
    }
    runtime.invalidate_peer_auth_cache();

    Ok(SyncPeer {
        id: body.device_id,
        name: body.device_name,
        tailscale_node_id: bound_node,
        address: addr,
        port,
        last_seen_at: Some(now),
        created_at: now,
    })
}

pub async fn ping_peer(db: &Database, peer_id: &str) -> Result<SyncPeerPingResult, String> {
    let peer = load_peer_row(db, peer_id)?;
    let client = crate::http::sync_http_client();
    let url = format!("{}/v1/ping", validated_base_url(&peer.address, peer.port)?);
    let started = Instant::now();
    match client
        .get(&url)
        .timeout(Duration::from_secs(8))
        .bearer_auth(&peer.shared_token)
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {
            let latency_ms = started.elapsed().as_millis() as u64;
            let info: PingResponse =
                read_json_capped(resp, MAX_JSON_RESPONSE_BYTES, "Ping 响应").await?;
            let now = chrono::Utc::now().timestamp_millis();
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute(
                    "UPDATE sync_peers SET name = ?1, last_seen_at = ?2 WHERE id = ?3",
                    params![info.device_name, now, peer.id],
                );
            }
            Ok(SyncPeerPingResult {
                peer_id: peer.id,
                reachable: true,
                latency_ms: Some(latency_ms),
                remote_name: Some(info.device_name),
                error: None,
            })
        }
        Ok(resp) => Ok(SyncPeerPingResult {
            peer_id: peer.id,
            reachable: false,
            latency_ms: None,
            remote_name: None,
            error: Some(read_error_body(resp).await),
        }),
        Err(e) => Ok(SyncPeerPingResult {
            peer_id: peer.id,
            reachable: false,
            latency_ms: None,
            remote_name: None,
            error: Some(format!("连接失败: {e}")),
        }),
    }
}

pub async fn list_remote_folders(db: &Database, peer_id: &str) -> Result<Vec<RemoteFolderOffer>, String> {
    let peer = load_peer_row(db, peer_id)?;
    let local_ids: HashSet<String> = load_all_folder_rows(db)?
        .into_iter()
        .map(|f| f.id)
        .collect();
    let client = crate::http::sync_http_client();
    let url = format!("{}/v1/folders", validated_base_url(&peer.address, peer.port)?);
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(10))
        .bearer_auth(&peer.shared_token)
        .send()
        .await
        .map_err(|e| format!("获取对端目录列表失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(read_error_body(resp).await);
    }
    let list: Vec<RemoteFolderDto> =
        read_json_capped(resp, MAX_JSON_RESPONSE_BYTES, "对端目录列表").await?;
    Ok(list
        .into_iter()
        .map(|d| RemoteFolderOffer {
            already_bound: local_ids.contains(&d.id),
            id: d.id,
            name: d.name,
            mode: d.mode,
            ignore_patterns: d.ignore_patterns,
        })
        .collect())
}

// ── Sync execution engine ───────────────────────────────────────────────────

fn is_valid_sha256_hex(sha256: &str) -> bool {
    sha256.len() == 64
        && sha256
            .bytes()
            .all(|b| b.is_ascii_digit() || matches!(b, b'a'..=b'f'))
}

fn is_valid_remote_entry(entry: &FileEntry) -> bool {
    match entry.entry_type.as_str() {
        "file" => is_valid_sha256_hex(&entry.sha256),
        "dir" => entry.sha256.is_empty(),
        _ => false,
    }
}

async fn fetch_remote_snapshot(
    client: &Client,
    peer: &PeerRow,
    folder_id: &str,
) -> Result<(String, HashMap<String, FileEntry>), String> {
    let url = format!(
        "{}/v1/folders/{folder_id}/snapshot",
        validated_base_url(&peer.address, peer.port)?
    );
    let resp = client
        .get(&url)
        .timeout(Duration::from_secs(60))
        .bearer_auth(&peer.shared_token)
        .send()
        .await
        .map_err(|e| format!("拉取对端快照失败: {e}"))?;
    if !resp.status().is_success() {
        return Err(read_error_body(resp).await);
    }
    let snap: SnapshotResponse =
        read_json_capped(resp, MAX_SNAPSHOT_RESPONSE_BYTES, "对端快照").await?;
    let mut map = HashMap::with_capacity(snap.entries.len());
    for mut e in snap.entries {
        let Ok(norm) = normalize_and_validate_rel_path(&e.rel_path) else {
            continue;
        };
        if is_protected_ignore_file(&norm) {
            continue;
        }
        if !is_valid_remote_entry(&e) {
            return Err(format!("对端快照包含无效条目元数据: {norm}"));
        }
        e.rel_path = norm.clone();
        map.insert(norm, e);
    }
    Ok((snap.device_name, map))
}

pub async fn preview_folder_sync(db: Arc<Database>, folder_id: &str) -> Result<SyncPlanPreview, String> {
    let db_scan = Arc::clone(&db);
    let fid = folder_id.to_string();
    let (folder, peer, cfg, base, local) = tokio::task::spawn_blocking(move || {
        let folder = load_folder_row(&db_scan, &fid)?;
        let peer = load_peer_row(&db_scan, &folder.peer_id)?;
        let cfg = db_scan.load_settings().sync;
        let base = load_manifest_map(&db_scan, &folder.id)?;
        let local = scan_local_folder_cancellable(
            Path::new(&folder.local_path),
            &folder.ignore_patterns,
            &base,
            None,
        )?;
        Ok::<_, String>((folder, peer, cfg, base, local))
    })
    .await
    .map_err(|e| e.to_string())??;

    let client = crate::http::sync_http_client();
    let (_remote_name, remote) = fetch_remote_snapshot(client, &peer, &folder.id).await?;
    let computed = tokio::task::spawn_blocking(move || {
        compute_sync_plan(
            &folder.id,
            &folder.name,
            &folder.mode,
            &base,
            &local,
            &remote,
            cfg.mass_delete_guard_count,
            cfg.mass_delete_guard_ratio,
        )
    })
    .await
    .map_err(|e| e.to_string())?;
    Ok(computed.preview)
}

fn emit_progress(app: Option<&AppHandle>, evt: SyncProgressEvent) {
    if let Some(a) = app {
        let _ = a.emit("doraemon://sync-status-changed", &evt);
    }
}

#[allow(clippy::too_many_arguments)]
async fn upload_file_to_peer(
    client: &Client,
    peer: &PeerRow,
    session_id: &str,
    folder_id: &str,
    folder_name: &str,
    local_abs: &Path,
    remote_rel: &str,
    entry: &FileEntry,
    remote_base_sha: Option<&str>,
    skip_manifest: bool,
    cancel: &AtomicBool,
    lease_lost: &AtomicBool,
    app: Option<&AppHandle>,
    done_files: u32,
    total_files: u32,
    done_bytes: &mut u64,
    total_bytes: u64,
) -> Result<u64, String> {
    if lease_lost.load(Ordering::SeqCst) {
        return Err("同步租约已失效或发生竞争 (HTTP 409)".to_string());
    }
    let base_url = validated_base_url(&peer.address, peer.port)?;
    // Guard against uploading a file that is actively being written right now (off-worker).
    let path_owned = local_abs.to_path_buf();
    let expected_size = entry.size;
    let expected_mtime = entry.mtime_ms;
    let rel_owned = remote_rel.to_string();
    let (cur_size, small_data) = tokio::task::spawn_blocking(move || -> Result<(u64, Option<Vec<u8>>), String> {
        let meta = fs::metadata(&path_owned)
            .map_err(|e| format!("读取本地文件失败 ({rel_owned}): {e}"))?;
        let cur_size = meta.len();
        let cur_mtime = metadata_mtime_ms(&meta);
        if cur_size != expected_size || cur_mtime != expected_mtime {
            return Err(format!("文件正在被修改，已延后至下轮同步: {rel_owned}"));
        }
        if cur_size <= CHUNK_SIZE as u64 {
            let data = fs::read(&path_owned)
                .map_err(|e| format!("读取文件失败 ({rel_owned}): {e}"))?;
            Ok((cur_size, Some(data)))
        } else {
            Ok((cur_size, None))
        }
    })
    .await
    .map_err(|e| e.to_string())??;

    if let Some(data) = small_data {
        let mut query: Vec<(&str, String)> = vec![
            ("path", remote_rel.to_string()),
            ("sha256", entry.sha256.clone()),
            ("mtimeMs", entry.mtime_ms.to_string()),
            ("executable", entry.executable.to_string()),
            ("skipManifest", skip_manifest.to_string()),
        ];
        if let Some(b) = remote_base_sha {
            query.push(("baseSha256", b.to_string()));
        }
        let resp = client
            .put(format!("{base_url}/v1/folders/{folder_id}/file"))
            .timeout(Duration::from_secs(120))
            .bearer_auth(&peer.shared_token)
            .header(SYNC_SESSION_HEADER, session_id)
            .query(&query)
            .header("content-type", "application/octet-stream")
            .body(data)
            .send()
            .await
            .map_err(|e| format!("上传 {remote_rel} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("上传 {remote_rel} 失败: {}", read_error_body(resp).await));
        }
        *done_bytes = done_bytes.saturating_add(cur_size);
        return Ok(cur_size);
    }

    // Large file (> 4 MiB): resumable 4 MiB chunked upload.
    let init_resp = client
        .post(format!("{base_url}/v1/folders/{folder_id}/uploads"))
        .timeout(Duration::from_secs(30))
        .bearer_auth(&peer.shared_token)
        .header(SYNC_SESSION_HEADER, session_id)
        .json(&InitUploadRequest {
            rel_path: remote_rel.to_string(),
            total_size: cur_size,
            expected_sha256: entry.sha256.clone(),
            mtime_ms: entry.mtime_ms,
            executable: entry.executable,
            base_sha256: remote_base_sha.map(String::from),
            skip_manifest: Some(skip_manifest),
        })
        .send()
        .await
        .map_err(|e| format!("初始化分块上传 {remote_rel} 失败: {e}"))?;
    if !init_resp.status().is_success() {
        return Err(read_error_body(init_resp).await);
    }
    let init: InitUploadResponse =
        read_json_capped(init_resp, MAX_JSON_RESPONSE_BYTES, "分块上传初始化").await?;
    let mut offset = init.received_bytes.min(cur_size);
    let mut sent = 0u64;
    *done_bytes = done_bytes.saturating_add(offset);

    while offset < cur_size {
        if cancel.load(Ordering::SeqCst) {
            return Err("CANCELLED".to_string());
        }
        if lease_lost.load(Ordering::SeqCst) {
            return Err("同步租约已失效或发生竞争 (HTTP 409)".to_string());
        }
        let chunk_len = ((cur_size - offset) as usize).min(CHUNK_SIZE);
        let p = local_abs.to_path_buf();
        let read_off = offset;
        let buf = tokio::task::spawn_blocking(move || -> Result<Vec<u8>, String> {
            let mut f = File::open(&p).map_err(|e| e.to_string())?;
            f.seek(SeekFrom::Start(read_off)).map_err(|e| e.to_string())?;
            let mut b = vec![0u8; chunk_len];
            f.read_exact(&mut b).map_err(|e| e.to_string())?;
            Ok(b)
        })
        .await
        .map_err(|e| e.to_string())??;

        let resp = client
            .put(format!(
                "{base_url}/v1/folders/{folder_id}/uploads/{}",
                init.upload_id
            ))
            .timeout(Duration::from_secs(120))
            .bearer_auth(&peer.shared_token)
            .header(SYNC_SESSION_HEADER, session_id)
            .query(&[("offset", offset.to_string())])
            .header("content-type", "application/octet-stream")
            .body(buf)
            .send()
            .await
            .map_err(|e| format!("上传分块 {remote_rel} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(read_error_body(resp).await);
        }
        offset += chunk_len as u64;
        sent += chunk_len as u64;
        *done_bytes = done_bytes.saturating_add(chunk_len as u64);
        emit_progress(
            app,
            SyncProgressEvent {
                folder_id: folder_id.to_string(),
                folder_name: folder_name.to_string(),
                phase: "transferring".to_string(),
                current_file: Some(remote_rel.to_string()),
                done_files,
                total_files,
                done_bytes: *done_bytes,
                total_bytes,
                message: None,
            },
        );
    }

    let commit_resp = client
        .post(format!(
            "{base_url}/v1/folders/{folder_id}/uploads/{}/commit",
            init.upload_id
        ))
        .timeout(Duration::from_secs(120))
        .bearer_auth(&peer.shared_token)
        .header(SYNC_SESSION_HEADER, session_id)
        .send()
        .await
        .map_err(|e| format!("提交上传 {remote_rel} 失败: {e}"))?;
    if !commit_resp.status().is_success() {
        return Err(read_error_body(commit_resp).await);
    }
    Ok(sent)
}

#[allow(clippy::too_many_arguments)]
async fn download_file_from_peer(
    client: &Client,
    db: &Arc<Database>,
    runtime: &Arc<SyncRuntime>,
    peer: &PeerRow,
    folder: &FolderRow,
    remote_rel: &str,
    local_target_rel: &str,
    entry: &FileEntry,
    local_base_sha: Option<&str>,
    cancel: &AtomicBool,
    app: Option<&AppHandle>,
    done_files: u32,
    total_files: u32,
    done_bytes: &mut u64,
    total_bytes: u64,
) -> Result<(u64, i64), String> {
    if entry.entry_type != "file" || !is_valid_sha256_hex(&entry.sha256) {
        return Err(format!("远端文件元数据无效，拒绝下载: {remote_rel}"));
    }
    let base_url = validated_base_url(&peer.address, peer.port)?;

    let safe_fid: String = folder
        .id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let part_path = db
        .sync_partial_dir
        .join(format!("dl-{safe_fid}-{}.part", entry.sha256));

    // Pre-download checks (disk space, path validation, partial resume state) off Tokio workers.
    let root_pre = PathBuf::from(&folder.local_path);
    let target_rel_pre = local_target_rel.to_string();
    let partial_dir_pre = db.sync_partial_dir.clone();
    let part_path_pre = part_path.clone();
    let entry_size = entry.size;
    let (dst, mut offset) = tokio::task::spawn_blocking(move || -> Result<(PathBuf, u64), String> {
        ensure_disk_space(&root_pre, entry_size)?;
        let dst = resolve_safe_path(&root_pre, &target_rel_pre)?;
        fs::create_dir_all(&partial_dir_pre).map_err(|e| e.to_string())?;
        let existing_len = fs::metadata(&part_path_pre).map(|m| m.len()).unwrap_or(0);
        let offset = if existing_len <= entry_size {
            existing_len
        } else {
            let _ = fs::remove_file(&part_path_pre);
            0
        };
        if entry_size == 0 {
            fs::write(&part_path_pre, []).map_err(|e| e.to_string())?;
        }
        Ok((dst, offset))
    })
    .await
    .map_err(|e| e.to_string())??;

    let mut downloaded = 0u64;
    *done_bytes = done_bytes.saturating_add(offset);

    if entry.size == 0 {
        // Already materialized 0-byte part file above.
    } else if entry.size <= CHUNK_SIZE as u64 && offset == 0 {
        let resp = client
            .get(format!("{base_url}/v1/folders/{}/file", folder.id))
            .timeout(Duration::from_secs(120))
            .bearer_auth(&peer.shared_token)
            .query(&[("path", remote_rel)])
            .send()
            .await
            .map_err(|e| format!("下载 {remote_rel} 失败: {e}"))?;
        if !resp.status().is_success() {
            return Err(format!("下载 {remote_rel} 失败: {}", read_error_body(resp).await));
        }
        let bytes = crate::http::read_response_bytes_capped(resp, MAX_HTTP_CHUNK_BYTES)
            .await
            .map_err(|e| format!("下载 {remote_rel} 失败: {e}"))?;
        let p = part_path.clone();
        let len = bytes.len() as u64;
        tokio::task::spawn_blocking(move || fs::write(&p, &bytes))
            .await
            .map_err(|e| e.to_string())?
            .map_err(|e| e.to_string())?;
        downloaded = len;
        *done_bytes = done_bytes.saturating_add(len);
    } else {
        while offset < entry.size {
            if cancel.load(Ordering::SeqCst) {
                return Err("CANCELLED".to_string());
            }
            let end = (offset + CHUNK_SIZE as u64 - 1).min(entry.size - 1);
            let resp = client
                .get(format!("{base_url}/v1/folders/{}/file", folder.id))
                .timeout(Duration::from_secs(120))
                .bearer_auth(&peer.shared_token)
                .query(&[("path", remote_rel)])
                .header("range", format!("bytes={offset}-{end}"))
                .send()
                .await
                .map_err(|e| format!("分块下载 {remote_rel} 失败: {e}"))?;
            if resp.status() != reqwest::StatusCode::PARTIAL_CONTENT {
                if !resp.status().is_success() {
                    return Err(format!("下载 {remote_rel} 失败: {}", read_error_body(resp).await));
                }
                return Err(format!(
                    "分块下载 {remote_rel} 期望 HTTP 206，实际收到 HTTP {}",
                    resp.status().as_u16()
                ));
            }
            let expected_max = (end - offset + 1).min(MAX_HTTP_CHUNK_BYTES as u64) as usize;
            let bytes = crate::http::read_response_bytes_capped(resp, expected_max)
                .await
                .map_err(|e| format!("下载 {remote_rel} 失败: {e}"))?;
            let chunk_len = bytes.len() as u64;
            if chunk_len == 0 {
                return Err(format!("下载 {remote_rel} 意外收到空分块"));
            }
            let p = part_path.clone();
            let write_off = offset;
            tokio::task::spawn_blocking(move || -> Result<(), String> {
                let mut f = OpenOptions::new()
                    .create(true)
                    .write(true)
                    .truncate(false)
                    .open(&p)
                    .map_err(|e| e.to_string())?;
                f.seek(SeekFrom::Start(write_off)).map_err(|e| e.to_string())?;
                f.write_all(&bytes).map_err(|e| e.to_string())?;
                f.flush().map_err(|e| e.to_string())?;
                Ok(())
            })
            .await
            .map_err(|e| e.to_string())??;
            offset += chunk_len;
            downloaded += chunk_len;
            *done_bytes = done_bytes.saturating_add(chunk_len);
            emit_progress(
                app,
                SyncProgressEvent {
                    folder_id: folder.id.clone(),
                    folder_name: folder.name.clone(),
                    phase: "transferring".to_string(),
                    current_file: Some(remote_rel.to_string()),
                    done_files,
                    total_files,
                    done_bytes: *done_bytes,
                    total_bytes,
                    message: None,
                },
            );
        }
    }

    // Post-download SHA-256 verification, conflict check, trash move, atomic install,
    // mtime/exec apply, and post-mtime echo suppression refresh — all off Tokio workers.
    let db_post = Arc::clone(db);
    let rt_post = Arc::clone(runtime);
    let root_post = PathBuf::from(&folder.local_path);
    let fid_post = folder.id.clone();
    let fname_post = folder.name.clone();
    let remote_rel_post = remote_rel.to_string();
    let target_rel_post = local_target_rel.to_string();
    let expected_sha = entry.sha256.clone();
    let entry_mtime = entry.mtime_ms;
    let entry_exec = entry.executable;
    let local_base_owned = local_base_sha.map(String::from);

    let final_mtime = tokio::task::spawn_blocking(move || -> Result<i64, String> {
        let actual_sha = compute_file_sha256(&part_path)?;
        if actual_sha != expected_sha {
            let _ = fs::remove_file(&part_path);
            return Err(format!("下载文件 SHA-256 校验不匹配: {remote_rel_post}"));
        }

        // Optimistic concurrency guard on local destination before replacing.
        if dst.exists() {
            let cur_sha = compute_file_sha256(&dst)?;
            if let Some(exp_base) = local_base_owned.as_deref().filter(|s| !s.is_empty()) {
                if cur_sha != exp_base && cur_sha != actual_sha {
                    let _ = fs::remove_file(&part_path);
                    return Err(format!(
                        "本地文件在下载期间被修改，已跳过覆盖: {target_rel_post}"
                    ));
                }
            }
            if cur_sha != actual_sha {
                move_to_trash(
                    &db_post,
                    &fid_post,
                    &fname_post,
                    &target_rel_post,
                    &dst,
                    "overwrite",
                )?;
            }
        }

        rt_post.suppress_echo(&fid_post, &target_rel_post, &actual_sha);
        install_file_exact_case(&root_post, &target_rel_post, &part_path, &dst)?;
        set_file_mtime_and_exec(&dst, entry_mtime, entry_exec);
        // Refresh echo suppression AFTER install + mtime/chmod updates so late FS events are filtered.
        rt_post.suppress_echo(&fid_post, &target_rel_post, &actual_sha);
        let final_mtime = fs::metadata(&dst)
            .map(|m| metadata_mtime_ms(&m))
            .unwrap_or(entry_mtime);
        Ok(final_mtime)
    })
    .await
    .map_err(|e| e.to_string())??;

    Ok((downloaded, final_mtime))
}

pub async fn execute_folder_sync(
    db: Arc<Database>,
    runtime: Arc<SyncRuntime>,
    app: Option<AppHandle>,
    folder_id: &str,
    allow_mass_delete: bool,
    conflict_override: Option<String>,
) -> Result<SyncRunResult, String> {
    let started = Instant::now();
    let (folder, peer, cfg) = {
        let db_load = Arc::clone(&db);
        let fid_load = folder_id.to_string();
        tokio::task::spawn_blocking(move || -> Result<(FolderRow, PeerRow, crate::models::SyncGlobalConfig), String> {
            let folder = load_folder_row(&db_load, &fid_load)?;
            if folder.paused {
                return Err(format!("目录「{}」已暂停同步", folder.name));
            }
            let peer = load_peer_row(&db_load, &folder.peer_id)?;
            let cfg = db_load.load_settings().sync;
            Ok((folder, peer, cfg))
        })
        .await
        .map_err(|e| e.to_string())??
    };

    // Atomically check inbound lease lock before marking this folder active for outbound sync.
    let cancel = Arc::new(AtomicBool::new(false));
    {
        let now = chrono::Utc::now().timestamp_millis();
        let mut locks = runtime.locks.lock().map_err(|e| e.to_string())?;
        if let Some(lease) = locks.get(folder_id) {
            if lease.expires_at > now {
                return Err(format!(
                    "目录「{}」正被对端 {} 锁定同步中，请稍后重试 (HTTP 409)",
                    folder.name, lease.device_id
                ));
            }
            locks.remove(folder_id);
        }
        let mut active = runtime.active_syncs.lock().map_err(|e| e.to_string())?;
        if active.contains_key(folder_id) {
            return Err(format!("目录「{}」正在同步中", folder.name));
        }
        active.insert(folder_id.to_string(), Arc::clone(&cancel));
    }
    struct ActiveGuard {
        rt: Arc<SyncRuntime>,
        fid: String,
    }
    impl Drop for ActiveGuard {
        fn drop(&mut self) {
            if let Ok(mut m) = self.rt.active_syncs.lock() {
                m.remove(&self.fid);
            }
        }
    }
    let _active_guard = ActiveGuard {
        rt: Arc::clone(&runtime),
        fid: folder_id.to_string(),
    };

    // Cap simultaneous folder syncs (e.g. scheduler bursts) while keeping cancellation responsive.
    let _sync_permit = loop {
        if cancel.load(Ordering::SeqCst) || runtime.scheduler_stop.load(Ordering::SeqCst) {
            return Ok(SyncRunResult {
                folder_id: folder.id.clone(),
                status: "cancelled".to_string(),
                uploaded: 0,
                downloaded: 0,
                deleted_remote: 0,
                deleted_local: 0,
                moved: 0,
                conflicts: 0,
                transferred_bytes: 0,
                duration_ms: started.elapsed().as_millis() as u64,
                message: "已手动取消同步".to_string(),
                plan: None,
            });
        }
        match tokio::time::timeout(
            Duration::from_millis(200),
            Arc::clone(&runtime.folder_sync_sem).acquire_owned(),
        )
        .await
        {
            Ok(Ok(permit)) => break permit,
            Ok(Err(_)) => return Err("同步服务正在关闭".to_string()),
            Err(_) => continue,
        }
    };

    update_folder_status(&db, &folder.id, "syncing", None, false);
    if let Some(a) = &app {
        refresh_sync_tray_badge(a);
    }
    emit_progress(
        app.as_ref(),
        SyncProgressEvent {
            folder_id: folder.id.clone(),
            folder_name: folder.name.clone(),
            phase: "scanning".to_string(),
            current_file: None,
            done_files: 0,
            total_files: 0,
            done_bytes: 0,
            total_bytes: 0,
            message: Some("正在扫描文件差异…".to_string()),
        },
    );

    let outcome = run_sync_locked(
        &db,
        &runtime,
        app.as_ref(),
        &folder,
        &peer,
        &cfg,
        allow_mass_delete,
        conflict_override.as_deref(),
        &cancel,
        started,
    )
    .await;

    match &outcome {
        Ok(res) => {
            let err_opt = if res.status == "error" || res.status == "guard_blocked" {
                Some(res.message.as_str())
            } else {
                None
            };
            let db_status = match res.status.as_str() {
                "cancelled" => "idle",
                other => other,
            };
            let touch_time = matches!(res.status.as_str(), "ok" | "conflict");
            update_folder_status(&db, &folder.id, db_status, err_opt, touch_time);
            emit_progress(
                app.as_ref(),
                SyncProgressEvent {
                    folder_id: folder.id.clone(),
                    folder_name: folder.name.clone(),
                    phase: res.status.clone(),
                    current_file: None,
                    done_files: res.uploaded + res.downloaded + res.moved,
                    total_files: res.uploaded + res.downloaded + res.moved,
                    done_bytes: res.transferred_bytes,
                    total_bytes: res.transferred_bytes,
                    message: Some(res.message.clone()),
                },
            );
            if matches!(res.status.as_str(), "conflict" | "guard_blocked") {
                if let Some(a) = &app {
                    let _ = a.emit("doraemon://sync-conflict", res);
                }
            }
        }
        Err(err) => {
            update_folder_status(&db, &folder.id, "error", Some(err), false);
            record_sync_log(&db, &folder.id, "error", "error", None, 0, Some(err));
            emit_progress(
                app.as_ref(),
                SyncProgressEvent {
                    folder_id: folder.id.clone(),
                    folder_name: folder.name.clone(),
                    phase: "error".to_string(),
                    current_file: None,
                    done_files: 0,
                    total_files: 0,
                    done_bytes: 0,
                    total_bytes: 0,
                    message: Some(err.clone()),
                },
            );
        }
    }

    // Release active marker and permit BEFORE checking `dirty_while_syncing` so no
    // notify event occurring around completion can fall through the gap.
    drop(_active_guard);
    drop(_sync_permit);
    let was_dirty = runtime
        .dirty_while_syncing
        .lock()
        .ok()
        .map(|mut set| set.remove(folder_id))
        .unwrap_or(false);
    if let Some(a) = &app {
        refresh_sync_tray_badge(a);
        if was_dirty && !runtime.scheduler_stop.load(Ordering::SeqCst) {
            let should_resync = match &outcome {
                Ok(res) => !matches!(res.status.as_str(), "cancelled" | "guard_blocked"),
                Err(_) => false,
            };
            if should_resync {
                schedule_debounced_folder_sync(a.clone(), folder_id.to_string());
            }
        }
    }
    outcome
}

#[allow(clippy::too_many_arguments)]
async fn run_sync_locked(
    db: &Arc<Database>,
    runtime: &Arc<SyncRuntime>,
    app: Option<&AppHandle>,
    folder: &FolderRow,
    peer: &PeerRow,
    cfg: &crate::models::SyncGlobalConfig,
    allow_mass_delete: bool,
    conflict_override: Option<&str>,
    cancel: &Arc<AtomicBool>,
    started: Instant,
) -> Result<SyncRunResult, String> {
    let client = crate::http::sync_http_client();
    let base_url = validated_base_url(&peer.address, peer.port)?;

    // Acquire remote folder lease lock.
    let lock_resp = client
        .post(format!("{base_url}/v1/folders/{}/lock", folder.id))
        .timeout(Duration::from_secs(15))
        .bearer_auth(&peer.shared_token)
        .json(&LockRequest {
            device_id: cfg.device_id.clone(),
            session_id: None,
        })
        .send()
        .await
        .map_err(|e| format!("无法连接对端 {} ({}:{}): {e}", peer.name, peer.address, peer.port))?;

    if !lock_resp.status().is_success() {
        return Err(read_error_body(lock_resp).await);
    }
    let lease: LockResponse =
        read_json_capped(lock_resp, MAX_JSON_RESPONSE_BYTES, "同步锁响应").await?;
    let session_id = lease.session_id.clone();

    // Background 20s lease heartbeat keeps remote lock alive during large chunked uploads/downloads.
    let lease_lost = Arc::new(AtomicBool::new(false));
    struct LeaseHeartbeatGuard(tokio::task::JoinHandle<()>);
    impl Drop for LeaseHeartbeatGuard {
        fn drop(&mut self) {
            self.0.abort();
        }
    }
    let hb_handle = {
        let hb_client = crate::http::sync_http_client();
        let hb_url = format!("{base_url}/v1/folders/{}/lock", folder.id);
        let hb_token = peer.shared_token.clone();
        let hb_dev = cfg.device_id.clone();
        let hb_sid = session_id.clone();
        let hb_lost = Arc::clone(&lease_lost);
        tokio::spawn(async move {
            loop {
                tokio::time::sleep(Duration::from_secs(20)).await;
                let res = hb_client
                    .post(&hb_url)
                    .timeout(Duration::from_secs(15))
                    .bearer_auth(&hb_token)
                    .json(&LockRequest {
                        device_id: hb_dev.clone(),
                        session_id: Some(hb_sid.clone()),
                    })
                    .send()
                    .await;
                if let Ok(r) = res {
                    let code = r.status().as_u16();
                    if matches!(code, 401 | 403 | 409 | 423) {
                        hb_lost.store(true, Ordering::SeqCst);
                        break;
                    }
                }
            }
        })
    };
    let heartbeat_guard = LeaseHeartbeatGuard(hb_handle);

    let body_res = execute_plan_ops(
        db,
        runtime,
        app,
        folder,
        peer,
        cfg,
        client,
        &base_url,
        &session_id,
        &lease_lost,
        allow_mass_delete,
        conflict_override,
        cancel,
        started,
    )
    .await;

    drop(heartbeat_guard);

    // Best-effort lease unlock (always carries session_id).
    let _ = client
        .post(format!("{base_url}/v1/folders/{}/unlock", folder.id))
        .timeout(Duration::from_secs(10))
        .bearer_auth(&peer.shared_token)
        .header(SYNC_SESSION_HEADER, &session_id)
        .json(&LockRequest {
            device_id: cfg.device_id.clone(),
            session_id: Some(session_id),
        })
        .send()
        .await;

    body_res
}

#[allow(clippy::too_many_arguments)]
async fn execute_plan_ops(
    db: &Arc<Database>,
    runtime: &Arc<SyncRuntime>,
    app: Option<&AppHandle>,
    folder: &FolderRow,
    peer: &PeerRow,
    cfg: &crate::models::SyncGlobalConfig,
    client: &Client,
    base_url: &str,
    session_id: &str,
    lease_lost: &AtomicBool,
    allow_mass_delete: bool,
    conflict_override: Option<&str>,
    cancel: &Arc<AtomicBool>,
    started: Instant,
) -> Result<SyncRunResult, String> {
    let db_scan = Arc::clone(db);
    let fid = folder.id.clone();
    let root_str = folder.local_path.clone();
    let ignores = folder.ignore_patterns.clone();
    let cancel_scan = Arc::clone(cancel);
    let scan_res = tokio::task::spawn_blocking(move || {
        let base = load_manifest_map(&db_scan, &fid)?;
        let local = scan_local_folder_cancellable(
            Path::new(&root_str),
            &ignores,
            &base,
            Some(cancel_scan.as_ref()),
        )?;
        Ok::<_, String>((base, local))
    })
    .await
    .map_err(|e| e.to_string())?;
    let (base, local) = match scan_res {
        Ok(pair) => pair,
        Err(e) if e == "CANCELLED" => {
            return Ok(SyncRunResult {
                folder_id: folder.id.clone(),
                status: "cancelled".to_string(),
                uploaded: 0,
                downloaded: 0,
                deleted_remote: 0,
                deleted_local: 0,
                moved: 0,
                conflicts: 0,
                transferred_bytes: 0,
                duration_ms: started.elapsed().as_millis() as u64,
                message: "已手动取消同步".to_string(),
                plan: None,
            });
        }
        Err(e) => return Err(e),
    };

    let (remote_name, remote) = fetch_remote_snapshot(client, peer, &folder.id).await?;
    let plan_fid = folder.id.clone();
    let plan_fname = folder.name.clone();
    let plan_mode = folder.mode.clone();
    let guard_count = cfg.mass_delete_guard_count;
    let guard_ratio = cfg.mass_delete_guard_ratio;
    let computed = tokio::task::spawn_blocking(move || {
        compute_sync_plan(
            &plan_fid,
            &plan_fname,
            &plan_mode,
            &base,
            &local,
            &remote,
            guard_count,
            guard_ratio,
        )
    })
    .await
    .map_err(|e| e.to_string())?;

    if computed.preview.mass_delete_triggered && !allow_mass_delete {
        let msg = computed
            .preview
            .mass_delete_reason
            .clone()
            .unwrap_or_else(|| "触发大规模删除保护，已暂停同步".to_string());
        record_sync_log(db, &folder.id, "warn", "guard", None, 0, Some(&msg));
        return Ok(SyncRunResult {
            folder_id: folder.id.clone(),
            status: "guard_blocked".to_string(),
            uploaded: 0,
            downloaded: 0,
            deleted_remote: 0,
            deleted_local: 0,
            moved: 0,
            conflicts: computed.preview.conflicts,
            transferred_bytes: 0,
            duration_ms: started.elapsed().as_millis() as u64,
            message: msg,
            plan: Some(computed.preview),
        });
    }

    let total_files = computed
        .ops
        .iter()
        .filter(|op| !matches!(op, SyncOp::Converge { .. }))
        .count() as u32;
    let total_bytes = computed.preview.transfer_bytes;
    let mut done_files = 0u32;
    let mut done_bytes = 0u64;

    let mut uploaded = 0u32;
    let mut downloaded = 0u32;
    let mut deleted_remote = 0u32;
    let mut deleted_local = 0u32;
    let mut moved = 0u32;
    let mut conflicts = 0u32;
    let mut transferred_bytes = 0u64;
    let mut soft_errors: Vec<String> = Vec::new();
    let mut acks: Vec<AckEntry> = Vec::new();
    let mut failed_remote_write_folds: HashSet<String> = HashSet::new();
    let mut failed_local_write_folds: HashSet<String> = HashSet::new();
    let mut last_lease_renew = Instant::now();

    let effective_policy = conflict_override.unwrap_or(folder.conflict_policy.as_str());

    for op in computed.ops {
        if cancel.load(Ordering::SeqCst) {
            flush_acks(db, client, base_url, peer, &folder.id, session_id, &mut acks).await;
            return Ok(SyncRunResult {
                folder_id: folder.id.clone(),
                status: "cancelled".to_string(),
                uploaded,
                downloaded,
                deleted_remote,
                deleted_local,
                moved,
                conflicts,
                transferred_bytes,
                duration_ms: started.elapsed().as_millis() as u64,
                message: "已手动取消同步（已完成的文件进度已保存）".to_string(),
                plan: None,
            });
        }
        if lease_lost.load(Ordering::SeqCst) {
            return Err("同步租约已失效或发生锁竞争 (HTTP 409)".to_string());
        }

        // Belt-and-suspenders lease renewal every 20s between ops alongside the background heartbeat.
        if last_lease_renew.elapsed() >= Duration::from_secs(20) {
            if let Ok(r) = client
                .post(format!("{base_url}/v1/folders/{}/lock", folder.id))
                .timeout(Duration::from_secs(15))
                .bearer_auth(&peer.shared_token)
                .json(&LockRequest {
                    device_id: cfg.device_id.clone(),
                    session_id: Some(session_id.to_string()),
                })
                .send()
                .await
            {
                if r.status() == reqwest::StatusCode::CONFLICT {
                    lease_lost.store(true, Ordering::SeqCst);
                    return Err(read_error_body(r).await);
                }
            }
            last_lease_renew = Instant::now();
        }

        match op {
            SyncOp::Converge { rel_path, entry } => match entry {
                Some(e) => {
                    let _ = upsert_manifest_entry(db, &folder.id, &e);
                    acks.push(AckEntry {
                        rel_path: e.rel_path,
                        entry_type: e.entry_type,
                        size: e.size,
                        mtime_ms: e.mtime_ms,
                        sha256: e.sha256,
                        executable: e.executable,
                        deleted: false,
                    });
                }
                None => {
                    let _ = delete_manifest_entry(db, &folder.id, &rel_path);
                    acks.push(AckEntry {
                        rel_path,
                        entry_type: "file".to_string(),
                        size: 0,
                        mtime_ms: 0,
                        sha256: String::new(),
                        executable: false,
                        deleted: true,
                    });
                }
            },
            SyncOp::MoveRemote {
                from_path,
                to_path,
                local: entry,
                ..
            } => {
                emit_progress(
                    app,
                    SyncProgressEvent {
                        folder_id: folder.id.clone(),
                        folder_name: folder.name.clone(),
                        phase: "transferring".to_string(),
                        current_file: Some(to_path.clone()),
                        done_files,
                        total_files,
                        done_bytes,
                        total_bytes,
                        message: None,
                    },
                );
                let resp = client
                    .post(format!("{base_url}/v1/folders/{}/copy-by-hash", folder.id))
                    .timeout(Duration::from_secs(120))
                    .bearer_auth(&peer.shared_token)
                    .header(SYNC_SESSION_HEADER, session_id)
                    .json(&CopyByHashRequest {
                        from_path: from_path.clone(),
                        to_path: to_path.clone(),
                        sha256: entry.sha256.clone(),
                        move_file: true,
                        mtime_ms: entry.mtime_ms,
                        executable: entry.executable,
                        skip_manifest: Some(false),
                    })
                    .send()
                    .await;
                match resp {
                    Ok(r) if r.status().is_success() => {
                        let _ = delete_manifest_entry(db, &folder.id, &from_path);
                        let _ = upsert_manifest_entry(db, &folder.id, &entry);
                        moved += 1;
                        record_sync_log(
                            db,
                            &folder.id,
                            "info",
                            "rename",
                            Some(&to_path),
                            entry.size,
                            Some(&format!("远端重命名自 {from_path}")),
                        );
                    }
                    Ok(r)
                        if matches!(
                            r.status(),
                            reqwest::StatusCode::FORBIDDEN
                                | reqwest::StatusCode::LOCKED
                                | reqwest::StatusCode::CONFLICT
                        ) =>
                    {
                        soft_errors.push(format!(
                            "远端移动 {from_path} -> {to_path} 失败: {}",
                            read_error_body(r).await
                        ));
                    }
                    _ => {
                        // Fallback: regular upload + delete if source was missing or unsupported.
                        if let Ok(src_abs) = resolve_safe_path_async(&folder.local_path, &to_path).await {
                            match upload_file_to_peer(
                                client,
                                peer,
                                session_id,
                                &folder.id,
                                &folder.name,
                                &src_abs,
                                &to_path,
                                &entry,
                                None,
                                false,
                                cancel,
                                lease_lost,
                                app,
                                done_files,
                                total_files,
                                &mut done_bytes,
                                total_bytes,
                            )
                            .await
                            {
                                Ok(n) => {
                                    transferred_bytes += n;
                                    uploaded += 1;
                                    let _ = upsert_manifest_entry(db, &folder.id, &entry);
                                    match client
                                        .delete(format!("{base_url}/v1/folders/{}/file", folder.id))
                                        .timeout(Duration::from_secs(60))
                                        .bearer_auth(&peer.shared_token)
                                        .header(SYNC_SESSION_HEADER, session_id)
                                        .query(&[
                                            ("path", from_path.as_str()),
                                            ("expectedSha256", entry.sha256.as_str()),
                                        ])
                                        .send()
                                        .await
                                    {
                                        Ok(r)
                                            if r.status().is_success()
                                                || r.status() == reqwest::StatusCode::NOT_FOUND =>
                                        {
                                            let _ =
                                                delete_manifest_entry(db, &folder.id, &from_path);
                                        }
                                        Ok(r) => soft_errors.push(format!(
                                            "移动后删除对端旧文件 {from_path} 失败: {}",
                                            read_error_body(r).await
                                        )),
                                        Err(e) => soft_errors.push(format!(
                                            "移动后删除对端旧文件 {from_path} 失败: {e}"
                                        )),
                                    }
                                }
                                Err(e) if e == "CANCELLED" => continue,
                                Err(e) => soft_errors.push(e),
                            }
                        }
                    }
                }
                done_files += 1;
            }
            SyncOp::MoveLocal {
                from_path,
                to_path,
                remote: entry,
                ..
            } => {
                let db_mv = Arc::clone(db);
                let rt_mv = Arc::clone(runtime);
                let root_mv = PathBuf::from(&folder.local_path);
                let fid_mv = folder.id.clone();
                let fname_mv = folder.name.clone();
                let from_mv = from_path.clone();
                let to_mv = to_path.clone();
                let sha_mv = entry.sha256.clone();
                let mtime_mv = entry.mtime_ms;
                let exec_mv = entry.executable;

                let move_outcome = tokio::task::spawn_blocking(move || -> Result<bool, String> {
                    let Ok(src) = resolve_safe_path(&root_mv, &from_mv) else {
                        return Ok(false);
                    };
                    let Ok(dst) = resolve_safe_path(&root_mv, &to_mv) else {
                        return Ok(false);
                    };
                    if !src.exists()
                        || compute_file_sha256(&src).ok().as_deref() != Some(sha_mv.as_str())
                    {
                        return Ok(false);
                    }
                    if let Some(p) = dst.parent() {
                        let _ = fs::create_dir_all(p);
                    }
                    rt_mv.suppress_echo(&fid_mv, &from_mv, "");
                    rt_mv.suppress_echo(&fid_mv, &to_mv, &sha_mv);

                    let dst_meta = fs::symlink_metadata(&dst).ok();
                    let same_identity =
                        dst_meta.is_some() && is_same_file_identity(&src, &dst);
                    if same_identity {
                        // Pure case-only rename on APFS/NTFS: two-stage temp rename; NEVER copy+remove.
                        two_stage_case_rename(&src, &dst)?;
                    } else if let Some(meta) = dst_meta {
                        if !meta.is_file() {
                            return Err(format!("目标路径已存在非普通文件: {to_mv}"));
                        }
                        move_to_trash(
                            &db_mv,
                            &fid_mv,
                            &fname_mv,
                            &to_mv,
                            &dst,
                            "overwrite",
                        )?;
                        move_distinct_file(&src, &dst)?;
                    } else {
                        move_distinct_file(&src, &dst)?;
                    }
                    set_file_mtime_and_exec(&dst, mtime_mv, exec_mv);
                    rt_mv.suppress_echo(&fid_mv, &from_mv, "");
                    rt_mv.suppress_echo(&fid_mv, &to_mv, &sha_mv);
                    Ok(true)
                })
                .await
                .map_err(|e| e.to_string())?;

                match move_outcome {
                    Err(err) => {
                        soft_errors.push(format!(
                            "本地移动文件失败 ({from_path} -> {to_path}): {err}"
                        ));
                    }
                    Ok(true) => {
                        let _ = delete_manifest_entry(db, &folder.id, &from_path);
                        let _ = upsert_manifest_entry(db, &folder.id, &entry);
                        acks.push(AckEntry {
                            rel_path: from_path.clone(),
                            entry_type: "file".to_string(),
                            size: 0,
                            mtime_ms: 0,
                            sha256: String::new(),
                            executable: false,
                            deleted: true,
                        });
                        acks.push(AckEntry {
                            rel_path: entry.rel_path.clone(),
                            entry_type: "file".to_string(),
                            size: entry.size,
                            mtime_ms: entry.mtime_ms,
                            sha256: entry.sha256.clone(),
                            executable: entry.executable,
                            deleted: false,
                        });
                        moved += 1;
                        record_sync_log(
                            db,
                            &folder.id,
                            "info",
                            "rename",
                            Some(&to_path),
                            entry.size,
                            Some(&format!("本地重命名自 {from_path}")),
                        );
                    }
                    Ok(false) => {}
                }
                done_files += 1;
            }
            SyncOp::MkdirRemote { rel_path } => {
                let res = client
                    .post(format!("{base_url}/v1/folders/{}/mkdir", folder.id))
                    .timeout(Duration::from_secs(30))
                    .bearer_auth(&peer.shared_token)
                    .header(SYNC_SESSION_HEADER, session_id)
                    .query(&[("path", rel_path.as_str())])
                    .send()
                    .await;
                if res.is_ok_and(|r| r.status().is_success()) {
                    let _ = upsert_manifest_entry(
                        db,
                        &folder.id,
                        &FileEntry {
                            rel_path,
                            entry_type: "dir".to_string(),
                            size: 0,
                            mtime_ms: 0,
                            sha256: String::new(),
                            executable: false,
                        },
                    );
                }
                done_files += 1;
            }
            SyncOp::MkdirLocal { rel_path } => {
                let rt_mk = Arc::clone(runtime);
                let root_mk = PathBuf::from(&folder.local_path);
                let fid_mk = folder.id.clone();
                let rel_mk = rel_path.clone();
                let created = tokio::task::spawn_blocking(move || -> bool {
                    let Ok(abs) = resolve_safe_path(&root_mk, &rel_mk) else {
                        return false;
                    };
                    rt_mk.suppress_echo(&fid_mk, &rel_mk, "");
                    let ok = fs::create_dir_all(&abs).is_ok();
                    if ok {
                        rt_mk.suppress_echo(&fid_mk, &rel_mk, "");
                    }
                    ok
                })
                .await
                .unwrap_or(false);
                if created {
                    let e = FileEntry {
                        rel_path: rel_path.clone(),
                        entry_type: "dir".to_string(),
                        size: 0,
                        mtime_ms: 0,
                        sha256: String::new(),
                        executable: false,
                    };
                    let _ = upsert_manifest_entry(db, &folder.id, &e);
                    acks.push(AckEntry {
                        rel_path,
                        entry_type: "dir".to_string(),
                        size: 0,
                        mtime_ms: 0,
                        sha256: String::new(),
                        executable: false,
                        deleted: false,
                    });
                }
                done_files += 1;
            }
            SyncOp::Upload {
                rel_path,
                local: entry,
                remote_base_sha,
                reason,
            } => {
                emit_progress(
                    app,
                    SyncProgressEvent {
                        folder_id: folder.id.clone(),
                        folder_name: folder.name.clone(),
                        phase: "transferring".to_string(),
                        current_file: Some(rel_path.clone()),
                        done_files,
                        total_files,
                        done_bytes,
                        total_bytes,
                        message: None,
                    },
                );
                match resolve_safe_path_async(&folder.local_path, &rel_path).await {
                    Ok(abs) => {
                        match upload_file_to_peer(
                            client,
                            peer,
                            session_id,
                            &folder.id,
                            &folder.name,
                            &abs,
                            &rel_path,
                            &entry,
                            remote_base_sha.as_deref(),
                            false,
                            cancel,
                            lease_lost,
                            app,
                            done_files,
                            total_files,
                            &mut done_bytes,
                            total_bytes,
                        )
                        .await
                        {
                            Ok(n) => {
                                uploaded += 1;
                                transferred_bytes = transferred_bytes.saturating_add(n);
                                let _ = upsert_manifest_entry(db, &folder.id, &entry);
                                record_sync_log(
                                    db,
                                    &folder.id,
                                    "info",
                                    "upload",
                                    Some(&rel_path),
                                    entry.size,
                                    Some(&reason),
                                );
                            }
                            Err(e) if e == "CANCELLED" => continue,
                            Err(e) => {
                                failed_remote_write_folds.insert(rel_path.to_lowercase());
                                record_sync_log(db, &folder.id, "warn", "upload", Some(&rel_path), 0, Some(&e));
                                soft_errors.push(e);
                            }
                        }
                    }
                    Err(e) => {
                        failed_remote_write_folds.insert(rel_path.to_lowercase());
                        soft_errors.push(e);
                    }
                }
                done_files += 1;
            }
            SyncOp::Download {
                rel_path,
                remote: entry,
                local_base_sha,
                reason,
            } => {
                emit_progress(
                    app,
                    SyncProgressEvent {
                        folder_id: folder.id.clone(),
                        folder_name: folder.name.clone(),
                        phase: "transferring".to_string(),
                        current_file: Some(rel_path.clone()),
                        done_files,
                        total_files,
                        done_bytes,
                        total_bytes,
                        message: None,
                    },
                );
                match download_file_from_peer(
                    client,
                    db,
                    runtime,
                    peer,
                    folder,
                    &rel_path,
                    &rel_path,
                    &entry,
                    local_base_sha.as_deref(),
                    cancel,
                    app,
                    done_files,
                    total_files,
                    &mut done_bytes,
                    total_bytes,
                )
                .await
                {
                    Ok((n, final_mtime)) => {
                        downloaded += 1;
                        transferred_bytes = transferred_bytes.saturating_add(n);
                        let mut saved = entry.clone();
                        saved.mtime_ms = final_mtime;
                        let _ = upsert_manifest_entry(db, &folder.id, &saved);
                        acks.push(AckEntry {
                            rel_path: entry.rel_path,
                            entry_type: "file".to_string(),
                            size: entry.size,
                            mtime_ms: entry.mtime_ms,
                            sha256: entry.sha256,
                            executable: entry.executable,
                            deleted: false,
                        });
                        record_sync_log(
                            db,
                            &folder.id,
                            "info",
                            "download",
                            Some(&rel_path),
                            entry.size,
                            Some(&reason),
                        );
                    }
                    Err(e) if e == "CANCELLED" => continue,
                    Err(e) => {
                        failed_local_write_folds.insert(rel_path.to_lowercase());
                        record_sync_log(db, &folder.id, "warn", "download", Some(&rel_path), 0, Some(&e));
                        soft_errors.push(e);
                    }
                }
                done_files += 1;
            }
            SyncOp::DeleteRemote {
                rel_path,
                expected_sha,
                reason,
            } => {
                if failed_remote_write_folds.contains(&rel_path.to_lowercase()) {
                    record_sync_log(
                        db,
                        &folder.id,
                        "warn",
                        "delete",
                        Some(&rel_path),
                        0,
                        Some("同路径（忽略大小写）新版本上传失败，已保留对端旧文件"),
                    );
                    done_files += 1;
                    continue;
                }
                let resp = client
                    .delete(format!("{base_url}/v1/folders/{}/file", folder.id))
                    .timeout(Duration::from_secs(60))
                    .bearer_auth(&peer.shared_token)
                    .header(SYNC_SESSION_HEADER, session_id)
                    .query(&[
                        ("path", rel_path.as_str()),
                        ("expectedSha256", expected_sha.as_str()),
                    ])
                    .send()
                    .await;
                match resp {
                    Ok(r) if r.status().is_success() => {
                        deleted_remote += 1;
                        let _ = delete_manifest_entry(db, &folder.id, &rel_path);
                        record_sync_log(
                            db,
                            &folder.id,
                            "info",
                            "delete",
                            Some(&rel_path),
                            0,
                            Some(&format!("删除对端 ({reason})")),
                        );
                    }
                    Ok(r) => soft_errors.push(format!("删除对端 {rel_path} 失败: {}", read_error_body(r).await)),
                    Err(e) => soft_errors.push(format!("删除对端 {rel_path} 失败: {e}")),
                }
                done_files += 1;
            }
            SyncOp::DeleteLocal {
                rel_path,
                expected_sha,
                reason,
            } => {
                if failed_local_write_folds.contains(&rel_path.to_lowercase()) {
                    record_sync_log(
                        db,
                        &folder.id,
                        "warn",
                        "delete",
                        Some(&rel_path),
                        0,
                        Some("同路径（忽略大小写）新版本下载失败，已保留本地旧文件"),
                    );
                    done_files += 1;
                    continue;
                }
                let db_del = Arc::clone(db);
                let rt_del = Arc::clone(runtime);
                let root_del = PathBuf::from(&folder.local_path);
                let fid_del = folder.id.clone();
                let fname_del = folder.name.clone();
                let rel_del = rel_path.clone();
                let exp_del = expected_sha.clone();
                let del_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
                    let abs = resolve_safe_path(&root_del, &rel_del)?;
                    if abs.exists() && has_exact_case_entry(&root_del, &rel_del) {
                        let cur = compute_file_sha256(&abs).unwrap_or_default();
                        if !exp_del.is_empty() && cur != exp_del {
                            return Err(format!("本地文件已被修改，跳过删除: {rel_del}"));
                        }
                        rt_del.suppress_echo(&fid_del, &rel_del, "");
                        move_to_trash(&db_del, &fid_del, &fname_del, &rel_del, &abs, "delete")?;
                        rt_del.suppress_echo(&fid_del, &rel_del, "");
                    }
                    Ok(())
                })
                .await
                .map_err(|e| e.to_string())?;
                match del_res {
                    Ok(()) => {
                        deleted_local += 1;
                        let _ = delete_manifest_entry(db, &folder.id, &rel_path);
                        acks.push(AckEntry {
                            rel_path: rel_path.clone(),
                            entry_type: "file".to_string(),
                            size: 0,
                            mtime_ms: 0,
                            sha256: String::new(),
                            executable: false,
                            deleted: true,
                        });
                        record_sync_log(
                            db,
                            &folder.id,
                            "info",
                            "delete",
                            Some(&rel_path),
                            0,
                            Some(&format!("移入回收站 ({reason})")),
                        );
                    }
                    Err(e) => soft_errors.push(e),
                }
                done_files += 1;
            }
            SyncOp::RmdirRemote { rel_path } => {
                let _ = client
                    .post(format!("{base_url}/v1/folders/{}/rmdir", folder.id))
                    .timeout(Duration::from_secs(30))
                    .bearer_auth(&peer.shared_token)
                    .header(SYNC_SESSION_HEADER, session_id)
                    .query(&[("path", rel_path.as_str())])
                    .send()
                    .await;
                let _ = delete_manifest_entry(db, &folder.id, &rel_path);
                done_files += 1;
            }
            SyncOp::RmdirLocal { rel_path } => {
                let rt_rm = Arc::clone(runtime);
                let root_rm = PathBuf::from(&folder.local_path);
                let fid_rm = folder.id.clone();
                let rel_rm = rel_path.clone();
                let _ = tokio::task::spawn_blocking(move || {
                    if let Ok(abs) = resolve_safe_path(&root_rm, &rel_rm) {
                        rt_rm.suppress_echo(&fid_rm, &rel_rm, "");
                        if abs.is_dir() {
                            let _ = fs::remove_dir(&abs);
                        }
                        rt_rm.suppress_echo(&fid_rm, &rel_rm, "");
                    }
                })
                .await;
                let _ = delete_manifest_entry(db, &folder.id, &rel_path);
                acks.push(AckEntry {
                    rel_path,
                    entry_type: "dir".to_string(),
                    size: 0,
                    mtime_ms: 0,
                    sha256: String::new(),
                    executable: false,
                    deleted: true,
                });
                done_files += 1;
            }
            SyncOp::Conflict {
                rel_path,
                local: l_entry,
                remote: r_entry,
                reason,
            } => {
                if l_entry.entry_type != "file" || r_entry.entry_type != "file" {
                    conflicts += 1;
                    record_sync_log(db, &folder.id, "warn", "conflict", Some(&rel_path), 0, Some(&reason));
                    soft_errors.push(format!("文件与目录类型冲突，请手动处理: {rel_path}"));
                    done_files += 1;
                    continue;
                }
                let is_case_collision = l_entry.rel_path != r_entry.rel_path;
                let local_path_rel = l_entry.rel_path.clone();
                let remote_path_rel = r_entry.rel_path.clone();
                let local_wins = match effective_policy {
                    "prefer_local" => true,
                    "prefer_remote" => false,
                    _ => l_entry.mtime_ms >= r_entry.mtime_ms,
                };
                match effective_policy {
                    "manual" => {
                        conflicts += 1;
                        record_sync_log(
                            db,
                            &folder.id,
                            "warn",
                            "conflict",
                            Some(&rel_path),
                            0,
                            Some("跳过冲突文件（策略：手动处理）"),
                        );
                    }
                    "newer_wins" | "prefer_local" | "prefer_remote" => {
                        if local_wins {
                            if let Ok(abs) = resolve_safe_path_async(&folder.local_path, &local_path_rel).await {
                                match upload_file_to_peer(
                                    client,
                                    peer,
                                    session_id,
                                    &folder.id,
                                    &folder.name,
                                    &abs,
                                    &local_path_rel,
                                    &l_entry,
                                    Some(r_entry.sha256.as_str()),
                                    false,
                                    cancel,
                                    lease_lost,
                                    app,
                                    done_files,
                                    total_files,
                                    &mut done_bytes,
                                    total_bytes,
                                )
                                .await
                                {
                                    Ok(n) => {
                                        uploaded += 1;
                                        transferred_bytes += n;
                                        let _ = upsert_manifest_entry(db, &folder.id, &l_entry);
                                        if is_case_collision {
                                            let del_res = client
                                                .delete(format!("{base_url}/v1/folders/{}/file", folder.id))
                                                .timeout(Duration::from_secs(60))
                                                .bearer_auth(&peer.shared_token)
                                                .header(SYNC_SESSION_HEADER, session_id)
                                                .query(&[
                                                    ("path", remote_path_rel.as_str()),
                                                    ("expectedSha256", r_entry.sha256.as_str()),
                                                ])
                                                .send()
                                                .await;
                                            match del_res {
                                                Ok(r) if r.status().is_success() => {
                                                    let _ = delete_manifest_entry(db, &folder.id, &remote_path_rel);
                                                }
                                                Ok(r) => soft_errors.push(format!(
                                                    "清理对端大小写冲突旧文件失败: {}",
                                                    read_error_body(r).await
                                                )),
                                                Err(e) => soft_errors.push(format!(
                                                    "清理对端大小写冲突旧文件失败: {e}"
                                                )),
                                            }
                                        }
                                        record_sync_log(
                                            db,
                                            &folder.id,
                                            "warn",
                                            "conflict",
                                            Some(&local_path_rel),
                                            l_entry.size,
                                            Some("冲突自动解决：保留本地版本（对端旧版已入回收站）"),
                                        );
                                    }
                                    Err(e) => soft_errors.push(e),
                                }
                            }
                        } else {
                            match download_file_from_peer(
                                client,
                                db,
                                runtime,
                                peer,
                                folder,
                                &remote_path_rel,
                                &remote_path_rel,
                                &r_entry,
                                Some(l_entry.sha256.as_str()),
                                cancel,
                                app,
                                done_files,
                                total_files,
                                &mut done_bytes,
                                total_bytes,
                            )
                            .await
                            {
                                Ok((n, fm)) => {
                                    downloaded += 1;
                                    transferred_bytes += n;
                                    let mut saved = r_entry.clone();
                                    saved.mtime_ms = fm;
                                    let _ = upsert_manifest_entry(db, &folder.id, &saved);
                                    acks.push(AckEntry {
                                        rel_path: r_entry.rel_path,
                                        entry_type: "file".to_string(),
                                        size: r_entry.size,
                                        mtime_ms: r_entry.mtime_ms,
                                        sha256: r_entry.sha256,
                                        executable: r_entry.executable,
                                        deleted: false,
                                    });
                                    if is_case_collision {
                                        let db_cc = Arc::clone(db);
                                        let rt_cc = Arc::clone(runtime);
                                        let root_cc = PathBuf::from(&folder.local_path);
                                        let fid_cc = folder.id.clone();
                                        let fname_cc = folder.name.clone();
                                        let lrel_cc = local_path_rel.clone();
                                        let lsha_cc = l_entry.sha256.clone();
                                        let clean_res = tokio::task::spawn_blocking(move || -> Result<(), String> {
                                            if let Ok(l_abs) = resolve_safe_path(&root_cc, &lrel_cc) {
                                                if l_abs.exists() && has_exact_case_entry(&root_cc, &lrel_cc) {
                                                    if compute_file_sha256(&l_abs).ok().as_deref()
                                                        != Some(lsha_cc.as_str())
                                                    {
                                                        return Err(format!(
                                                            "本地大小写冲突旧文件在下载期间被修改，已跳过清理: {lrel_cc}"
                                                        ));
                                                    }
                                                    rt_cc.suppress_echo(&fid_cc, &lrel_cc, "");
                                                    move_to_trash(
                                                        &db_cc,
                                                        &fid_cc,
                                                        &fname_cc,
                                                        &lrel_cc,
                                                        &l_abs,
                                                        "overwrite",
                                                    )?;
                                                    rt_cc.suppress_echo(&fid_cc, &lrel_cc, "");
                                                }
                                            }
                                            Ok(())
                                        })
                                        .await
                                        .map_err(|e| e.to_string())?;
                                        match clean_res {
                                            Ok(()) => {
                                                let _ = delete_manifest_entry(db, &folder.id, &local_path_rel);
                                                acks.push(AckEntry {
                                                    rel_path: local_path_rel.clone(),
                                                    entry_type: "file".to_string(),
                                                    size: 0,
                                                    mtime_ms: 0,
                                                    sha256: String::new(),
                                                    executable: false,
                                                    deleted: true,
                                                });
                                            }
                                            Err(e) => soft_errors.push(e),
                                        }
                                    }
                                    record_sync_log(
                                        db,
                                        &folder.id,
                                        "warn",
                                        "conflict",
                                        Some(&remote_path_rel),
                                        r_entry.size,
                                        Some("冲突自动解决：保留远端版本（本地旧版已入回收站）"),
                                    );
                                }
                                Err(e) => soft_errors.push(e),
                            }
                        }
                    }
                    _ if is_case_collision => {
                        // Safe `keep_both` for case-fold collisions (e.g. `B.txt` vs `b.txt`):
                        // preserve each side's original file untouched and mirror conflict copies once per content pair.
                        conflicts += 1;
                        let db_chk = Arc::clone(db);
                        let rt_chk = Arc::clone(runtime);
                        let root_chk = PathBuf::from(&folder.local_path);
                        let fid_chk = folder.id.clone();
                        let lrel_chk = local_path_rel.clone();
                        let lentry_chk = l_entry.clone();
                        let rrel_chk = remote_path_rel.clone();
                        let rsha_chk = r_entry.sha256.clone();
                        let already_exists = tokio::task::spawn_blocking(move || {
                            has_existing_case_conflict(
                                &db_chk,
                                &rt_chk,
                                &root_chk,
                                &fid_chk,
                                (&lrel_chk, &lentry_chk),
                                (&rrel_chk, &rsha_chk),
                            )
                        })
                        .await
                        .unwrap_or(false);
                        if !already_exists {
                            let now_ms = chrono::Utc::now().timestamp_millis();
                            let local_conflict_rel =
                                make_conflict_rel_path(&remote_path_rel, &remote_name, now_ms);
                            let remote_conflict_rel =
                                make_conflict_rel_path(&local_path_rel, &cfg.device_name, now_ms);
                            match download_file_from_peer(
                                client,
                                db,
                                runtime,
                                peer,
                                folder,
                                &remote_path_rel,
                                &local_conflict_rel,
                                &r_entry,
                                None,
                                cancel,
                                app,
                                done_files,
                                total_files,
                                &mut done_bytes,
                                total_bytes,
                            )
                            .await
                            {
                                Ok((n, _)) => {
                                    transferred_bytes += n;
                                    record_conflict_row(
                                        db,
                                        &folder.id,
                                        &local_path_rel,
                                        &local_conflict_rel,
                                    );
                                    runtime.record_case_conflict(
                                        folder.id.clone(),
                                        local_path_rel.clone(),
                                        remote_path_rel.clone(),
                                        l_entry.sha256.clone(),
                                        r_entry.sha256.clone(),
                                    );
                                    if let Ok(l_abs) = resolve_safe_path_async(&folder.local_path, &local_path_rel).await {
                                        let mut dummy_done = done_bytes;
                                        let _ = upload_file_to_peer(
                                            client,
                                            peer,
                                            session_id,
                                            &folder.id,
                                            &folder.name,
                                            &l_abs,
                                            &remote_conflict_rel,
                                            &l_entry,
                                            None,
                                            true,
                                            cancel,
                                            lease_lost,
                                            app,
                                            done_files,
                                            total_files,
                                            &mut dummy_done,
                                            total_bytes,
                                        )
                                        .await;
                                    }
                                    record_sync_log(
                                        db,
                                        &folder.id,
                                        "warn",
                                        "conflict",
                                        Some(&local_path_rel),
                                        r_entry.size,
                                        Some(&format!(
                                            "大小写冲突已保留双份（{reason} -> {local_conflict_rel}）"
                                        )),
                                    );
                                }
                                Err(e) => soft_errors.push(e),
                            }
                        }
                    }
                    _ => {
                        // Default safe policy: `keep_both` — preserve canonical newer file + create conflict copy on BOTH Macs.
                        let now_ms = chrono::Utc::now().timestamp_millis();
                        conflicts += 1;
                        if local_wins {
                            let conflict_rel = make_conflict_rel_path(&rel_path, &remote_name, now_ms);
                            // 1) Download remote losing version into local conflict file.
                            let dl = download_file_from_peer(
                                client,
                                db,
                                runtime,
                                peer,
                                folder,
                                &rel_path,
                                &conflict_rel,
                                &r_entry,
                                None,
                                cancel,
                                app,
                                done_files,
                                total_files,
                                &mut done_bytes,
                                total_bytes,
                            )
                            .await;
                            if let Ok((n, _)) = dl {
                                transferred_bytes += n;
                                // 2) Ask remote to keep a local copy of its losing version under the exact same conflict filename.
                                let _ = client
                                    .post(format!("{base_url}/v1/folders/{}/copy-by-hash", folder.id))
                                    .timeout(Duration::from_secs(120))
                                    .bearer_auth(&peer.shared_token)
                                    .header(SYNC_SESSION_HEADER, session_id)
                                    .json(&CopyByHashRequest {
                                        from_path: rel_path.clone(),
                                        to_path: conflict_rel.clone(),
                                        sha256: r_entry.sha256.clone(),
                                        move_file: false,
                                        mtime_ms: r_entry.mtime_ms,
                                        executable: r_entry.executable,
                                        skip_manifest: Some(true),
                                    })
                                    .send()
                                    .await;
                                // 3) Push winning local file to remote canonical path.
                                if let Ok(abs) = resolve_safe_path_async(&folder.local_path, &rel_path).await {
                                    match upload_file_to_peer(
                                        client,
                                        peer,
                                        session_id,
                                        &folder.id,
                                        &folder.name,
                                        &abs,
                                        &rel_path,
                                        &l_entry,
                                        Some(&r_entry.sha256),
                                        false,
                                        cancel,
                                        lease_lost,
                                        app,
                                        done_files,
                                        total_files,
                                        &mut done_bytes,
                                        total_bytes,
                                    )
                                    .await
                                    {
                                        Ok(up_n) => {
                                            transferred_bytes += up_n;
                                            let _ = upsert_manifest_entry(db, &folder.id, &l_entry);
                                            record_conflict_row(db, &folder.id, &rel_path, &conflict_rel);
                                            record_sync_log(
                                                db,
                                                &folder.id,
                                                "warn",
                                                "conflict",
                                                Some(&rel_path),
                                                r_entry.size,
                                                Some(&format!("已保留双份：{conflict_rel}")),
                                            );
                                        }
                                        Err(e) => soft_errors.push(e),
                                    }
                                }
                            } else if let Err(e) = dl {
                                soft_errors.push(e);
                            }
                        } else {
                            let conflict_rel = make_conflict_rel_path(&rel_path, &cfg.device_name, now_ms);
                            let rt_cp = Arc::clone(runtime);
                            let root_cp = PathBuf::from(&folder.local_path);
                            let fid_cp = folder.id.clone();
                            let rel_cp = rel_path.clone();
                            let crel_cp = conflict_rel.clone();
                            let lsha_cp = l_entry.sha256.clone();
                            let lmtime_cp = l_entry.mtime_ms;
                            let lexec_cp = l_entry.executable;
                            let copy_res = tokio::task::spawn_blocking(move || -> Result<Option<PathBuf>, String> {
                                let (Ok(l_abs), Ok(c_abs)) = (
                                    resolve_safe_path(&root_cp, &rel_cp),
                                    resolve_safe_path(&root_cp, &crel_cp),
                                ) else {
                                    return Ok(None);
                                };
                                if let Some(p) = c_abs.parent() {
                                    let _ = fs::create_dir_all(p);
                                }
                                rt_cp.suppress_echo(&fid_cp, &crel_cp, &lsha_cp);
                                fs::copy(&l_abs, &c_abs)
                                    .map_err(|e| format!("备份本地冲突副本失败: {e}"))?;
                                set_file_mtime_and_exec(&c_abs, lmtime_cp, lexec_cp);
                                rt_cp.suppress_echo(&fid_cp, &crel_cp, &lsha_cp);
                                Ok(Some(c_abs))
                            })
                            .await
                            .map_err(|e| e.to_string())?;

                            match copy_res {
                                Err(e) => soft_errors.push(e),
                                Ok(None) => {}
                                Ok(Some(c_abs)) => {
                                    // Mirror conflict copy to peer (skip_manifest=true because conflict files are ignored).
                                    let mut dummy_done = done_bytes;
                                    let _ = upload_file_to_peer(
                                        client,
                                        peer,
                                        session_id,
                                        &folder.id,
                                        &folder.name,
                                        &c_abs,
                                        &conflict_rel,
                                        &l_entry,
                                        None,
                                        true,
                                        cancel,
                                        lease_lost,
                                        app,
                                        done_files,
                                        total_files,
                                        &mut dummy_done,
                                        total_bytes,
                                    )
                                    .await;
                                    match download_file_from_peer(
                                        client,
                                        db,
                                        runtime,
                                        peer,
                                        folder,
                                        &rel_path,
                                        &rel_path,
                                        &r_entry,
                                        Some(&l_entry.sha256),
                                        cancel,
                                        app,
                                        done_files,
                                        total_files,
                                        &mut done_bytes,
                                        total_bytes,
                                    )
                                    .await
                                    {
                                        Ok((n, fm)) => {
                                            transferred_bytes += n;
                                            let mut saved = r_entry.clone();
                                            saved.mtime_ms = fm;
                                            let _ = upsert_manifest_entry(db, &folder.id, &saved);
                                            acks.push(AckEntry {
                                                rel_path: r_entry.rel_path,
                                                entry_type: "file".to_string(),
                                                size: r_entry.size,
                                                mtime_ms: r_entry.mtime_ms,
                                                sha256: r_entry.sha256,
                                                executable: r_entry.executable,
                                                deleted: false,
                                            });
                                            record_conflict_row(db, &folder.id, &rel_path, &conflict_rel);
                                            record_sync_log(
                                                db,
                                                &folder.id,
                                                "warn",
                                                "conflict",
                                                Some(&rel_path),
                                                l_entry.size,
                                                Some(&format!("已保留双份：{conflict_rel}")),
                                            );
                                        }
                                        Err(e) => soft_errors.push(e),
                                    }
                                }
                            }
                        }
                    }
                }
                done_files += 1;
            }
        }

        if acks.len() >= 100 {
            flush_acks(db, client, base_url, peer, &folder.id, session_id, &mut acks).await;
        }
    }

    flush_acks(db, client, base_url, peer, &folder.id, session_id, &mut acks).await;

    // Prune expired / over-quota trash items in background without holding up sync completion.
    let db_prune = Arc::clone(db);
    let trash_retention_days = cfg.trash_retention_days;
    let trash_max_mb = cfg.trash_max_mb;
    tokio::task::spawn_blocking(move || {
        let _ = prune_trash(&db_prune, trash_retention_days, trash_max_mb);
    });

    let pending_conflicts = count_conflicts_fast(db, Some(&folder.id));
    let status = if !soft_errors.is_empty() {
        "error"
    } else if conflicts > 0 || pending_conflicts > 0 {
        "conflict"
    } else {
        "ok"
    };

    let message = if !soft_errors.is_empty() {
        format!(
            "部分文件同步失败（{} 项）：{}",
            soft_errors.len(),
            soft_errors[0]
        )
    } else if uploaded == 0
        && downloaded == 0
        && deleted_remote == 0
        && deleted_local == 0
        && moved == 0
        && conflicts == 0
    {
        "双端文件已完全一致".to_string()
    } else {
        let mut summary = Vec::new();
        if uploaded > 0 {
            summary.push(format!("上传 {uploaded}"));
        }
        if downloaded > 0 {
            summary.push(format!("下载 {downloaded}"));
        }
        if moved > 0 {
            summary.push(format!("移动 {moved}"));
        }
        if deleted_remote + deleted_local > 0 {
            summary.push(format!("删除 {}", deleted_remote + deleted_local));
        }
        if conflicts > 0 {
            summary.push(format!("冲突 {conflicts}"));
        }
        format!("同步完成：{}", summary.join("、"))
    };

    Ok(SyncRunResult {
        folder_id: folder.id.clone(),
        status: status.to_string(),
        uploaded,
        downloaded,
        deleted_remote,
        deleted_local,
        moved,
        conflicts,
        transferred_bytes,
        duration_ms: started.elapsed().as_millis() as u64,
        message,
        plan: None,
    })
}

async fn flush_acks(
    db: &Database,
    client: &Client,
    base_url: &str,
    peer: &PeerRow,
    folder_id: &str,
    session_id: &str,
    acks: &mut Vec<AckEntry>,
) {
    if acks.is_empty() {
        return;
    }
    let batch = std::mem::take(acks);
    let count = batch.len();
    match client
        .post(format!("{base_url}/v1/folders/{folder_id}/ack"))
        .timeout(Duration::from_secs(60))
        .bearer_auth(&peer.shared_token)
        .header(SYNC_SESSION_HEADER, session_id)
        .json(&AckRequest { entries: batch })
        .send()
        .await
    {
        Ok(resp) if resp.status().is_success() => {}
        Ok(resp) => {
            let err = read_error_body(resp).await;
            record_sync_log(
                db,
                folder_id,
                "warn",
                "ack",
                None,
                0,
                Some(&format!("回写对端同步清单确认失败 ({count} 项): {err}")),
            );
        }
        Err(e) => {
            record_sync_log(
                db,
                folder_id,
                "warn",
                "ack",
                None,
                0,
                Some(&format!("回写对端同步清单确认失败 ({count} 项): {e}")),
            );
        }
    }
}

// ── File Watcher & Periodic Scheduler ───────────────────────────────────────

pub fn schedule_debounced_folder_sync(app: AppHandle, folder_id: String) {
    let state = app.state::<AppState>();
    if state.sync_runtime.scheduler_stop.load(Ordering::SeqCst) {
        return;
    }
    // If a sync is already active for this folder, mark it dirty so a single follow-up sync
    // runs once the active run finishes (without spawning extra debounce tasks).
    if state
        .sync_runtime
        .active_syncs
        .lock()
        .map(|m| m.contains_key(&folder_id))
        .unwrap_or(false)
    {
        if let Ok(mut dirty) = state.sync_runtime.dirty_while_syncing.lock() {
            dirty.insert(folder_id);
        }
        return;
    }

    let deadline = Instant::now() + Duration::from_millis(WATCH_DEBOUNCE_MS);
    let should_spawn = {
        let Ok(mut map) = state.sync_runtime.debounce_deadlines.lock() else {
            return;
        };
        let already_scheduled = map.contains_key(&folder_id);
        map.insert(folder_id.clone(), deadline);
        !already_scheduled
    };
    if !should_spawn {
        return;
    }

    tauri::async_runtime::spawn(async move {
        loop {
            let next_deadline = {
                let state = app.state::<AppState>();
                if state.sync_runtime.scheduler_stop.load(Ordering::SeqCst) {
                    if let Ok(mut map) = state.sync_runtime.debounce_deadlines.lock() {
                        map.remove(&folder_id);
                    }
                    return;
                }
                let Ok(mut map) = state.sync_runtime.debounce_deadlines.lock() else {
                    return;
                };
                match map.get(&folder_id).copied() {
                    Some(d) if Instant::now() < d => Some(d),
                    Some(_) => {
                        map.remove(&folder_id);
                        None
                    }
                    None => return,
                }
            };
            if let Some(d) = next_deadline {
                let wait = d.saturating_duration_since(Instant::now());
                if !wait.is_zero() {
                    tokio::time::sleep(wait).await;
                }
            } else {
                break;
            }
        }

        let state = app.state::<AppState>();
        if state.sync_runtime.scheduler_stop.load(Ordering::SeqCst) {
            return;
        }
        // If another sync started while we were debouncing, hand off via `dirty_while_syncing`.
        if state
            .sync_runtime
            .active_syncs
            .lock()
            .map(|m| m.contains_key(&folder_id))
            .unwrap_or(false)
        {
            if let Ok(mut dirty) = state.sync_runtime.dirty_while_syncing.lock() {
                dirty.insert(folder_id);
            }
            return;
        }
        let db = Arc::clone(&state.db);
        let rt = Arc::clone(&state.sync_runtime);
        let db_cfg = Arc::clone(&db);
        let enabled = tokio::task::spawn_blocking(move || db_cfg.load_settings().sync.enabled)
            .await
            .unwrap_or(false);
        if !enabled {
            return;
        }
        let _ = execute_folder_sync(db, rt, Some(app.clone()), &folder_id, false, None).await;
    });
}

pub fn rebuild_watchers(app: &AppHandle) {
    let state = app.state::<AppState>();
    let enabled = state.db.load_settings().sync.enabled;
    let mut new_watchers: Vec<RecommendedWatcher> = Vec::new();

    if enabled {
        let folders = load_all_folder_rows(&state.db).unwrap_or_default();
        for f in folders {
            if f.paused || !f.watch_enabled || f.mode == "receive_only" {
                continue;
            }
            let root = PathBuf::from(&f.local_path);
            if !root.is_dir() {
                continue;
            }
            let matcher = state
                .sync_runtime
                .get_or_compile_ignore_matcher(&f.id, &root, &f.ignore_patterns);
            let fid = f.id.clone();
            let app_cb = app.clone();
            let rt_cb = Arc::clone(&state.sync_runtime);
            let root_cb = fs::canonicalize(&root).unwrap_or_else(|_| root.clone());

            let res = notify::recommended_watcher(move |event_res: notify::Result<notify::Event>| {
                let Ok(evt) = event_res else {
                    return;
                };
                if matches!(evt.kind, EventKind::Access(_)) {
                    return;
                }
                let mut should_trigger = false;
                for p in &evt.paths {
                    let rel_opt = strip_path_prefix_cross_platform(p, &root_cb)
                        .or_else(|| strip_path_prefix_cross_platform(p, Path::new(&f.local_path)));
                    let Some(rel) = rel_opt else {
                        continue;
                    };
                    let Some(parts) = rel
                        .components()
                        .map(|c| c.as_os_str().to_str())
                        .collect::<Option<Vec<_>>>()
                    else {
                        continue;
                    };
                    let raw = parts.join("/");
                    if raw.is_empty() {
                        continue;
                    }
                    let Ok(norm) = normalize_and_validate_rel_path(&raw) else {
                        continue;
                    };
                    if is_protected_ignore_file(&norm) || matcher.is_match(&norm) {
                        continue;
                    }
                    if rt_cb.is_echo_suppressed(&fid, &norm) {
                        continue;
                    }
                    should_trigger = true;
                    break;
                }
                if should_trigger {
                    schedule_debounced_folder_sync(app_cb.clone(), fid.clone());
                }
            });

            if let Ok(mut w) = res {
                if w.watch(&root, RecursiveMode::Recursive).is_ok() {
                    new_watchers.push(w);
                }
            }
        }
    }

    if let Ok(mut guard) = state.sync_runtime.watchers.lock() {
        *guard = new_watchers;
    };
}

pub fn spawn_scheduler(app: AppHandle) {
    // Invoked unconditionally by `init_sync_background` on startup: recover any folders left
    // stuck in `last_status = 'syncing'` after an unexpected crash or quit.
    reset_stale_syncing_folders(&app.state::<AppState>().db);
    let stop = Arc::clone(&app.state::<AppState>().sync_runtime.scheduler_stop);
    tauri::async_runtime::spawn(async move {
        let mut prev_online: HashSet<String> = HashSet::new();
        let mut tick_count: u64 = 0;
        loop {
            if stop.load(Ordering::SeqCst) {
                break;
            }
            tokio::time::sleep(Duration::from_secs(30)).await;
            if stop.load(Ordering::SeqCst) {
                break;
            }
            tick_count = tick_count.wrapping_add(1);

            let state = app.state::<AppState>();
            let db = Arc::clone(&state.db);
            let rt = Arc::clone(&state.sync_runtime);

            let db_load = Arc::clone(&db);
            let Ok((cfg_enabled, peers, folders)) = tokio::task::spawn_blocking(move || {
                let enabled = db_load.load_settings().sync.enabled;
                if !enabled {
                    return (false, HashMap::new(), Vec::new());
                }
                let peers: HashMap<String, PeerRow> = load_all_peers(&db_load)
                    .unwrap_or_default()
                    .into_iter()
                    .map(|p| (p.id.clone(), p))
                    .collect();
                let folders = load_all_folder_rows(&db_load).unwrap_or_default();
                (true, peers, folders)
            })
            .await
            else {
                continue;
            };

            if !cfg_enabled {
                prev_online.clear();
                continue;
            }

            let server_bound = rt
                .server_bind_addr
                .lock()
                .map(|g| g.is_some())
                .unwrap_or(false);
            let cached_ts_running = rt
                .cached_tailscale
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|c| c.running))
                .unwrap_or(false);
            let has_folder_error = folders
                .iter()
                .any(|f| !f.paused && f.last_status == "error");

            // Avoid spawning `tailscale status` every 30s when healthy: stretch to 120s (every 4th tick),
            // while retaining 30s probing when unbound, offline, or recovering from folder errors.
            let should_probe_tailscale =
                !server_bound || !cached_ts_running || has_folder_error || tick_count % 4 == 0;
            if should_probe_tailscale {
                let _ = start_or_reconfigure_server(
                    Arc::clone(&db),
                    Arc::clone(&rt),
                    Some(app.clone()),
                )
                .await;
            }

            let cur_online = rt
                .cached_tailscale
                .lock()
                .ok()
                .and_then(|g| g.as_ref().map(|c| c.online_peer_keys.clone()))
                .unwrap_or_default();

            let newly_online: HashSet<String> = cur_online.difference(&prev_online).cloned().collect();
            prev_online = cur_online;

            let now_ms = chrono::Utc::now().timestamp_millis();

            for f in folders {
                if f.paused {
                    continue;
                }
                let is_active = rt
                    .active_syncs
                    .lock()
                    .map(|m| m.contains_key(&f.id))
                    .unwrap_or(false);
                if is_active {
                    continue;
                }
                // Don't auto-bypass a mass-delete guard block until user explicitly approves.
                if f.last_status == "guard_blocked" {
                    continue;
                }
                let peer_came_online = peers.get(&f.peer_id).is_some_and(|p| {
                    p.tailscale_node_id
                        .as_deref()
                        .is_some_and(|id| newly_online.contains(id))
                        || newly_online.contains(&p.address)
                });
                let interval_due = f.interval_secs > 0
                    && now_ms - f.last_sync_at.unwrap_or(0) >= (f.interval_secs as i64) * 1000;

                if peer_came_online || interval_due {
                    let db_run = Arc::clone(&db);
                    let rt_run = Arc::clone(&rt);
                    let app_run = app.clone();
                    let fid = f.id.clone();
                    // Concurrency across due folders is bounded inside `execute_folder_sync` by `folder_sync_sem`.
                    tauri::async_runtime::spawn(async move {
                        let _ = execute_folder_sync(db_run, rt_run, Some(app_run), &fid, false, None).await;
                    });
                }
            }
        }
    });
}

#[cfg(test)]
mod tests {
    use super::*;

    #[tokio::test]
    async fn end_to_end_two_node_bidirectional_sync() {
        let root_tmp = std::env::temp_dir().join(format!("doraemon-e2e-{}", uuid::Uuid::new_v4()));
        let db_dir_a = root_tmp.join("db_a");
        let db_dir_b = root_tmp.join("db_b");
        let sync_a = root_tmp.join("folder_a");
        let sync_b = root_tmp.join("folder_b");
        fs::create_dir_all(&sync_a).unwrap();
        fs::create_dir_all(&sync_b).unwrap();

        let db_a = Arc::new(Database::open(db_dir_a).unwrap());
        let db_b = Arc::new(Database::open(db_dir_b).unwrap());
        let rt_a = Arc::new(SyncRuntime::new());
        let rt_b = Arc::new(SyncRuntime::new());

        let addr_a = spawn_http_server(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "127.0.0.1:0".parse().unwrap(),
            true,
        )
        .await
        .unwrap();
        let addr_b = spawn_http_server(
            Arc::clone(&db_b),
            Arc::clone(&rt_b),
            None,
            "127.0.0.1:0".parse().unwrap(),
            true,
        )
        .await
        .unwrap();

        // 1. Pair Mac A -> Mac B using 6-digit single-use code.
        let pairing = create_pairing_code(&db_b, &rt_b).unwrap();
        // Invalid code fails.
        assert!(pair_with_peer(
            &db_a,
            &rt_a,
            addr_b.ip().to_string(),
            addr_b.port(),
            if pairing.code == "000000" { "111111" } else { "000000" }.to_string(),
            None
        )
        .await
        .is_err());
        let peer_b = pair_with_peer(
            &db_a,
            &rt_a,
            addr_b.ip().to_string(),
            addr_b.port(),
            pairing.code,
            None,
        )
        .await
        .unwrap();
        let peers_on_b = list_peers(&db_b).unwrap();
        assert_eq!(peers_on_b.len(), 1);
        let peer_a_id = peers_on_b[0].id.clone();

        // Unauthenticated request rejected with 401.
        let raw_client = crate::http::sync_http_client();
        let unauth = raw_client
            .get(format!("http://{addr_b}/v1/ping"))
            .timeout(Duration::from_secs(5))
            .bearer_auth("wrong-token")
            .send()
            .await
            .unwrap();
        assert_eq!(unauth.status().as_u16(), 401);

        // 2. Bind shared folder on both nodes (also verify peer discovery).
        let folder_a = upsert_folder(
            &db_a,
            SyncFolderInput {
                id: Some("shared-notes".to_string()),
                peer_id: peer_b.id.clone(),
                name: "Notes".to_string(),
                local_path: sync_a.to_string_lossy().to_string(),
                mode: "bidirectional".to_string(),
                conflict_policy: "keep_both".to_string(),
                ignore_patterns: vec!["*.tmp".to_string()],
                watch_enabled: false,
                interval_secs: 0,
                paused: false,
            },
        )
        .unwrap();
        let offers = list_remote_folders(&db_b, &peer_a_id).await.unwrap();
        assert_eq!(offers.len(), 1);
        assert_eq!(offers[0].id, "shared-notes");

        upsert_folder(
            &db_b,
            SyncFolderInput {
                id: Some(folder_a.id.clone()),
                peer_id: peer_a_id,
                name: "Notes".to_string(),
                local_path: sync_b.to_string_lossy().to_string(),
                mode: "bidirectional".to_string(),
                conflict_policy: "keep_both".to_string(),
                ignore_patterns: vec!["*.tmp".to_string()],
                watch_enabled: false,
                interval_secs: 0,
                paused: false,
            },
        )
        .unwrap();

        // 3. Initial sync: unique files on A and B + a 5 MiB chunked file + ignored file.
        fs::write(sync_a.join("from_a.txt"), "hello from mac A").unwrap();
        fs::write(sync_a.join("ignored.tmp"), "skip me").unwrap();
        fs::write(sync_b.join("from_b.txt"), "hello from mac B").unwrap();
        let big_data: Vec<u8> = (0..(5 * 1024 * 1024 + 137))
            .map(|i| ((i * 31 + 7) % 251) as u8)
            .collect();
        fs::write(sync_a.join("big.bin"), &big_data).unwrap();

        let r1 = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "shared-notes",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(r1.status, "ok");
        assert_eq!(fs::read_to_string(sync_b.join("from_a.txt")).unwrap(), "hello from mac A");
        assert_eq!(fs::read_to_string(sync_a.join("from_b.txt")).unwrap(), "hello from mac B");
        assert!(!sync_b.join("ignored.tmp").exists());
        assert_eq!(fs::read(sync_b.join("big.bin")).unwrap(), big_data);

        // 4. Rename big.bin on A -> zero-transfer move on B.
        fs::rename(sync_a.join("big.bin"), sync_a.join("big_moved.bin")).unwrap();
        let r2 = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "shared-notes",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(r2.moved, 1);
        assert_eq!(r2.transferred_bytes, 0);
        assert!(!sync_b.join("big.bin").exists());
        assert!(sync_b.join("big_moved.bin").exists());

        // 5. Delete from_a.txt on B (initiated from B!) -> moves to trash on A & restorable.
        fs::remove_file(sync_b.join("from_a.txt")).unwrap();
        let r3 = execute_folder_sync(
            Arc::clone(&db_b),
            Arc::clone(&rt_b),
            None,
            "shared-notes",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(r3.deleted_remote, 1);
        assert!(!sync_a.join("from_a.txt").exists());
        let trash_a = list_trash(&db_a, Some("shared-notes"), 20).unwrap();
        assert_eq!(trash_a.len(), 1);
        trash::restore_trash_item(&db_a, &trash_a[0].id).unwrap();
        assert_eq!(fs::read_to_string(sync_a.join("from_a.txt")).unwrap(), "hello from mac A");

        // 6. Concurrent edit conflict on from_b.txt -> keep_both preserves both without loss.
        fs::write(sync_a.join("from_b.txt"), "version A").unwrap();
        std::thread::sleep(Duration::from_millis(20));
        fs::write(sync_b.join("from_b.txt"), "version B newer").unwrap();
        let r4 = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "shared-notes",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(r4.status, "conflict");
        assert_eq!(r4.conflicts, 1);
        assert_eq!(fs::read_to_string(sync_a.join("from_b.txt")).unwrap(), "version B newer");
        let conflicts_a = list_conflicts(&db_a, Some("shared-notes")).unwrap();
        assert_eq!(conflicts_a.len(), 1);
        assert_eq!(
            fs::read_to_string(sync_a.join(&conflicts_a[0].conflict_path)).unwrap(),
            "version A"
        );
        // Same conflict copy mirrored on B.
        assert!(sync_b.join(&conflicts_a[0].conflict_path).exists());

        let _ = addr_a;
        rt_a.shutdown();
        rt_b.shutdown();
        let _ = fs::remove_dir_all(&root_tmp);
    }

    #[tokio::test]
    async fn e2e_case_rename_collision_trash_and_security_guards() {
        let root_tmp =
            std::env::temp_dir().join(format!("doraemon-e2e-sec-{}", uuid::Uuid::new_v4()));
        let sync_a = root_tmp.join("folder_a");
        let sync_b = root_tmp.join("folder_b");
        fs::create_dir_all(&sync_a).unwrap();
        fs::create_dir_all(&sync_b).unwrap();

        let db_a = Arc::new(Database::open(root_tmp.join("db_a")).unwrap());
        let db_b = Arc::new(Database::open(root_tmp.join("db_b")).unwrap());
        let rt_a = Arc::new(SyncRuntime::new());
        let rt_b = Arc::new(SyncRuntime::new());

        let addr_a = spawn_http_server(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "127.0.0.1:0".parse().unwrap(),
            true,
        )
        .await
        .unwrap();
        let addr_b = spawn_http_server(
            Arc::clone(&db_b),
            Arc::clone(&rt_b),
            None,
            "127.0.0.1:0".parse().unwrap(),
            true,
        )
        .await
        .unwrap();
        let _ = addr_a;

        let raw = crate::http::sync_http_client();

        // 1. Pairing rejects non-Tailnet / injected callback_address with 400 (without consuming code).
        let pairing = create_pairing_code(&db_b, &rt_b).unwrap();
        let bad_cb = raw
            .post(format!("http://{addr_b}/v1/pair"))
            .json(&PairRequest {
                code: pairing.code.clone(),
                device_id: "dev-evil".to_string(),
                device_name: "Evil".to_string(),
                tailscale_node_id: None,
                callback_address: "http://169.254.169.254/latest".to_string(),
                callback_port: 39421,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(bad_cb.status().as_u16(), 400);

        // Legitimate pairing succeeds using the unconsumed code.
        let peer_b = pair_with_peer(
            &db_a,
            &rt_a,
            addr_b.ip().to_string(),
            addr_b.port(),
            pairing.code,
            None,
        )
        .await
        .unwrap();
        let peer_b_row = load_peer_row(&db_a, &peer_b.id).unwrap();
        let peer_a_id = list_peers(&db_b).unwrap()[0].id.clone();

        // Duplicate pairing with same device_id is rejected with 409 (no silent overwrite).
        let pairing2 = create_pairing_code(&db_b, &rt_b).unwrap();
        let dup = raw
            .post(format!("http://{addr_b}/v1/pair"))
            .json(&PairRequest {
                code: pairing2.code,
                device_id: peer_a_id.clone(),
                device_name: "Hijack".to_string(),
                tailscale_node_id: Some("nFakeNode".to_string()),
                callback_address: String::new(),
                callback_port: 39421,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(dup.status().as_u16(), 409);

        // Bind shared folder on both nodes.
        for (db, pid, path) in [
            (&db_a, peer_b.id.clone(), &sync_a),
            (&db_b, peer_a_id.clone(), &sync_b),
        ] {
            upsert_folder(
                db,
                SyncFolderInput {
                    id: Some("sec-folder".to_string()),
                    peer_id: pid,
                    name: "Sec".to_string(),
                    local_path: path.to_string_lossy().to_string(),
                    mode: "bidirectional".to_string(),
                    conflict_policy: "keep_both".to_string(),
                    ignore_patterns: vec!["*.tmp".to_string()],
                    watch_enabled: false,
                    interval_secs: 0,
                    paused: false,
                },
            )
            .unwrap();
        }

        // 2. Seed `a.txt`, `foo.txt`, `Report.txt`, and 0-byte `empty.txt`, then sync.
        fs::write(sync_a.join("a.txt"), "alpha content").unwrap();
        fs::write(sync_a.join("foo.txt"), "case payload").unwrap();
        fs::write(sync_a.join("Report.txt"), "report v1").unwrap();
        fs::write(sync_a.join("empty.txt"), "").unwrap();
        let init_res = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "sec-folder",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(init_res.status, "ok");

        // 3. Pure case-only rename `foo.txt -> FOO.txt` and 0-byte `empty.txt -> EMPTY.txt`.
        two_stage_case_rename(&sync_a.join("foo.txt"), &sync_a.join("FOO.txt")).unwrap();
        two_stage_case_rename(&sync_a.join("empty.txt"), &sync_a.join("EMPTY.txt")).unwrap();
        let case_res = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "sec-folder",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(case_res.status, "ok");
        assert_eq!(case_res.moved, 2);
        assert_eq!(fs::read_to_string(sync_b.join("FOO.txt")).unwrap(), "case payload");
        assert_eq!(fs::read(sync_b.join("EMPTY.txt")).unwrap(), b"");
        let b_names: HashSet<String> = fs::read_dir(&sync_b)
            .unwrap()
            .filter_map(Result::ok)
            .filter_map(|e| e.file_name().into_string().ok())
            .collect();
        assert!(b_names.contains("FOO.txt"));
        assert!(b_names.contains("EMPTY.txt"));

        // 3b. Case-only rename + content edit (`Report.txt -> report.txt`): upload precedes delete
        // and leaves exact new casing + clean manifests on both nodes.
        two_stage_case_rename(&sync_a.join("Report.txt"), &sync_a.join("report.txt")).unwrap();
        fs::write(sync_a.join("report.txt"), "report v2 modified").unwrap();
        let edit_case_res = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "sec-folder",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(
            edit_case_res.status, "ok",
            "unexpected sync status: {}",
            edit_case_res.message
        );
        assert_eq!(edit_case_res.uploaded, 1);
        assert_eq!(
            fs::read_to_string(sync_b.join("report.txt")).unwrap(),
            "report v2 modified"
        );
        assert!(has_exact_case_entry(&sync_b, "report.txt"));
        assert!(!has_exact_case_entry(&sync_b, "Report.txt"));
        let b_manifest = load_manifest_map(&db_b, "sec-folder").unwrap();
        assert!(b_manifest.contains_key("report.txt"));
        assert!(!b_manifest.contains_key("Report.txt"));
        let a_manifest = load_manifest_map(&db_a, "sec-folder").unwrap();
        assert!(a_manifest.contains_key("report.txt"));
        assert!(!a_manifest.contains_key("Report.txt"));

        // 4. Offline `a.txt -> B.txt` on A while B creates distinct `b.txt`: must conflict & preserve both.
        fs::rename(sync_a.join("a.txt"), sync_a.join("B.txt")).unwrap();
        fs::write(sync_b.join("b.txt"), "precious peer file").unwrap();
        let col_res = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "sec-folder",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(col_res.status, "conflict");
        assert_eq!(col_res.conflicts, 1);
        assert_eq!(fs::read_to_string(sync_a.join("B.txt")).unwrap(), "alpha content");
        assert_eq!(fs::read_to_string(sync_b.join("b.txt")).unwrap(), "precious peer file");
        let conflicts = list_conflicts(&db_a, Some("sec-folder")).unwrap();
        assert_eq!(conflicts.len(), 1);
        assert_eq!(
            fs::read_to_string(sync_a.join(&conflicts[0].conflict_path)).unwrap(),
            "precious peer file"
        );
        // Repeating sync without content edits must NOT spawn duplicate conflict copies.
        let col_res2 = execute_folder_sync(
            Arc::clone(&db_a),
            Arc::clone(&rt_a),
            None,
            "sec-folder",
            false,
            None,
        )
        .await
        .unwrap();
        assert_eq!(col_res2.status, "conflict");
        assert_eq!(list_conflicts(&db_a, Some("sec-folder")).unwrap().len(), 1);

        // 5. Security guards: lease `X-Sync-Session`, unlock validation, ignore rules, copy-by-hash trash, send_only, paused.
        use sha2::Digest as _;
        let hello_sha = hex::encode(sha2::Sha256::digest(b"hi"));
        let no_lease = raw
            .put(format!("http://{addr_b}/v1/folders/sec-folder/file"))
            .bearer_auth(&peer_b_row.shared_token)
            .query(&[("path", "x.txt"), ("sha256", hello_sha.as_str())])
            .body("hi")
            .send()
            .await
            .unwrap();
        assert_eq!(no_lease.status().as_u16(), 409);

        // Acquire lease on B.
        let lease: LockResponse = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/lock"))
            .bearer_auth(&peer_b_row.shared_token)
            .json(&LockRequest {
                device_id: peer_a_id.clone(),
                session_id: None,
            })
            .send()
            .await
            .unwrap()
            .json()
            .await
            .unwrap();

        // Unlock without session_id -> 400; wrong session_id -> 409.
        let unlock_none = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/unlock"))
            .bearer_auth(&peer_b_row.shared_token)
            .json(&LockRequest {
                device_id: peer_a_id.clone(),
                session_id: None,
            })
            .send()
            .await
            .unwrap();
        assert_eq!(unlock_none.status().as_u16(), 400);

        let unlock_wrong = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/unlock"))
            .bearer_auth(&peer_b_row.shared_token)
            .json(&LockRequest {
                device_id: peer_a_id.clone(),
                session_id: Some("wrong-session".to_string()),
            })
            .send()
            .await
            .unwrap();
        assert_eq!(unlock_wrong.status().as_u16(), 409);

        // Ignored paths rejected with 403 on GET / PUT / ACK.
        fs::write(sync_b.join("secret.tmp"), "private").unwrap();
        let ig_get = raw
            .get(format!("http://{addr_b}/v1/folders/sec-folder/file"))
            .bearer_auth(&peer_b_row.shared_token)
            .query(&[("path", "secret.tmp")])
            .send()
            .await
            .unwrap();
        assert_eq!(ig_get.status().as_u16(), 403);

        let ig_put = raw
            .put(format!("http://{addr_b}/v1/folders/sec-folder/file"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .query(&[("path", "secret.tmp"), ("sha256", hello_sha.as_str())])
            .body("hi")
            .send()
            .await
            .unwrap();
        assert_eq!(ig_put.status().as_u16(), 403);

        let ig_ack = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/ack"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .json(&AckRequest {
                entries: vec![AckEntry {
                    rel_path: "secret.tmp".to_string(),
                    entry_type: "file".to_string(),
                    size: 7,
                    mtime_ms: 0,
                    sha256: hello_sha.clone(),
                    executable: false,
                    deleted: false,
                }],
            })
            .send()
            .await
            .unwrap();
        assert_eq!(ig_ack.status().as_u16(), 403);

        // `.doraemonignore` is protected against remote mutation (including case variants and nested/conflict copies).
        for protected in [
            ".doraemonignore",
            ".DoraemonIgnore",
            "sub/.DORAEMONIGNORE",
            ".doraemonignore.sync-conflict-20261205-201500-mac",
        ] {
            let p_put = raw
                .put(format!("http://{addr_b}/v1/folders/sec-folder/file"))
                .bearer_auth(&peer_b_row.shared_token)
                .header(SYNC_SESSION_HEADER, &lease.session_id)
                .query(&[
                    ("path", protected),
                    ("sha256", hello_sha.as_str()),
                    ("skipManifest", "true"),
                ])
                .body("hi")
                .send()
                .await
                .unwrap();
            assert_eq!(p_put.status().as_u16(), 403, "expected 403 for {protected}");
        }

        // Direct copy-by-hash move onto distinct existing file moves victim to sync_trash instead of unlinking.
        fs::write(sync_b.join("src_move.txt"), "new body").unwrap();
        fs::write(sync_b.join("dst_victim.txt"), "victim body").unwrap();
        let src_sha = compute_file_sha256(&sync_b.join("src_move.txt")).unwrap();
        let trash_before = list_trash(&db_b, Some("sec-folder"), 50).unwrap().len();
        let mv_resp = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/copy-by-hash"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .json(&CopyByHashRequest {
                from_path: "src_move.txt".to_string(),
                to_path: "dst_victim.txt".to_string(),
                sha256: src_sha,
                move_file: true,
                mtime_ms: 0,
                executable: false,
                skip_manifest: Some(true),
            })
            .send()
            .await
            .unwrap();
        assert_eq!(mv_resp.status().as_u16(), 204);
        assert_eq!(fs::read_to_string(sync_b.join("dst_victim.txt")).unwrap(), "new body");
        let trash_after = list_trash(&db_b, Some("sec-folder"), 50).unwrap();
        assert_eq!(trash_after.len(), trash_before + 1);
        let victim_item = trash_after
            .iter()
            .find(|t| t.rel_path == "dst_victim.txt")
            .expect("dst_victim.txt should be preserved in sync_trash");
        assert_eq!(
            fs::read_to_string(&victim_item.trash_path).unwrap(),
            "victim body"
        );

        // `send_only` rejects writes with 403.
        {
            let conn = db_b.conn.lock().unwrap();
            conn.execute(
                "UPDATE sync_folders SET mode = 'send_only' WHERE id = 'sec-folder'",
                [],
            )
            .unwrap();
        }
        let ro_put = raw
            .put(format!("http://{addr_b}/v1/folders/sec-folder/file"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .query(&[("path", "x.txt"), ("sha256", hello_sha.as_str())])
            .body("hi")
            .send()
            .await
            .unwrap();
        assert_eq!(ro_put.status().as_u16(), 403);
        // `/ack` is allowed on non-paused `send_only` folders.
        let ro_ack = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/ack"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .json(&AckRequest { entries: vec![] })
            .send()
            .await
            .unwrap();
        assert_eq!(ro_ack.status().as_u16(), 204);

        // `paused` rejects writes and `/ack` with 423.
        {
            let conn = db_b.conn.lock().unwrap();
            conn.execute(
                "UPDATE sync_folders SET paused = 1 WHERE id = 'sec-folder'",
                [],
            )
            .unwrap();
        }
        let paused_put = raw
            .put(format!("http://{addr_b}/v1/folders/sec-folder/file"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .query(&[("path", "x.txt"), ("sha256", hello_sha.as_str())])
            .body("hi")
            .send()
            .await
            .unwrap();
        assert_eq!(paused_put.status().as_u16(), 423);
        let paused_ack = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/ack"))
            .bearer_auth(&peer_b_row.shared_token)
            .header(SYNC_SESSION_HEADER, &lease.session_id)
            .json(&AckRequest { entries: vec![] })
            .send()
            .await
            .unwrap();
        assert_eq!(paused_ack.status().as_u16(), 423);

        // Proper unlock with matching session_id succeeds.
        let unlock_ok = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/unlock"))
            .bearer_auth(&peer_b_row.shared_token)
            .json(&LockRequest {
                device_id: peer_a_id.clone(),
                session_id: Some(lease.session_id),
            })
            .send()
            .await
            .unwrap();
        assert_eq!(unlock_ok.status().as_u16(), 204);

        // Expired lease renewal returns 409 Conflict instead of re-minting `old_sid`.
        {
            let conn = db_b.conn.lock().unwrap();
            conn.execute(
                "UPDATE sync_folders SET paused = 0 WHERE id = 'sec-folder'",
                [],
            )
            .unwrap();
        }
        rt_b.locks.lock().unwrap().insert(
            "sec-folder".to_string(),
            FolderLease {
                session_id: "expired-sid".to_string(),
                device_id: peer_a_id.clone(),
                expires_at: 1,
            },
        );
        let renew_expired = raw
            .post(format!("http://{addr_b}/v1/folders/sec-folder/lock"))
            .bearer_auth(&peer_b_row.shared_token)
            .json(&LockRequest {
                device_id: peer_a_id,
                session_id: Some("expired-sid".to_string()),
            })
            .send()
            .await
            .unwrap();
        assert_eq!(renew_expired.status().as_u16(), 409);

        // 6. Stale `last_status = 'syncing'` recovery on startup.
        update_folder_status(&db_a, "sec-folder", "syncing", None, false);
        assert_eq!(reset_stale_syncing_folders(&db_a), 1);
        assert_eq!(
            load_folder_row(&db_a, "sec-folder").unwrap().last_status,
            "interrupted"
        );

        rt_a.shutdown();
        rt_b.shutdown();
        let _ = fs::remove_dir_all(&root_tmp);
    }

    #[test]
    fn validates_remote_sha256_and_entry_type() {
        let valid_sha = "a1b2c3d4".repeat(8);
        assert!(is_valid_sha256_hex(&valid_sha));
        assert!(!is_valid_sha256_hex(&"A1B2C3D4".repeat(8))); // uppercase rejected
        assert!(!is_valid_sha256_hex("deadbeef")); // short
        assert!(!is_valid_sha256_hex(&format!("../../{}", "a".repeat(58)))); // traversal

        let make = |entry_type: &str, sha: &str| FileEntry {
            rel_path: "x".to_string(),
            entry_type: entry_type.to_string(),
            size: 0,
            mtime_ms: 0,
            sha256: sha.to_string(),
            executable: false,
        };
        assert!(is_valid_remote_entry(&make("file", &valid_sha)));
        assert!(!is_valid_remote_entry(&make("file", "")));
        assert!(is_valid_remote_entry(&make("dir", "")));
        assert!(!is_valid_remote_entry(&make("dir", &valid_sha)));
        assert!(!is_valid_remote_entry(&make("symlink", &valid_sha)));
    }
}
