use crate::db::Database;
use crate::sync::diff::{
    compute_file_sha256, metadata_is_executable, metadata_mtime_ms, normalize_and_validate_rel_path,
    resolve_safe_path, scan_local_folder, set_file_mtime_and_exec, FileEntry,
};
use crate::sync::tailscale::{is_tailscale_ip, whois_peer_node_id};
use crate::sync::trash::{ensure_disk_space, move_to_trash};
use crate::sync::{
    delete_manifest_entry, load_folder_row, load_manifest_map, record_sync_log,
    upsert_manifest_entry, ActiveUpload, FolderLease, SyncRuntime,
};
use axum::body::Bytes;
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Read, Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::Path;
use std::sync::Arc;
use tauri::AppHandle;

const MAX_HTTP_CHUNK_BYTES: usize = 8 * 1024 * 1024; // 8 MiB hard cap (client sends 4 MiB chunks)
const MAX_PAIR_ATTEMPTS: u32 = 5;
const LEASE_TTL_MS: i64 = 60_000;

#[derive(Clone)]
pub struct ServerContext {
    pub db: Arc<Database>,
    pub runtime: Arc<SyncRuntime>,
    pub app: Option<AppHandle>,
    pub allow_loopback: bool,
}

#[derive(Debug)]
struct ApiError {
    status: StatusCode,
    message: String,
}

impl ApiError {
    fn new(status: StatusCode, msg: impl Into<String>) -> Self {
        Self {
            status,
            message: msg.into(),
        }
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (
            self.status,
            Json(serde_json::json!({ "error": self.message })),
        )
            .into_response()
    }
}

/// Constant-time byte comparison to prevent token timing leaks.
pub fn constant_time_eq(a: &[u8], b: &[u8]) -> bool {
    if a.len() != b.len() {
        return false;
    }
    let mut diff = 0u8;
    for (&x, &y) in a.iter().zip(b.iter()) {
        diff |= x ^ y;
    }
    diff == 0
}

/// Generate a uniform 6-digit pairing code backed by OS CSPRNG (`Uuid::new_v4`).
pub fn generate_pairing_code() -> String {
    const LIMIT: u32 = 4_294_000_000; // Largest multiple of 1_000_000 <= u32::MAX
    loop {
        let u = uuid::Uuid::new_v4();
        let bytes = u.as_bytes();
        let n = u32::from_le_bytes([bytes[0], bytes[1], bytes[2], bytes[3]]);
        if n < LIMIT {
            return format!("{:06}", n % 1_000_000);
        }
    }
}

/// Generate a 256-bit (64 hex chars) CSPRNG shared token.
pub fn generate_shared_token() -> String {
    let mut raw = [0u8; 32];
    raw[..16].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    raw[16..].copy_from_slice(uuid::Uuid::new_v4().as_bytes());
    hex::encode(raw)
}

#[derive(Debug, Clone)]
struct AuthenticatedPeer {
    id: String,
    name: String,
    tailscale_node_id: Option<String>,
}

fn check_source_ip(remote: SocketAddr, allow_loopback: bool) -> Result<(), ApiError> {
    let ip = remote.ip();
    if is_tailscale_ip(ip) || (allow_loopback && ip.is_loopback()) {
        return Ok(());
    }
    Err(ApiError::new(
        StatusCode::FORBIDDEN,
        format!("拒绝非 Tailscale 来源连接: {ip}"),
    ))
}

fn authenticate(
    ctx: &ServerContext,
    headers: &HeaderMap,
    remote: SocketAddr,
) -> Result<AuthenticatedPeer, ApiError> {
    check_source_ip(remote, ctx.allow_loopback)?;

    let auth = headers
        .get(header::AUTHORIZATION)
        .and_then(|v| v.to_str().ok())
        .and_then(|s| s.strip_prefix("Bearer "))
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "缺少 Bearer 令牌"))?;

    let peers: Vec<(String, String, Option<String>, String)> = {
        let conn = ctx
            .db
            .conn
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let mut stmt = conn
            .prepare("SELECT id, name, tailscale_node_id, shared_token FROM sync_peers")
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let rows = stmt
            .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
            .filter_map(Result::ok)
            .collect();
        rows
    };

    let mut matched: Option<AuthenticatedPeer> = None;
    for (id, name, node_id, token) in peers {
        if constant_time_eq(auth.as_bytes(), token.as_bytes()) {
            matched = Some(AuthenticatedPeer {
                id,
                name,
                tailscale_node_id: node_id,
            });
        }
    }
    let peer = matched.ok_or_else(|| ApiError::new(StatusCode::UNAUTHORIZED, "无效配对令牌"))?;

    // Optional defense-in-depth: if peer has bound Tailscale node ID and `tailscale whois` succeeds, verify match.
    if !ctx.allow_loopback {
        if let Some(expected_node) = peer.tailscale_node_id.as_deref().filter(|s| !s.is_empty()) {
            if let Some(actual_node) = whois_peer_node_id(remote) {
                if actual_node != expected_node {
                    return Err(ApiError::new(
                        StatusCode::FORBIDDEN,
                        "Tailscale 节点身份与已配对设备不匹配",
                    ));
                }
            }
        }
    }

    if let Ok(conn) = ctx.db.conn.lock() {
        let now = chrono::Utc::now().timestamp_millis();
        let _ = conn.execute(
            "UPDATE sync_peers SET last_seen_at = ?1 WHERE id = ?2",
            params![now, peer.id],
        );
    }

    Ok(peer)
}

fn ensure_folder_owned_by_peer(
    db: &Database,
    folder_id: &str,
    peer: &AuthenticatedPeer,
) -> Result<crate::sync::FolderRow, ApiError> {
    let row = load_folder_row(db, folder_id)
        .map_err(|_| ApiError::new(StatusCode::NOT_FOUND, format!("对端未绑定同步目录: {folder_id}")))?;
    if row.peer_id != peer.id {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            "该目录未授权给当前配对设备",
        ));
    }
    Ok(row)
}

/// Atomically replace `dst` with `src_temp`, staging inside `dst`'s parent when crossing filesystems.
pub fn atomic_install_file(src_temp: &Path, dst: &Path) -> Result<(), String> {
    let parent = dst
        .parent()
        .ok_or_else(|| "目标文件路径缺少父目录".to_string())?;
    fs::create_dir_all(parent).map_err(|e| format!("创建目标父目录失败: {e}"))?;

    if fs::rename(src_temp, dst).is_ok() {
        return Ok(());
    }
    let staged = parent.join(format!(".doraemon-tmp-{}", uuid::Uuid::new_v4()));
    fs::copy(src_temp, &staged).map_err(|e| format!("跨卷暂存文件失败: {e}"))?;
    if let Err(e) = fs::rename(&staged, dst) {
        let _ = fs::remove_file(&staged);
        return Err(format!("原子替换目标文件失败: {e}"));
    }
    let _ = fs::remove_file(src_temp);
    Ok(())
}

// ── Wire payloads ───────────────────────────────────────────────────────────

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairRequest {
    pub code: String,
    pub device_id: String,
    pub device_name: String,
    pub tailscale_node_id: Option<String>,
    pub callback_address: String,
    pub callback_port: u16,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PairResponse {
    pub device_id: String,
    pub device_name: String,
    pub tailscale_node_id: Option<String>,
    pub shared_token: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct PingResponse {
    pub device_id: String,
    pub device_name: String,
    pub version: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct RemoteFolderDto {
    pub id: String,
    pub name: String,
    pub mode: String,
    pub ignore_patterns: Vec<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockRequest {
    pub device_id: String,
    pub session_id: Option<String>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LockResponse {
    pub session_id: String,
    pub expires_at: i64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SnapshotResponse {
    pub folder_id: String,
    pub device_name: String,
    pub entries: Vec<FileEntry>,
}

#[derive(Debug, Deserialize)]
#[serde(rename_all = "camelCase")]
struct FilePathQuery {
    path: String,
    sha256: Option<String>,
    mtime_ms: Option<i64>,
    executable: Option<bool>,
    base_sha256: Option<String>,
    expected_sha256: Option<String>,
    skip_manifest: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitUploadRequest {
    pub rel_path: String,
    pub total_size: u64,
    pub expected_sha256: String,
    pub mtime_ms: i64,
    pub executable: bool,
    pub base_sha256: Option<String>,
    pub skip_manifest: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct InitUploadResponse {
    pub upload_id: String,
    pub received_bytes: u64,
}

#[derive(Debug, Deserialize)]
struct OffsetQuery {
    offset: u64,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CopyByHashRequest {
    pub from_path: String,
    pub to_path: String,
    pub sha256: String,
    pub move_file: bool,
    pub mtime_ms: i64,
    pub executable: bool,
    pub skip_manifest: Option<bool>,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckEntry {
    pub rel_path: String,
    pub entry_type: String,
    pub size: u64,
    pub mtime_ms: i64,
    pub sha256: String,
    pub executable: bool,
    pub deleted: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct AckRequest {
    pub entries: Vec<AckEntry>,
}

// ── Router builder ──────────────────────────────────────────────────────────

pub fn build_router(ctx: ServerContext) -> Router {
    Router::new()
        .route("/v1/pair", post(handle_pair))
        .route("/v1/ping", get(handle_ping))
        .route("/v1/folders", get(handle_list_folders))
        .route("/v1/folders/{id}/lock", post(handle_lock))
        .route("/v1/folders/{id}/unlock", post(handle_unlock))
        .route("/v1/folders/{id}/snapshot", get(handle_snapshot))
        .route(
            "/v1/folders/{id}/file",
            get(handle_get_file)
                .put(handle_put_file)
                .delete(handle_delete_file),
        )
        .route("/v1/folders/{id}/uploads", post(handle_init_upload))
        .route(
            "/v1/folders/{id}/uploads/{upload_id}",
            put(handle_put_upload_chunk),
        )
        .route(
            "/v1/folders/{id}/uploads/{upload_id}/commit",
            post(handle_commit_upload),
        )
        .route("/v1/folders/{id}/copy-by-hash", post(handle_copy_by_hash))
        .route("/v1/folders/{id}/mkdir", post(handle_mkdir))
        .route("/v1/folders/{id}/rmdir", post(handle_rmdir))
        .route("/v1/folders/{id}/ack", post(handle_ack))
        .route("/v1/folders/{id}/notify", post(handle_notify))
        .layer(DefaultBodyLimit::max(MAX_HTTP_CHUNK_BYTES))
        .with_state(ctx)
}

// ── Route handlers ──────────────────────────────────────────────────────────

async fn handle_pair(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    Json(req): Json<PairRequest>,
) -> Result<Json<PairResponse>, ApiError> {
    check_source_ip(remote, ctx.allow_loopback)?;

    let submitted = req.code.trim();
    if submitted.len() != 6 || !submitted.chars().all(|c| c.is_ascii_digit()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "配对码必须为 6 位数字"));
    }
    if req.device_id.trim().is_empty() || req.device_name.trim().is_empty() {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "缺少设备标识或名称"));
    }
    if req.callback_port < 1024 {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "对端端口无效"));
    }

    let now = chrono::Utc::now().timestamp_millis();
    {
        let mut guard = ctx
            .runtime
            .pairing
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let Some(active) = guard.as_mut() else {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "本机当前未开启配对码，请先点击「生成配对码」",
            ));
        };
        if now > active.expires_at {
            *guard = None;
            return Err(ApiError::new(StatusCode::FORBIDDEN, "配对码已过期，请重新生成"));
        }
        if active.attempts >= MAX_PAIR_ATTEMPTS {
            *guard = None;
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "尝试次数过多，配对码已失效，请重新生成",
            ));
        }
        active.attempts += 1;
        if !constant_time_eq(active.code.as_bytes(), submitted.as_bytes()) {
            let left = MAX_PAIR_ATTEMPTS.saturating_sub(active.attempts);
            if left == 0 {
                *guard = None;
            }
            return Err(ApiError::new(
                StatusCode::UNAUTHORIZED,
                format!("配对码不正确（剩余 {left} 次机会）"),
            ));
        }
        // Single-use pairing code consumed on success.
        *guard = None;
    }

    let shared_token = generate_shared_token();
    let settings = ctx.db.load_settings();
    let peer_addr = if req.callback_address.trim().is_empty() {
        remote.ip().to_string()
    } else {
        req.callback_address.trim().to_string()
    };

    {
        let conn = ctx
            .db
            .conn
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        conn.execute(
            "INSERT INTO sync_peers (id, name, tailscale_node_id, address, port, shared_token, last_seen_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)
             ON CONFLICT(id) DO UPDATE SET
               name = excluded.name,
               tailscale_node_id = COALESCE(excluded.tailscale_node_id, sync_peers.tailscale_node_id),
               address = excluded.address,
               port = excluded.port,
               shared_token = excluded.shared_token,
               last_seen_at = excluded.last_seen_at",
            params![
                req.device_id.trim(),
                req.device_name.trim(),
                req.tailscale_node_id.as_deref().map(str::trim).filter(|s| !s.is_empty()),
                peer_addr,
                req.callback_port as i64,
                shared_token,
                now
            ],
        )
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, format!("保存配对设备失败: {e}")))?;
    }

    let self_node_id = ctx
        .runtime
        .cached_tailscale
        .lock()
        .ok()
        .and_then(|g| g.as_ref().and_then(|c| c.self_node_id.clone()));

    if let Some(app) = &ctx.app {
        use tauri::Emitter;
        let _ = app.emit("doraemon://sync-peers-changed", now);
    }

    Ok(Json(PairResponse {
        device_id: settings.sync.device_id,
        device_name: settings.sync.device_name,
        tailscale_node_id: self_node_id,
        shared_token,
    }))
}

async fn handle_ping(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<PingResponse>, ApiError> {
    let _peer = authenticate(&ctx, &headers, remote)?;
    let s = ctx.db.load_settings().sync;
    Ok(Json(PingResponse {
        device_id: s.device_id,
        device_name: s.device_name,
        version: env!("CARGO_PKG_VERSION").to_string(),
    }))
}

async fn handle_list_folders(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    headers: HeaderMap,
) -> Result<Json<Vec<RemoteFolderDto>>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let conn = ctx
        .db
        .conn
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let mut stmt = conn
        .prepare(
            "SELECT id, name, mode, ignore_patterns FROM sync_folders WHERE peer_id = ?1 ORDER BY created_at DESC",
        )
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let list: Vec<RemoteFolderDto> = stmt
        .query_map(params![peer.id], |r| {
            let raw_ig: String = r.get(3)?;
            let ignore_patterns: Vec<String> = serde_json::from_str(&raw_ig).unwrap_or_default();
            Ok(RemoteFolderDto {
                id: r.get(0)?,
                name: r.get(1)?,
                mode: r.get(2)?,
                ignore_patterns,
            })
        })
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .filter_map(Result::ok)
        .collect();
    Ok(Json(list))
}

async fn handle_lock(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<LockRequest>,
) -> Result<Json<LockResponse>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let _folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let now = chrono::Utc::now().timestamp_millis();

    // If local side is simultaneously running an active sync on this folder, use deterministic device_id tie-breaker.
    let local_running = ctx
        .runtime
        .active_syncs
        .lock()
        .map(|m| m.contains_key(&folder_id))
        .unwrap_or(false);
    if local_running {
        let self_id = ctx.db.load_settings().sync.device_id;
        if self_id < req.device_id {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "对端正在同步该目录（本轮由对端主导）",
            ));
        }
    }

    let mut locks = ctx
        .runtime
        .locks
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    if let Some(existing) = locks.get(&folder_id) {
        if existing.expires_at > now {
            let same_session = req
                .session_id
                .as_deref()
                .is_some_and(|sid| sid == existing.session_id);
            if !same_session {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    format!("目录正被 {} 锁定同步中", existing.device_id),
                ));
            }
        }
    }

    let session_id = req
        .session_id
        .filter(|s| !s.trim().is_empty())
        .unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let expires_at = now + LEASE_TTL_MS;
    locks.insert(
        folder_id,
        FolderLease {
            session_id: session_id.clone(),
            device_id: req.device_id,
            expires_at,
        },
    );
    Ok(Json(LockResponse {
        session_id,
        expires_at,
    }))
}

async fn handle_unlock(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<LockRequest>,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let _folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    if let Ok(mut locks) = ctx.runtime.locks.lock() {
        let should_remove = locks.get(&folder_id).is_some_and(|l| {
            req.session_id
                .as_deref()
                .is_none_or(|sid| sid == l.session_id)
        });
        if should_remove {
            locks.remove(&folder_id);
        }
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_snapshot(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<Json<SnapshotResponse>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let db = Arc::clone(&ctx.db);
    let device_name = db.load_settings().sync.device_name;
    let fid = folder_id.clone();

    let entries = tokio::task::spawn_blocking(move || -> Result<Vec<FileEntry>, String> {
        let cached = load_manifest_map(&db, &fid)?;
        let map = scan_local_folder(Path::new(&folder.local_path), &folder.ignore_patterns, &cached)?;
        Ok(map.into_values().collect())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;

    Ok(Json(SnapshotResponse {
        folder_id,
        device_name,
        entries,
    }))
}

fn parse_byte_range(header_val: &str, total_len: u64) -> Option<(u64, u64)> {
    let spec = header_val.trim().strip_prefix("bytes=")?;
    let (start_s, end_s) = spec.split_once('-')?;
    let start: u64 = start_s.trim().parse().ok()?;
    if start >= total_len {
        return None;
    }
    let end = if end_s.trim().is_empty() {
        total_len - 1
    } else {
        end_s.trim().parse::<u64>().ok()?.min(total_len - 1)
    };
    if end < start {
        return None;
    }
    let clamped_end = end.min(start.saturating_add(MAX_HTTP_CHUNK_BYTES as u64 - 1));
    Some((start, clamped_end))
}

async fn handle_get_file(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<FilePathQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let abs = resolve_safe_path(Path::new(&folder.local_path), &rel)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);

    let (status, bytes, total_size, mtime_ms, exec, content_range) =
        tokio::task::spawn_blocking(move || -> Result<_, ApiError> {
            let meta = fs::symlink_metadata(&abs)
                .map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "文件不存在"))?;
            if !meta.is_file() {
                return Err(ApiError::new(StatusCode::BAD_REQUEST, "目标不是普通文件"));
            }
            let total = meta.len();
            let mtime = metadata_mtime_ms(&meta);
            let exec = metadata_is_executable(&meta);
            let mut file = fs::File::open(&abs)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

            if let Some(rh) = range_hdr {
                if total == 0 {
                    return Ok((StatusCode::OK, Vec::new(), 0, mtime, exec, None));
                }
                let (start, end) = parse_byte_range(&rh, total)
                    .ok_or_else(|| ApiError::new(StatusCode::RANGE_NOT_SATISFIABLE, "Range 无效"))?;
                let len = (end - start + 1) as usize;
                file.seek(SeekFrom::Start(start))
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                let mut buf = vec![0u8; len];
                file.read_exact(&mut buf)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                Ok((
                    StatusCode::PARTIAL_CONTENT,
                    buf,
                    total,
                    mtime,
                    exec,
                    Some(format!("bytes {start}-{end}/{total}")),
                ))
            } else {
                if total > MAX_HTTP_CHUNK_BYTES as u64 {
                    return Err(ApiError::new(
                        StatusCode::PAYLOAD_TOO_LARGE,
                        "文件超过单次直传上限，请使用 Range 分块下载",
                    ));
                }
                let mut buf = Vec::with_capacity(total as usize);
                file.read_to_end(&mut buf)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                Ok((StatusCode::OK, buf, total, mtime, exec, None))
            }
        })
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    let mut resp = (status, bytes).into_response();
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(v) = HeaderValue::from_str(&total_size.to_string()) {
        h.insert("x-file-size", v);
    }
    if let Ok(v) = HeaderValue::from_str(&mtime_ms.to_string()) {
        h.insert("x-file-mtime", v);
    }
    h.insert(
        "x-file-exec",
        HeaderValue::from_static(if exec { "1" } else { "0" }),
    );
    if let Some(cr) = content_range {
        if let Ok(v) = HeaderValue::from_str(&cr) {
            h.insert(header::CONTENT_RANGE, v);
        }
    }
    Ok(resp)
}

async fn handle_put_file(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<FilePathQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let expected_sha = q
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "缺少 sha256 校验参数"))?
        .to_ascii_lowercase();

    let actual_sha = hex::encode(Sha256::digest(&body));
    if actual_sha != expected_sha {
        return Err(ApiError::new(
            StatusCode::BAD_REQUEST,
            "上传文件 SHA-256 校验失败",
        ));
    }

    let mtime_ms = q.mtime_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let executable = q.executable.unwrap_or(false);
    let base_sha = q.base_sha256.clone();
    let skip_manifest = q.skip_manifest.unwrap_or(false);
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);
    let peer_name = peer.name.clone();
    let size = body.len() as u64;

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let root = Path::new(&folder.local_path);
        ensure_disk_space(root, size)
            .map_err(|e| ApiError::new(StatusCode::INSUFFICIENT_STORAGE, e))?;
        let dst = resolve_safe_path(root, &rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;

        // Optimistic concurrency guard: abort with 409 if local file changed since initiator's snapshot.
        if dst.exists() {
            let cur_sha = compute_file_sha256(&dst)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            if let Some(expected_base) = base_sha.as_deref().filter(|s| !s.is_empty()) {
                if cur_sha != expected_base && cur_sha != actual_sha {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        format!("文件在同步期间已被本地修改: {rel}"),
                    ));
                }
            }
            if cur_sha != actual_sha {
                move_to_trash(&db, &folder.id, &folder.name, &rel, &dst, "overwrite")
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            }
        }

        let parent = dst
            .parent()
            .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "无效目标路径"))?;
        fs::create_dir_all(parent)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let tmp = parent.join(format!(".doraemon-tmp-{}", uuid::Uuid::new_v4()));
        fs::write(&tmp, &body)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

        rt.suppress_echo(&folder.id, &rel, &actual_sha);
        if let Err(e) = atomic_install_file(&tmp, &dst) {
            let _ = fs::remove_file(&tmp);
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e));
        }
        set_file_mtime_and_exec(&dst, mtime_ms, executable);
        let final_mtime = fs::metadata(&dst)
            .map(|m| metadata_mtime_ms(&m))
            .unwrap_or(mtime_ms);

        if !skip_manifest {
            upsert_manifest_entry(
                &db,
                &folder.id,
                &FileEntry {
                    rel_path: rel.clone(),
                    entry_type: "file".to_string(),
                    size,
                    mtime_ms: final_mtime,
                    sha256: actual_sha.clone(),
                    executable,
                },
            )
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        }
        record_sync_log(
            &db,
            &folder.id,
            "info",
            "receive",
            Some(&rel),
            size,
            Some(&format!("来自 {peer_name}")),
        );
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(Json(serde_json::json!({ "committedSha256": expected_sha })))
}

async fn handle_init_upload(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<InitUploadRequest>,
) -> Result<Json<InitUploadResponse>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&req.rel_path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let expected_sha = req.expected_sha256.trim().to_ascii_lowercase();
    if expected_sha.len() != 64 || !expected_sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "SHA-256 格式无效"));
    }

    ensure_disk_space(Path::new(&folder.local_path), req.total_size)
        .map_err(|e| ApiError::new(StatusCode::INSUFFICIENT_STORAGE, e))?;

    // Deterministic partial filename enables automatic resumable uploads across disconnects.
    let safe_fid: String = folder_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let part_path = ctx
        .db
        .sync_partial_dir
        .join(format!("{safe_fid}-{expected_sha}.part"));
    fs::create_dir_all(&ctx.db.sync_partial_dir)
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;

    let existing_len = fs::metadata(&part_path).map(|m| m.len()).unwrap_or(0);
    let received_bytes = if existing_len <= req.total_size {
        existing_len
    } else {
        let _ = fs::remove_file(&part_path);
        0
    };

    let upload_id = uuid::Uuid::new_v4().to_string();
    let now = chrono::Utc::now().timestamp_millis();
    if let Ok(mut map) = ctx.runtime.uploads.lock() {
        // Evict stale upload sessions older than 6 hours.
        map.retain(|_, u| now - u.updated_at < 6 * 3_600_000);
        map.insert(
            upload_id.clone(),
            ActiveUpload {
                folder_id,
                peer_id: peer.id,
                rel_path: rel,
                total_size: req.total_size,
                expected_sha256: expected_sha,
                mtime_ms: req.mtime_ms,
                executable: req.executable,
                base_sha256: req.base_sha256,
                skip_manifest: req.skip_manifest.unwrap_or(false),
                part_path,
                updated_at: now,
            },
        );
    }

    Ok(Json(InitUploadResponse {
        upload_id,
        received_bytes,
    }))
}

async fn handle_put_upload_chunk(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath((folder_id, upload_id)): AxumPath<(String, String)>,
    Query(q): Query<OffsetQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Result<Json<serde_json::Value>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let (part_path, total_size) = {
        let mut map = ctx
            .runtime
            .uploads
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let u = map
            .get_mut(&upload_id)
            .filter(|u| u.folder_id == folder_id && u.peer_id == peer.id)
            .ok_or_else(|| ApiError::new(StatusCode::NOT_FOUND, "上传会话不存在或已过期"))?;
        u.updated_at = chrono::Utc::now().timestamp_millis();
        (u.part_path.clone(), u.total_size)
    };

    let end = q.offset.saturating_add(body.len() as u64);
    if end > total_size {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "分块偏移量超出文件大小"));
    }

    let written_end = tokio::task::spawn_blocking(move || -> Result<u64, ApiError> {
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .open(&part_path)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        f.seek(SeekFrom::Start(q.offset))
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        f.write_all(&body)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        f.flush()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        Ok(end)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(Json(serde_json::json!({ "receivedBytes": written_end })))
}

async fn handle_commit_upload(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath((folder_id, upload_id)): AxumPath<(String, String)>,
    headers: HeaderMap,
) -> Result<Json<serde_json::Value>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let session = {
        let mut map = ctx
            .runtime
            .uploads
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let matches = map
            .get(&upload_id)
            .is_some_and(|u| u.folder_id == folder_id && u.peer_id == peer.id);
        if !matches {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "上传会话不存在"));
        }
        map.remove(&upload_id).unwrap()
    };

    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);
    let peer_name = peer.name.clone();
    let expected = session.expected_sha256.clone();

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let meta = fs::metadata(&session.part_path)
            .map_err(|_| ApiError::new(StatusCode::BAD_REQUEST, "临时分块文件缺失"))?;
        if meta.len() != session.total_size {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                format!("文件长度不匹配：已收 {} / 预期 {}", meta.len(), session.total_size),
            ));
        }
        let actual_sha = compute_file_sha256(&session.part_path)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        if actual_sha != session.expected_sha256 {
            let _ = fs::remove_file(&session.part_path);
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "合并后 SHA-256 校验失败，已清理损坏临时文件",
            ));
        }

        let dst = resolve_safe_path(Path::new(&folder.local_path), &session.rel_path)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        if dst.exists() {
            let cur_sha = compute_file_sha256(&dst)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            if let Some(expected_base) = session.base_sha256.as_deref().filter(|s| !s.is_empty()) {
                if cur_sha != expected_base && cur_sha != actual_sha {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        format!("文件在传输期间已被本地修改: {}", session.rel_path),
                    ));
                }
            }
            if cur_sha != actual_sha {
                move_to_trash(&db, &folder.id, &folder.name, &session.rel_path, &dst, "overwrite")
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            }
        }

        rt.suppress_echo(&folder.id, &session.rel_path, &actual_sha);
        atomic_install_file(&session.part_path, &dst)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        set_file_mtime_and_exec(&dst, session.mtime_ms, session.executable);
        let final_mtime = fs::metadata(&dst)
            .map(|m| metadata_mtime_ms(&m))
            .unwrap_or(session.mtime_ms);

        if !session.skip_manifest {
            upsert_manifest_entry(
                &db,
                &folder.id,
                &FileEntry {
                    rel_path: session.rel_path.clone(),
                    entry_type: "file".to_string(),
                    size: session.total_size,
                    mtime_ms: final_mtime,
                    sha256: actual_sha,
                    executable: session.executable,
                },
            )
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        }
        record_sync_log(
            &db,
            &folder.id,
            "info",
            "receive",
            Some(&session.rel_path),
            session.total_size,
            Some(&format!("分块接收自 {peer_name}")),
        );
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(Json(serde_json::json!({ "committedSha256": expected })))
}

async fn handle_delete_file(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<FilePathQuery>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let expected = q.expected_sha256.clone();
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);
    let peer_name = peer.name.clone();

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let dst = resolve_safe_path(Path::new(&folder.local_path), &rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        if dst.exists() {
            if let Some(exp) = expected.as_deref().filter(|s| !s.is_empty()) {
                let cur = compute_file_sha256(&dst)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
                if cur != exp {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        format!("拒绝删除已被本地修改的文件: {rel}"),
                    ));
                }
            }
            rt.suppress_echo(&folder.id, &rel, "");
            move_to_trash(&db, &folder.id, &folder.name, &rel, &dst, "delete")
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        }
        delete_manifest_entry(&db, &folder.id, &rel)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        record_sync_log(
            &db,
            &folder.id,
            "info",
            "delete",
            Some(&rel),
            0,
            Some(&format!("由 {peer_name} 同步删除（已移入回收站）")),
        );
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(StatusCode::NO_CONTENT)
}

async fn handle_copy_by_hash(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<CopyByHashRequest>,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let from_rel = normalize_and_validate_rel_path(&req.from_path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let to_rel = normalize_and_validate_rel_path(&req.to_path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let root = Path::new(&folder.local_path);
        let src = resolve_safe_path(root, &from_rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        let dst = resolve_safe_path(root, &to_rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        if !src.exists() {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "源文件不存在"));
        }
        let actual = compute_file_sha256(&src)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        if actual != req.sha256 {
            return Err(ApiError::new(StatusCode::CONFLICT, "源文件哈希已变更"));
        }
        let size = fs::metadata(&src).map(|m| m.len()).unwrap_or(0);
        if let Some(parent) = dst.parent() {
            fs::create_dir_all(parent)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        }
        rt.suppress_echo(&folder.id, &to_rel, &actual);
        if req.move_file {
            rt.suppress_echo(&folder.id, &from_rel, "");
            if fs::rename(&src, &dst).is_err() {
                fs::copy(&src, &dst)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
                let _ = fs::remove_file(&src);
            }
            if !req.skip_manifest.unwrap_or(false) {
                delete_manifest_entry(&db, &folder.id, &from_rel)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            }
        } else {
            let parent = dst.parent().unwrap_or(root);
            let tmp = parent.join(format!(".doraemon-tmp-{}", uuid::Uuid::new_v4()));
            fs::copy(&src, &tmp)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            atomic_install_file(&tmp, &dst)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        }
        set_file_mtime_and_exec(&dst, req.mtime_ms, req.executable);
        let final_mtime = fs::metadata(&dst)
            .map(|m| metadata_mtime_ms(&m))
            .unwrap_or(req.mtime_ms);
        if !req.skip_manifest.unwrap_or(false) {
            upsert_manifest_entry(
                &db,
                &folder.id,
                &FileEntry {
                    rel_path: to_rel.clone(),
                    entry_type: "file".to_string(),
                    size,
                    mtime_ms: final_mtime,
                    sha256: actual,
                    executable: req.executable,
                },
            )
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        }
        record_sync_log(
            &db,
            &folder.id,
            "info",
            if req.move_file { "rename" } else { "conflict" },
            Some(&to_rel),
            size,
            Some(&format!("本地复用自 {from_rel}")),
        );
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    Ok(StatusCode::NO_CONTENT)
}

async fn handle_mkdir(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<FilePathQuery>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let abs = resolve_safe_path(Path::new(&folder.local_path), &rel)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    ctx.runtime.suppress_echo(&folder.id, &rel, "");
    fs::create_dir_all(&abs)
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    upsert_manifest_entry(
        &ctx.db,
        &folder.id,
        &FileEntry {
            rel_path: rel,
            entry_type: "dir".to_string(),
            size: 0,
            mtime_ms: 0,
            sha256: String::new(),
            executable: false,
        },
    )
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_rmdir(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<FilePathQuery>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let abs = resolve_safe_path(Path::new(&folder.local_path), &rel)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    ctx.runtime.suppress_echo(&folder.id, &rel, "");
    if abs.is_dir() {
        // Remove only if empty so stray ignored files never get destroyed silently.
        let _ = fs::remove_dir(&abs);
    }
    let _ = delete_manifest_entry(&ctx.db, &folder.id, &rel);
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_ack(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<AckRequest>,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let _folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let now = chrono::Utc::now().timestamp_millis();
    let conn = ctx
        .db
        .conn
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    for e in req.entries {
        let Ok(rel) = normalize_and_validate_rel_path(&e.rel_path) else {
            continue;
        };
        if e.deleted {
            let _ = conn.execute(
                "DELETE FROM sync_manifest WHERE folder_id = ?1 AND rel_path = ?2",
                params![folder_id, rel],
            );
        } else {
            let _ = conn.execute(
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
                    rel,
                    e.entry_type,
                    e.size as i64,
                    e.mtime_ms,
                    e.sha256,
                    if e.executable { 1 } else { 0 },
                    now
                ],
            );
        }
    }
    let _ = conn.execute(
        "UPDATE sync_folders SET last_sync_at = ?1, last_status = CASE WHEN last_status = 'error' THEN 'ok' ELSE last_status END WHERE id = ?2",
        params![now, folder_id],
    );
    drop(conn);
    if let Some(app) = &ctx.app {
        crate::sync::refresh_sync_tray_badge(app);
    }
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_notify(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote)?;
    let _folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    if let Some(app) = ctx.app.clone() {
        crate::sync::schedule_debounced_folder_sync(app, folder_id);
    }
    Ok(StatusCode::ACCEPTED)
}
