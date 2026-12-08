use crate::db::Database;
use crate::sync::diff::{
    compute_file_sha256, has_exact_case_entry, is_protected_ignore_file,
    is_same_file_identity, metadata_is_executable, metadata_mtime_ms, move_distinct_file,
    normalize_and_validate_rel_path, resolve_safe_path, scan_local_folder, set_file_mtime_and_exec,
    strip_sync_conflict_suffix, two_stage_case_rename, FileEntry,
};
use crate::sync::tailscale::{
    is_tailscale_ip, normalize_and_validate_tailnet_address, whois_peer_node_id,
    whois_peer_node_id_checked,
};
use crate::sync::trash::{ensure_disk_space, move_to_trash};
use crate::sync::{
    delete_manifest_entry, load_folder_row, load_manifest_map, record_sync_log,
    upsert_manifest_entry, ActiveUpload, FolderLease, SyncRuntime,
};
use axum::body::{Body, Bytes};
use axum::extract::{ConnectInfo, DefaultBodyLimit, Path as AxumPath, Query, State};
use axum::http::{header, HeaderMap, HeaderValue, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use axum::{Json, Router};
use futures_core::Stream;
use rusqlite::params;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::fs::{self, OpenOptions};
use std::io::{Seek, SeekFrom, Write};
use std::net::SocketAddr;
use std::path::Path;
use std::pin::Pin;
use std::sync::Arc;
use std::task::{Context, Poll};
use std::time::{Duration, Instant};
use tauri::AppHandle;
use tokio::io::{AsyncRead, AsyncReadExt, AsyncSeekExt, ReadBuf, Take};
use tokio::sync::OwnedSemaphorePermit;

pub const MAX_HTTP_CHUNK_BYTES: usize = 8 * 1024 * 1024; // 8 MiB hard cap (client sends 4 MiB chunks)
const STREAM_READ_CHUNK_BYTES: usize = 64 * 1024; // 64 KiB streaming read buffer
const PEER_AUTH_CACHE_TTL: Duration = Duration::from_secs(15);
const PEER_LAST_SEEN_THROTTLE_MS: i64 = 60_000;
const MAX_PAIR_ATTEMPTS: u32 = 5;
const LEASE_TTL_MS: i64 = 60_000;
const MAX_ACK_ENTRIES: usize = 50_000;
const MAX_ACTIVE_UPLOADS: usize = 256;
const UPLOAD_SESSION_TTL_MS: i64 = 6 * 3_600_000;
pub const SYNC_SESSION_HEADER: &str = "x-sync-session";

struct FileChunkStream {
    file: Take<tokio::fs::File>,
    buf: Vec<u8>,
    _permit: OwnedSemaphorePermit,
}

impl FileChunkStream {
    fn new(file: Take<tokio::fs::File>, permit: OwnedSemaphorePermit) -> Self {
        Self {
            file,
            buf: vec![0u8; STREAM_READ_CHUNK_BYTES],
            _permit: permit,
        }
    }
}

impl Stream for FileChunkStream {
    type Item = Result<Bytes, std::io::Error>;

    fn poll_next(self: Pin<&mut Self>, cx: &mut Context<'_>) -> Poll<Option<Self::Item>> {
        let this = self.get_mut();
        let mut read_buf = ReadBuf::new(&mut this.buf);
        match Pin::new(&mut this.file).poll_read(cx, &mut read_buf) {
            Poll::Pending => Poll::Pending,
            Poll::Ready(Err(e)) => Poll::Ready(Some(Err(e))),
            Poll::Ready(Ok(())) => {
                let filled = read_buf.filled();
                if filled.is_empty() {
                    Poll::Ready(None)
                } else {
                    Poll::Ready(Some(Ok(Bytes::copy_from_slice(filled))))
                }
            }
        }
    }
}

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

fn verify_expected_node_id(
    expected_node: Option<&str>,
    whois_result: Result<String, String>,
) -> Result<(), ApiError> {
    let Some(expected) = expected_node.map(str::trim).filter(|s| !s.is_empty()) else {
        return Ok(());
    };
    match whois_result {
        Ok(actual) if actual == expected => Ok(()),
        Ok(_) => Err(ApiError::new(
            StatusCode::UNAUTHORIZED,
            "Tailscale 节点身份与已配对设备不匹配",
        )),
        Err(reason) => Err(ApiError::new(
            StatusCode::SERVICE_UNAVAILABLE,
            format!("无法校验 Tailscale 节点身份（fail-closed）: {reason}"),
        )),
    }
}

async fn load_cached_peers_for_auth(
    ctx: &ServerContext,
) -> Result<Vec<(String, String, Option<String>, String)>, ApiError> {
    if let Ok(guard) = ctx.runtime.peer_auth_cache.lock() {
        if let Some((fetched_at, peers)) = guard.as_ref() {
            if fetched_at.elapsed() < PEER_AUTH_CACHE_TTL {
                return Ok(peers.clone());
            }
        }
    }
    let db = Arc::clone(&ctx.db);
    let peers: Vec<(String, String, Option<String>, String)> =
        tokio::task::spawn_blocking(move || -> Result<_, String> {
            let conn = db.read_conn()?;
            let mut stmt = conn
                .prepare("SELECT id, name, tailscale_node_id, shared_token FROM sync_peers")
                .map_err(|e| e.to_string())?;
            let rows = stmt
                .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))
                .map_err(|e| e.to_string())?
                .filter_map(Result::ok)
                .collect();
            Ok(rows)
        })
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;

    if let Ok(mut guard) = ctx.runtime.peer_auth_cache.lock() {
        *guard = Some((Instant::now(), peers.clone()));
    }
    Ok(peers)
}

async fn authenticate(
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

    let peers = load_cached_peers_for_auth(ctx).await?;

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

    // Fail-closed defense-in-depth: when a peer has a bound Tailscale node ID (non-loopback),
    // verify via cached/timed-out `tailscale whois --json` on a blocking worker thread.
    if !ctx.allow_loopback {
        if let Some(expected_node) = peer.tailscale_node_id.as_deref().filter(|s| !s.is_empty()) {
            let lookup = tokio::task::spawn_blocking(move || whois_peer_node_id_checked(remote))
                .await
                .map_err(|e| {
                    ApiError::new(
                        StatusCode::SERVICE_UNAVAILABLE,
                        format!("校验 Tailscale 节点身份任务异常: {e}"),
                    )
                })?;
            verify_expected_node_id(Some(expected_node), lookup)?;
        }
    }

    // Throttle `last_seen_at` persistence to once per 60s per peer and offload to `spawn_blocking`.
    let now = chrono::Utc::now().timestamp_millis();
    let should_flush = ctx
        .runtime
        .peer_last_seen_flushed
        .lock()
        .ok()
        .map(|mut map| {
            let due = map
                .get(&peer.id)
                .is_none_or(|&prev| now.saturating_sub(prev) >= PEER_LAST_SEEN_THROTTLE_MS);
            if due {
                map.insert(peer.id.clone(), now);
            }
            due
        })
        .unwrap_or(false);
    if should_flush {
        let db = Arc::clone(&ctx.db);
        let peer_id = peer.id.clone();
        tokio::task::spawn_blocking(move || {
            if let Ok(conn) = db.conn.lock() {
                let _ = conn.execute(
                    "UPDATE sync_peers SET last_seen_at = ?1 WHERE id = ?2",
                    params![now, peer_id],
                );
            }
        });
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

fn ensure_folder_writable(folder: &crate::sync::FolderRow) -> Result<(), ApiError> {
    if folder.paused {
        return Err(ApiError::new(
            StatusCode::LOCKED,
            format!("对端目录「{}」已暂停同步", folder.name),
        ));
    }
    if folder.mode == "send_only" {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("对端目录「{}」为仅发送模式，拒绝写入变更", folder.name),
        ));
    }
    Ok(())
}

fn ensure_valid_lease(
    ctx: &ServerContext,
    folder_id: &str,
    peer: &AuthenticatedPeer,
    headers: &HeaderMap,
) -> Result<(), ApiError> {
    let session_id = headers
        .get(SYNC_SESSION_HEADER)
        .and_then(|v| v.to_str().ok())
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| {
            ApiError::new(
                StatusCode::CONFLICT,
                "缺少同步租约头 X-Sync-Session，请先获取目录锁",
            )
        })?;

    let now = chrono::Utc::now().timestamp_millis();
    let mut locks = ctx
        .runtime
        .locks
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let Some(lease) = locks.get(folder_id) else {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "目录未持有有效同步租约，请重新发起同步",
        ));
    };
    if lease.expires_at <= now {
        locks.remove(folder_id);
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "同步租约已过期，请重新获取目录锁",
        ));
    }
    if lease.device_id != peer.id
        || !constant_time_eq(lease.session_id.as_bytes(), session_id.as_bytes())
    {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "同步租约 X-Sync-Session 不匹配或已被其他会话占用",
        ));
    }
    Ok(())
}

fn is_path_blocked_by_matcher(
    matcher: &globset::GlobSet,
    rel: &str,
    allow_conflict_copy: bool,
) -> bool {
    if is_protected_ignore_file(rel) {
        return true;
    }
    if !matcher.is_match(rel) {
        return false;
    }
    if allow_conflict_copy {
        if let Some(base_rel) = strip_sync_conflict_suffix(rel) {
            return is_protected_ignore_file(&base_rel) || matcher.is_match(&base_rel);
        }
    }
    true
}

fn ensure_path_not_ignored(
    runtime: &SyncRuntime,
    folder: &crate::sync::FolderRow,
    rel: &str,
    allow_conflict_copy: bool,
) -> Result<(), ApiError> {
    let matcher = runtime.get_or_compile_ignore_matcher(
        &folder.id,
        Path::new(&folder.local_path),
        &folder.ignore_patterns,
    );
    if is_path_blocked_by_matcher(&matcher, rel, allow_conflict_copy) {
        return Err(ApiError::new(
            StatusCode::FORBIDDEN,
            format!("路径命中忽略规则，拒绝访问: {rel}"),
        ));
    }
    Ok(())
}

async fn acquire_io_permit(ctx: &ServerContext) -> Result<OwnedSemaphorePermit, ApiError> {
    ctx.runtime
        .http_io_sem
        .clone()
        .acquire_owned()
        .await
        .map_err(|_| ApiError::new(StatusCode::SERVICE_UNAVAILABLE, "同步服务正在关闭"))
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

/// Installs `src_temp` at `dst`, staging away any existing case-folded alias on APFS/NTFS
/// so direct rename does not retain the old directory-entry casing when content hashes match.
pub fn install_file_exact_case(
    root: &Path,
    rel_path: &str,
    src_temp: &Path,
    dst: &Path,
) -> Result<(), String> {
    if dst.exists() && !has_exact_case_entry(root, rel_path) {
        let parent = dst
            .parent()
            .ok_or_else(|| "目标文件路径缺少父目录".to_string())?;
        let displaced = parent.join(format!(".doraemon-tmp-case-{}", uuid::Uuid::new_v4()));
        fs::rename(dst, &displaced).map_err(|e| format!("暂存旧大小写文件失败: {e}"))?;
        if let Err(e) = atomic_install_file(src_temp, dst) {
            let _ = fs::rename(&displaced, dst);
            return Err(e);
        }
        let _ = fs::remove_file(&displaced);
        return Ok(());
    }
    atomic_install_file(src_temp, dst)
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
    let raw_callback = req.callback_address.trim();
    if !raw_callback.is_empty() {
        normalize_and_validate_tailnet_address(raw_callback, ctx.allow_loopback).map_err(|e| {
            ApiError::new(
                StatusCode::BAD_REQUEST,
                format!("无效的 callback_address: {e}"),
            )
        })?;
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

    let req_node_id = req
        .tailscale_node_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .map(String::from);
    let verified_node_id = if ctx.allow_loopback {
        None
    } else {
        tokio::task::spawn_blocking(move || whois_peer_node_id(remote))
            .await
            .ok()
            .flatten()
    };
    if let (Some(actual), Some(claimed)) = (verified_node_id.as_deref(), req_node_id.as_deref()) {
        if actual != claimed {
            return Err(ApiError::new(
                StatusCode::FORBIDDEN,
                "声明的 Tailscale 节点 ID 与本端 whois 校验结果不一致",
            ));
        }
    }
    // Prefer locally verified `tailscale whois` node ID over self-declared payload.
    let bound_node_id = verified_node_id.or(req_node_id);

    let shared_token = generate_shared_token();
    let settings = ctx.db.load_settings();
    // Always bind peer callback IP to the verified TCP connection source address.
    let peer_addr = remote.ip().to_string();
    let device_id = req.device_id.trim();
    let device_name = req.device_name.trim();

    {
        let conn = ctx
            .db
            .conn
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let existing: Option<(String, Option<String>)> = conn
            .query_row(
                "SELECT shared_token, tailscale_node_id FROM sync_peers WHERE id = ?1",
                params![device_id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )
            .ok();
        if let Some((existing_token, existing_node)) = existing {
            let diff_node = existing_node
                .as_deref()
                .zip(bound_node_id.as_deref())
                .is_some_and(|(a, b)| a != b);
            if diff_node || !existing_token.is_empty() {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "该设备 ID 已配对，请先移除旧配对记录后再重新配对",
                ));
            }
        }
        conn.execute(
            "INSERT INTO sync_peers (id, name, tailscale_node_id, address, port, shared_token, last_seen_at, created_at)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?7)",
            params![
                device_id,
                device_name,
                bound_node_id.as_deref(),
                peer_addr,
                req.callback_port as i64,
                shared_token,
                now
            ],
        )
        .map_err(|e| {
            let msg = e.to_string();
            if msg.contains("UNIQUE") {
                ApiError::new(
                    StatusCode::CONFLICT,
                    "该设备 ID 已配对，请先移除旧配对记录后再重新配对",
                )
            } else {
                ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, format!("保存配对设备失败: {e}"))
            }
        })?;
    }
    ctx.runtime.invalidate_peer_auth_cache();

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
    let _peer = authenticate(&ctx, &headers, remote).await?;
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
    let peer = authenticate(&ctx, &headers, remote).await?;
    let db = Arc::clone(&ctx.db);
    let peer_id = peer.id.clone();
    let list = tokio::task::spawn_blocking(move || -> Result<Vec<RemoteFolderDto>, String> {
        let conn = db.read_conn()?;
        let mut stmt = conn
            .prepare(
                "SELECT id, name, mode, ignore_patterns FROM sync_folders WHERE peer_id = ?1 ORDER BY created_at DESC",
            )
            .map_err(|e| e.to_string())?;
        let rows: Vec<RemoteFolderDto> = stmt
            .query_map(params![peer_id], |r| {
                let raw_ig: String = r.get(3)?;
                let ignore_patterns: Vec<String> = serde_json::from_str(&raw_ig).unwrap_or_default();
                Ok(RemoteFolderDto {
                    id: r.get(0)?,
                    name: r.get(1)?,
                    mode: r.get(2)?,
                    ignore_patterns,
                })
            })
            .map_err(|e| e.to_string())?
            .filter_map(Result::ok)
            .collect();
        Ok(rows)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
    Ok(Json(list))
}

async fn handle_lock(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<LockRequest>,
) -> Result<Json<LockResponse>, ApiError> {
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    if folder.paused {
        return Err(ApiError::new(
            StatusCode::LOCKED,
            format!("对端目录「{}」已暂停同步", folder.name),
        ));
    }
    let now = chrono::Utc::now().timestamp_millis();

    // Strict mutual exclusion: acquire `locks` then `active_syncs` in the same order as
    // `execute_folder_sync` (`sync/mod.rs`) and hold both across the check and lease insert.
    let mut locks = ctx
        .runtime
        .locks
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    let active = ctx
        .runtime
        .active_syncs
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if active.contains_key(&folder_id) {
        return Err(ApiError::new(
            StatusCode::CONFLICT,
            "对端正在同步该目录，请稍后重试",
        ));
    }

    let requested_sid = match req.session_id.as_deref() {
        Some(raw) => {
            let sid = raw.trim();
            let valid_renewal = !sid.is_empty()
                && locks.get(&folder_id).is_some_and(|existing| {
                    existing.expires_at > now
                        && existing.device_id == peer.id
                        && constant_time_eq(sid.as_bytes(), existing.session_id.as_bytes())
                });
            if !valid_renewal {
                if locks.get(&folder_id).is_some_and(|e| e.expires_at <= now) {
                    locks.remove(&folder_id);
                }
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    "同步租约已过期或已被其他会话占用，无法续租",
                ));
            }
            Some(sid.to_string())
        }
        None => {
            if let Some(existing) = locks.get(&folder_id) {
                if existing.expires_at > now {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        format!("目录正被 {} 锁定同步中", existing.device_id),
                    ));
                }
            }
            None
        }
    };

    let _ = req.device_id;
    let session_id = requested_sid.unwrap_or_else(|| uuid::Uuid::new_v4().to_string());
    let expires_at = now + LEASE_TTL_MS;
    locks.insert(
        folder_id,
        FolderLease {
            session_id: session_id.clone(),
            device_id: peer.id,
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
    let peer = authenticate(&ctx, &headers, remote).await?;
    let _folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let _ = req.device_id;
    let sid = req
        .session_id
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "解锁必须提供有效的 sessionId"))?;
    let now = chrono::Utc::now().timestamp_millis();
    let mut locks = ctx
        .runtime
        .locks
        .lock()
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
    if let Some(existing) = locks.get(&folder_id) {
        if existing.expires_at <= now
            || (existing.device_id == peer.id
                && constant_time_eq(sid.as_bytes(), existing.session_id.as_bytes()))
        {
            locks.remove(&folder_id);
        } else {
            return Err(ApiError::new(
                StatusCode::CONFLICT,
                "sessionId 不匹配，拒绝释放其他会话的同步租约",
            ));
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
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
    let permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let range_hdr = headers
        .get(header::RANGE)
        .and_then(|v| v.to_str().ok())
        .map(String::from);
    let rt = Arc::clone(&ctx.runtime);

    let (std_file, total_size, mtime_ms, exec) =
        tokio::task::spawn_blocking(move || -> Result<_, ApiError> {
            ensure_path_not_ignored(&rt, &folder, &rel, false)?;
            let abs = resolve_safe_path(Path::new(&folder.local_path), &rel)
                .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
            let meta = fs::symlink_metadata(&abs)
                .map_err(|_| ApiError::new(StatusCode::NOT_FOUND, "文件不存在"))?;
            if meta.file_type().is_symlink() || !meta.is_file() {
                return Err(ApiError::new(StatusCode::BAD_REQUEST, "目标不是普通文件"));
            }
            let file = fs::File::open(&abs)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let fd_meta = file
                .metadata()
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            if !fd_meta.is_file() {
                return Err(ApiError::new(StatusCode::BAD_REQUEST, "目标不是普通文件"));
            }
            let total = fd_meta.len();
            let mtime = metadata_mtime_ms(&fd_meta);
            let exec = metadata_is_executable(&fd_meta);
            Ok((file, total, mtime, exec))
        })
        .await
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    let mut async_file = tokio::fs::File::from_std(std_file);
    let (status, body, content_len, content_range) = if let Some(rh) = range_hdr {
        if total_size == 0 {
            drop(permit);
            (StatusCode::OK, Body::empty(), 0u64, None)
        } else {
            let (start, end) = parse_byte_range(&rh, total_size)
                .ok_or_else(|| ApiError::new(StatusCode::RANGE_NOT_SATISFIABLE, "Range 无效"))?;
            let len = end - start + 1;
            async_file
                .seek(SeekFrom::Start(start))
                .await
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let stream = FileChunkStream::new(async_file.take(len), permit);
            (
                StatusCode::PARTIAL_CONTENT,
                Body::from_stream(stream),
                len,
                Some(format!("bytes {start}-{end}/{total_size}")),
            )
        }
    } else {
        if total_size > MAX_HTTP_CHUNK_BYTES as u64 {
            return Err(ApiError::new(
                StatusCode::PAYLOAD_TOO_LARGE,
                "文件超过单次直传上限，请使用 Range 分块下载",
            ));
        }
        if total_size == 0 {
            drop(permit);
            (StatusCode::OK, Body::empty(), 0u64, None)
        } else {
            let stream = FileChunkStream::new(async_file.take(total_size), permit);
            (StatusCode::OK, Body::from_stream(stream), total_size, None)
        }
    };

    let mut resp = Response::new(body);
    *resp.status_mut() = status;
    let h = resp.headers_mut();
    h.insert(
        header::CONTENT_TYPE,
        HeaderValue::from_static("application/octet-stream"),
    );
    if let Ok(v) = HeaderValue::from_str(&content_len.to_string()) {
        h.insert(header::CONTENT_LENGTH, v);
    }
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let skip_manifest = q.skip_manifest.unwrap_or(false);
    let expected_sha = q
        .sha256
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
        .ok_or_else(|| ApiError::new(StatusCode::BAD_REQUEST, "缺少 sha256 校验参数"))?
        .to_ascii_lowercase();

    let mtime_ms = q.mtime_ms.unwrap_or_else(|| chrono::Utc::now().timestamp_millis());
    let executable = q.executable.unwrap_or(false);
    let base_sha = q.base_sha256.clone();
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);
    let peer_name = peer.name.clone();
    let size = body.len() as u64;
    let expected_for_task = expected_sha.clone();

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        ensure_path_not_ignored(&rt, &folder, &rel, skip_manifest)?;
        let actual_sha = hex::encode(Sha256::digest(&body));
        if actual_sha != expected_for_task {
            return Err(ApiError::new(
                StatusCode::BAD_REQUEST,
                "上传文件 SHA-256 校验失败",
            ));
        }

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
        if let Err(e) = install_file_exact_case(root, &rel, &tmp, &dst) {
            let _ = fs::remove_file(&tmp);
            return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e));
        }
        set_file_mtime_and_exec(&dst, mtime_ms, executable);
        // Refresh echo suppression AFTER install + mtime/exec updates so delayed FSEvents are ignored.
        rt.suppress_echo(&folder.id, &rel, &actual_sha);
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let rel = normalize_and_validate_rel_path(&req.rel_path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let expected_sha = req.expected_sha256.trim().to_ascii_lowercase();
    if expected_sha.len() != 64 || !expected_sha.chars().all(|c| c.is_ascii_hexdigit()) {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "SHA-256 格式无效"));
    }

    let now = chrono::Utc::now().timestamp_millis();
    let stale_parts: Vec<std::path::PathBuf> = {
        let mut map = ctx
            .runtime
            .uploads
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let mut expired = Vec::new();
        // Evict stale upload sessions older than 6 hours and prune unreferenced `.part` files.
        map.retain(|_, u| {
            if now - u.updated_at < UPLOAD_SESSION_TTL_MS {
                true
            } else {
                expired.push(u.part_path.clone());
                false
            }
        });
        let active_paths: std::collections::HashSet<&Path> =
            map.values().map(|u| u.part_path.as_path()).collect();
        expired.retain(|p| !active_paths.contains(p.as_path()));
        if map.len() >= MAX_ACTIVE_UPLOADS {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "活跃上传会话数已达上限，请稍后重试",
            ));
        }
        expired
    };

    // Deterministic partial filename enables automatic resumable uploads across disconnects.
    let safe_fid: String = folder_id
        .chars()
        .map(|c| if c.is_ascii_alphanumeric() || c == '-' || c == '_' { c } else { '_' })
        .collect();
    let part_path = ctx
        .db
        .sync_partial_dir
        .join(format!("{safe_fid}-{expected_sha}.part"));

    let db_bg = Arc::clone(&ctx.db);
    let rt_bg = Arc::clone(&ctx.runtime);
    let rel_bg = rel.clone();
    let part_bg = part_path.clone();
    let skip_manifest = req.skip_manifest.unwrap_or(false);
    let total_size = req.total_size;
    let received_bytes = tokio::task::spawn_blocking(move || -> Result<u64, ApiError> {
        ensure_path_not_ignored(&rt_bg, &folder, &rel_bg, skip_manifest)?;
        fs::create_dir_all(&db_bg.sync_partial_dir)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        ensure_disk_space(Path::new(&folder.local_path), total_size)
            .map_err(|e| ApiError::new(StatusCode::INSUFFICIENT_STORAGE, e))?;
        ensure_disk_space(&db_bg.sync_partial_dir, total_size)
            .map_err(|e| ApiError::new(StatusCode::INSUFFICIENT_STORAGE, e))?;
        for stale in stale_parts {
            let _ = fs::remove_file(stale);
        }
        let existing_len = fs::metadata(&part_bg).map(|m| m.len()).unwrap_or(0);
        if existing_len <= total_size {
            Ok(existing_len)
        } else {
            let _ = fs::remove_file(&part_bg);
            Ok(0)
        }
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    let upload_id = uuid::Uuid::new_v4().to_string();
    {
        let mut map = ctx
            .runtime
            .uploads
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        if map.len() >= MAX_ACTIVE_UPLOADS {
            return Err(ApiError::new(
                StatusCode::TOO_MANY_REQUESTS,
                "活跃上传会话数已达上限，请稍后重试",
            ));
        }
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
                skip_manifest,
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let (part_path, total_size, rel_path, skip_manifest) = {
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
        (u.part_path.clone(), u.total_size, u.rel_path.clone(), u.skip_manifest)
    };

    let end = q.offset.saturating_add(body.len() as u64);
    if end > total_size {
        return Err(ApiError::new(StatusCode::BAD_REQUEST, "分块偏移量超出文件大小"));
    }

    let rt = Arc::clone(&ctx.runtime);
    let written_end = tokio::task::spawn_blocking(move || -> Result<u64, ApiError> {
        ensure_path_not_ignored(&rt, &folder, &rel_path, skip_manifest)?;
        let mut f = OpenOptions::new()
            .create(true)
            .write(true)
            .truncate(false)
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;

    // Inspect session metadata and release `uploads.lock()` BEFORE path/ignore validation.
    let (check_rel, check_skip) = {
        let map = ctx
            .runtime
            .uploads
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let Some(entry) = map
            .get(&upload_id)
            .filter(|u| u.folder_id == folder_id && u.peer_id == peer.id)
        else {
            return Err(ApiError::new(StatusCode::NOT_FOUND, "上传会话不存在"));
        };
        (entry.rel_path.clone(), entry.skip_manifest)
    };

    let rt_check = Arc::clone(&ctx.runtime);
    let folder_check = folder.clone();
    tokio::task::spawn_blocking(move || {
        ensure_path_not_ignored(&rt_check, &folder_check, &check_rel, check_skip)
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;

    let session = {
        let mut map = ctx
            .runtime
            .uploads
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let valid = map
            .get(&upload_id)
            .is_some_and(|u| u.folder_id == folder_id && u.peer_id == peer.id);
        if !valid {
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
        install_file_exact_case(
            Path::new(&folder.local_path),
            &session.rel_path,
            &session.part_path,
            &dst,
        )
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        set_file_mtime_and_exec(&dst, session.mtime_ms, session.executable);
        rt.suppress_echo(&folder.id, &session.rel_path, &actual_sha);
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let expected = q.expected_sha256.clone();
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);
    let peer_name = peer.name.clone();

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        ensure_path_not_ignored(&rt, &folder, &rel, false)?;
        let root = Path::new(&folder.local_path);
        let dst = resolve_safe_path(root, &rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        if dst.exists() && has_exact_case_entry(root, &rel) {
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
            rt.suppress_echo(&folder.id, &rel, "");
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
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let from_rel = normalize_and_validate_rel_path(&req.from_path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let to_rel = normalize_and_validate_rel_path(&req.to_path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let allow_conflict_dst = !req.move_file && req.skip_manifest.unwrap_or(false);
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        ensure_path_not_ignored(&rt, &folder, &from_rel, false)?;
        ensure_path_not_ignored(&rt, &folder, &to_rel, allow_conflict_dst)?;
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

        let dst_meta = match fs::symlink_metadata(&dst) {
            Ok(m) => Some(m),
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => None,
            Err(e) => return Err(ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string())),
        };
        let same_identity = dst_meta.is_some() && is_same_file_identity(&src, &dst);

        if req.move_file {
            rt.suppress_echo(&folder.id, &from_rel, "");
            if same_identity {
                // Case-only rename on APFS/NTFS (or hardlink): two-stage rename; NEVER copy+remove.
                two_stage_case_rename(&src, &dst)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            } else {
                if let Some(meta) = dst_meta {
                    if !meta.is_file() {
                        return Err(ApiError::new(
                            StatusCode::CONFLICT,
                            format!("目标路径已存在非普通文件: {to_rel}"),
                        ));
                    }
                    // Preserve colliding distinct file in sync_trash instead of silent unlink.
                    move_to_trash(&db, &folder.id, &folder.name, &to_rel, &dst, "overwrite")
                        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
                }
                move_distinct_file(&src, &dst)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            }
            if !req.skip_manifest.unwrap_or(false) {
                delete_manifest_entry(&db, &folder.id, &from_rel)
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            }
        } else {
            if same_identity {
                return Err(ApiError::new(
                    StatusCode::CONFLICT,
                    format!("源与目标指向同一物理文件: {to_rel}"),
                ));
            }
            if let Some(meta) = dst_meta {
                if !meta.is_file() {
                    return Err(ApiError::new(
                        StatusCode::CONFLICT,
                        format!("目标路径已存在非普通文件: {to_rel}"),
                    ));
                }
                move_to_trash(&db, &folder.id, &folder.name, &to_rel, &dst, "overwrite")
                    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
            }
            let parent = dst.parent().unwrap_or(root);
            let tmp = parent.join(format!(".doraemon-tmp-{}", uuid::Uuid::new_v4()));
            fs::copy(&src, &tmp)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            atomic_install_file(&tmp, &dst)
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e))?;
        }
        set_file_mtime_and_exec(&dst, req.mtime_ms, req.executable);
        rt.suppress_echo(&folder.id, &to_rel, &actual);
        if req.move_file {
            rt.suppress_echo(&folder.id, &from_rel, "");
        }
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
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        ensure_path_not_ignored(&rt, &folder, &rel, false)?;
        let abs = resolve_safe_path(Path::new(&folder.local_path), &rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        rt.suppress_echo(&folder.id, &rel, "");
        fs::create_dir_all(&abs)
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        rt.suppress_echo(&folder.id, &rel, "");
        upsert_manifest_entry(
            &db,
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
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_rmdir(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    Query(q): Query<FilePathQuery>,
    headers: HeaderMap,
) -> Result<StatusCode, ApiError> {
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    ensure_folder_writable(&folder)?;
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    let rel = normalize_and_validate_rel_path(&q.path)
        .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);

    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        ensure_path_not_ignored(&rt, &folder, &rel, false)?;
        let abs = resolve_safe_path(Path::new(&folder.local_path), &rel)
            .map_err(|e| ApiError::new(StatusCode::BAD_REQUEST, e))?;
        rt.suppress_echo(&folder.id, &rel, "");
        if abs.is_dir() {
            // Remove only if empty so stray ignored files never get destroyed silently.
            let _ = fs::remove_dir(&abs);
        }
        let _ = delete_manifest_entry(&db, &folder.id, &rel);
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
    Ok(StatusCode::NO_CONTENT)
}

async fn handle_ack(
    State(ctx): State<ServerContext>,
    ConnectInfo(remote): ConnectInfo<SocketAddr>,
    AxumPath(folder_id): AxumPath<String>,
    headers: HeaderMap,
    Json(req): Json<AckRequest>,
) -> Result<StatusCode, ApiError> {
    let _permit = acquire_io_permit(&ctx).await?;
    let peer = authenticate(&ctx, &headers, remote).await?;
    let folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    if folder.paused {
        return Err(ApiError::new(
            StatusCode::LOCKED,
            format!("对端目录「{}」已暂停同步", folder.name),
        ));
    }
    ensure_valid_lease(&ctx, &folder_id, &peer, &headers)?;
    if req.entries.len() > MAX_ACK_ENTRIES {
        return Err(ApiError::new(
            StatusCode::PAYLOAD_TOO_LARGE,
            format!("单次 ack 条目数超过上限 ({MAX_ACK_ENTRIES})"),
        ));
    }

    let now = chrono::Utc::now().timestamp_millis();
    let db = Arc::clone(&ctx.db);
    let rt = Arc::clone(&ctx.runtime);
    let fid = folder_id.clone();
    tokio::task::spawn_blocking(move || -> Result<(), ApiError> {
        let matcher = rt.get_or_compile_ignore_matcher(
            &folder.id,
            Path::new(&folder.local_path),
            &folder.ignore_patterns,
        );
        let mut normalized_entries: Vec<(String, AckEntry)> =
            Vec::with_capacity(req.entries.len());
        for e in req.entries {
            let rel = normalize_and_validate_rel_path(&e.rel_path)
                .map_err(|err| ApiError::new(StatusCode::BAD_REQUEST, err))?;
            if is_path_blocked_by_matcher(&matcher, &rel, false) {
                return Err(ApiError::new(
                    StatusCode::FORBIDDEN,
                    format!("路径命中忽略规则，拒绝写入同步清单: {rel}"),
                ));
            }
            normalized_entries.push((rel, e));
        }

        let mut conn = db
            .conn
            .lock()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        let tx = conn
            .transaction()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        {
            let mut del_stmt = tx
                .prepare("DELETE FROM sync_manifest WHERE folder_id = ?1 AND rel_path = ?2")
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            let mut upsert_stmt = tx
                .prepare(
                    "INSERT INTO sync_manifest (folder_id, rel_path, entry_type, size, mtime_ms, sha256, executable, synced_at)
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)
                     ON CONFLICT(folder_id, rel_path) DO UPDATE SET
                       entry_type = excluded.entry_type,
                       size = excluded.size,
                       mtime_ms = excluded.mtime_ms,
                       sha256 = excluded.sha256,
                       executable = excluded.executable,
                       synced_at = excluded.synced_at",
                )
                .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
            for (rel, e) in normalized_entries {
                if e.deleted {
                    del_stmt
                        .execute(params![fid, rel])
                        .map_err(|err| {
                            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
                        })?;
                } else {
                    upsert_stmt
                        .execute(params![
                            fid,
                            rel,
                            e.entry_type,
                            e.size as i64,
                            e.mtime_ms,
                            e.sha256,
                            if e.executable { 1 } else { 0 },
                            now
                        ])
                        .map_err(|err| {
                            ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, err.to_string())
                        })?;
                }
            }
        }
        tx.execute(
            "UPDATE sync_folders SET last_sync_at = ?1, last_status = CASE WHEN last_status = 'error' THEN 'ok' ELSE last_status END WHERE id = ?2",
            params![now, fid],
        )
        .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        tx.commit()
            .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?;
        Ok(())
    })
    .await
    .map_err(|e| ApiError::new(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))??;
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
    let peer = authenticate(&ctx, &headers, remote).await?;
    let _folder = ensure_folder_owned_by_peer(&ctx.db, &folder_id, &peer)?;
    if let Some(app) = ctx.app.clone() {
        crate::sync::schedule_debounced_folder_sync(app, folder_id);
    }
    Ok(StatusCode::ACCEPTED)
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sync::diff::compile_ignore_matcher;

    #[test]
    fn verify_expected_node_id_is_fail_closed() {
        assert!(verify_expected_node_id(None, Err("cli missing".to_string())).is_ok());
        assert!(verify_expected_node_id(Some("nNodeA"), Ok("nNodeA".to_string())).is_ok());

        let mismatch = verify_expected_node_id(Some("nNodeA"), Ok("nNodeB".to_string())).unwrap_err();
        assert_eq!(mismatch.status, StatusCode::UNAUTHORIZED);

        let unavailable =
            verify_expected_node_id(Some("nNodeA"), Err("timeout".to_string())).unwrap_err();
        assert_eq!(unavailable.status, StatusCode::SERVICE_UNAVAILABLE);
    }

    #[test]
    fn blocks_doraemonignore_case_insensitively_even_for_conflict_copies() {
        let m = compile_ignore_matcher(None, &[]);
        for p in [
            ".doraemonignore",
            ".DoraemonIgnore",
            "sub/.DORAEMONIGNORE",
            ".doraemonignore.sync-conflict-20261205-201500-mac",
            "sub/.DoraemonIgnore.sync-conflict-20261205-201500-mac",
        ] {
            assert!(is_path_blocked_by_matcher(&m, p, false), "should block {p}");
            assert!(is_path_blocked_by_matcher(&m, p, true), "should block conflict {p}");
        }
        assert!(!is_path_blocked_by_matcher(&m, "notes/readme.md", false));
        assert!(!is_path_blocked_by_matcher(
            &m,
            "notes/readme.sync-conflict-20261205-201500-mac.md",
            true
        ));
    }
}
